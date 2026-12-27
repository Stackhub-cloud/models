import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const [destination, profile, imageOverride] = process.argv.slice(2);
if (!destination || (profile && !['--chatgpt-local', '--chatgpt-sso', '--chatgpt-sso-multiuser'].includes(profile)) || (imageOverride && !profile)) {
  throw new Error('Usage: node prepare-webui.mjs OUTPUT [--chatgpt-local|--chatgpt-sso|--chatgpt-sso-multiuser] [MODELS_IMAGE]');
}
const output = resolve(destination);
const local = profile === '--chatgpt-local';
const multi = profile === '--chatgpt-sso-multiuser';
const sso = profile === '--chatgpt-sso' || multi;
const ssoVolumes = multi ? 'models-multi' : 'models-sso';
const localPort = 14555;
const host = multi ? 'chat-multi.microstacks.local' : sso ? 'chat.microstacks.local' : 'models-webui.microstacks.local';
const publicOrigin = local ? 'http://127.0.0.1:' + localPort : 'https://' + host;
const issuer = 'https://stackhub-oauth.onrender.com';
const root = JSON.parse(await readFile(new URL('./.block', import.meta.url), 'utf8'));
const template = root.type === 'service' ? root :
  JSON.parse(await readFile(new URL('./models/.block', import.meta.url), 'utf8'));
const localImage = (local || sso) ? imageOverride || (await readFile(new URL('./codex-image.txt', import.meta.url), 'utf8')).trim() : undefined;
if ((local || sso) && !/^[A-Za-z0-9_./-]+@sha256:[a-f0-9]{64}$/.test(localImage)) throw new Error('Pin the bundled Models image by digest.');
const modelsImage = localImage || template.image.name;
const webui = 'ghcr.io/open-webui/open-webui@sha256:3b7c536d0441ffe9fe38f214f371d294e62e67d1d3dd8fe85bfda2a6379cfbe4';
const ollama = 'ollama/ollama@sha256:4dea9fb511947e24a84237bb636b0203abcb2ff0d3fbc7b4ff865deb91362131';
const authImage = 'microstacks/stackhub-auth@sha256:99c8bd2f218bdbf74d96455e283205abd2695728fb839ad696c163bee6b8c523';
const hash = image => createHash('md5').update('/' + image).digest('hex');
const base = (type, path, image, name = path.split('/').at(-1)) => ({
  version: 1, type, name, path, rank: type === 'component' ? 1 : 2, hash: hash(image), image: { name: image },
  mode: 'relative', health: { disabled: true },
});
const bind = { key: 'com.microstacks.block.bind', value: 'true' };
const env = entries => Object.entries(entries).map(([key, value]) => ({ key, value }));
const port = (port, virtual) => ({ port, ...(virtual && { virtual }), protocol: 'tcp' });
const volume = (source, target, readOnly = false) => ({ type: 'volume', source, target, ...(readOnly && { readOnly }) });

async function save(path, data) {
  const file = join(output, path);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}
if (local) await save('.chatgpt-local', { origin: publicOrigin });
if (sso) await save('.chatgpt-sso', { origin: publicOrigin, ...(multi && { multiUser: true }) });
function caddy(config, prefix = '') {
  const run = 'printf "%s" "$MODELS_CADDYFILE" | base64 -d | exec caddy run --config /dev/stdin --adapter caddyfile';
  const boot = prefix ? [{ key: 'MODELS_CADDY_BOOT', value: Buffer.from(prefix + run).toString('base64') }] : [];
  return {
    command: ['/bin/sh'],
    args: ['-ec', prefix ? 'printf "%s" "\\$MODELS_CADDY_BOOT" | base64 -d | exec /bin/sh -e' : run.replace('$', '\\$')],
    env: [bind, { key: 'MODELS_CADDYFILE', value: Buffer.from(config).toString('base64') }, ...boot],
  };
}
await save('.stack', {
  version: 1, type: 'gateway', image: { name: 'caddy:2' }, mode: 'relative', health: { disabled: true },
  ...caddy(local ? `{
  admin off
  log default {
    exclude http.log.error
  }
}
${publicOrigin} {
  bind {$BIND_ADDRESS:0.0.0.0}
  reverse_proxy 127.0.0.1:80
}` : `{
  admin off
  auto_https disable_redirects
}
http://${host} {
  bind {$BIND_ADDRESS:0.0.0.0}
  redir https://${host}{uri} 308
}
https://${host} {
  bind {$BIND_ADDRESS:0.0.0.0}
  tls /run/microstacks/tls/local/wildcard.crt /run/microstacks/tls/local/wildcard.key
  reverse_proxy 127.0.0.1:80
}`),
  endpoints: local ? [port(localPort)] : [port(80), port(443)],
  ...(!local && { volumes: [volume('microstacks-local-tls', '/run/microstacks/tls', true)] }),
});
const ssoGateway = `{
  admin off
}
:8787 {
  route {
    request_header -X-StackHub-WebUI-User
    request_header -X-StackHub-Subject
    request_header -X-StackHub-Issuer${multi ? '\n    request_header -X-StackHub-Models-Subject\n    request_header -X-StackHub-Models-Issuer' : ''}
    @auth path /login /login/complete /logout /api/v1/auths/signout
    handle @auth {
      reverse_proxy 127.0.0.1:18190
    }
    @private path /session /_models/*
    handle @private {
      respond 404
    }
    handle {
      route {
        forward_auth 127.0.0.1:18190 {
          uri /session?navigation=1
          header_up Authorization "Bearer {$MODELS_ROUTER_KEY}"
          copy_headers X-StackHub-WebUI-User${multi ? ' X-StackHub-Subject X-StackHub-Issuer' : ''}
        }
        @connect path /models/connect /models/connect/*
        handle @connect {
          reverse_proxy 127.0.0.1:18191
        }
        handle {
          route {
            forward_auth 127.0.0.1:18191 {
              uri /_models/local-ready?navigation=1
            }
            reverse_proxy 127.0.0.1:18192 {
              header_up X-Forwarded-Proto https
            }
          }
        }
      }
    }
  }
}`;
await save('.block', {
  ...base('component', '/', 'caddy:2', 'webui-gateway'),
  ...caddy(sso ? ssoGateway : local ? `{
  admin off
  log default {
    exclude http.log.error
  }
}
:8787 {
  @connect path /models/connect /models/connect/*
  handle @connect {
    reverse_proxy 127.0.0.1:18191
  }
  handle /_models/local-ready {
    respond 404
  }
  handle {
    @home path /
    forward_auth @home 127.0.0.1:18191 {
      uri /_models/local-ready
    }
    reverse_proxy 127.0.0.1:18192
  }
}` : `{
  admin off
}
:8787 {
  route {
    request_header -X-StackHub-WebUI-User
    @auth path /login /api/v1/auths/signout
    handle @auth {
      reverse_proxy 127.0.0.1:18191
    }
    handle /_models/check {
      respond 404
    }
    forward_auth 127.0.0.1:18191 {
      uri /_models/check
      copy_headers X-StackHub-WebUI-User
    }
    reverse_proxy 127.0.0.1:18192 {
      header_up X-Forwarded-Proto https
    }
  }
}`, sso ? 'for i in $(seq 1 90); do [ -s /auth-key/router.key ] && break; sleep 1; done; export MODELS_ROUTER_KEY="$(cat /auth-key/router.key)"; ' : ''),
  endpoints: [port(8787, 80)],
  ...(sso && { volumes: [volume(ssoVolumes + '-router-key', '/auth-key', true)] }),
});

if (sso) {
  await save('auth/.block', {
    ...base('service', '/auth', authImage),
    command: ['node'], args: ['/app/main.mjs'], endpoints: [port(8788, 18190)],
    env: [bind, ...env({ STACK_AUTH_PUBLIC_ORIGIN: publicOrigin, STACK_AUTH_BROKER_ORIGIN: issuer,
      STACK_AUTH_ISSUER: issuer, STACK_AUTH_SIGN_IN_MODE: 'stackhub', STACK_AUTH_APP_NAME: 'Open WebUI',
      STACK_AUTH_SETUP_PATH: '/models/connect?handoff=1', STACK_AUTH_SETUP_CHECK_URL: 'http://127.0.0.1:18191/_models/local-ready',
      STACK_AUTH_AFTER_LOGOUT: '/', STACK_AUTH_APP_SIGNOUT_PATH: '/api/v1/auths/signout',
      STACK_AUTH_ROUTER_KEY_FILE: '/auth-key/router.key', STACK_AUTH_SESSION_DIR: '/stack-sessions' })],
    volumes: [volume(ssoVolumes + '-router-key', '/auth-key'), volume(ssoVolumes + '-sessions', '/stack-sessions')],
  });
  await save('auth/models/.block', {
    ...base('service', '/auth/models', modelsImage, 'models'),
    link: 'models/models', endpoints: [port(8788, 18191)],
  });
}

const library = {};
const entry = multi ? 'multi-user.mjs' : sso ? 'local-sso.mjs' : local ? 'local-connect.mjs' : 'webui-session.mjs';
const serve = multi ? 'serveMultiUserModels' : sso ? 'serveLocalSSO' : local ? 'serveLocalModels' : 'serveWebUIModels';
const files = ['server.mjs', entry, 'codex-device.mjs', 'codex-tools.mjs', ...(local || sso ? ['model-preferences.mjs', 'provider-connections.mjs', 'models-setup-page.mjs'] : []),
  ...(sso ? ['local-connect.mjs', 'local-owner.mjs'] : [])];
for (const file of files) library[file] = await readFile(new URL(file, import.meta.url), 'utf8');
const packed = gzipSync(JSON.stringify(library));
packed[9] = 255; // Normalize gzip's OS marker across build platforms.
const bundle = packed.toString('base64');
const loader = `import { mkdtempSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
const folder = mkdtempSync('/tmp/models-webui-');
const files = JSON.parse(gunzipSync(Buffer.from(process.env.MODELS_WEBUI_BUNDLE, 'base64')).toString());
for (const name of ${JSON.stringify(files)}) writeFileSync(folder + '/' + name, files[name], { mode: 0o600 });
const { ${serve} } = await import(pathToFileURL(folder + '/${entry}'));
${local || sso ? 'await ' : ''}${serve}(process.env);`;
await save('models/.block', {
  ...base('service', '/models', modelsImage),
  command: ['node'], args: ['--input-type=module', '-e', loader],
  env: [bind, ...env({ MODELS_PUBLIC_ORIGIN: publicOrigin,
    ...(sso && { MODELS_STACKHUB_ORIGIN: issuer }),
    ...(!local && !sso && { MODELS_STACKHUB_ORIGIN: issuer, MODELS_STACKHUB_GATEWAY: '1', MODELS_CODEX_DEVICE: '1' }),
    MODELS_WEBUI_BUNDLE: bundle })],
  endpoints: [port(8789, 18193), port(8788, 18191)],
  volumes: sso ? [volume(ssoVolumes + '-chatgpt', '/models-state'), volume(ssoVolumes + '-sessions', '/stack-sessions', true),
    ...(multi ? [volume(ssoVolumes + '-webui-key', '/webui-key')] : [])] :
    local ? [volume('models-local-chatgpt', '/models-state')] : [volume('models-webui-owner', '/owner')],
});
if (!multi) await save('models/ollama/.block', {
  ...base('service', '/models/ollama', ollama),
  command: ['/bin/ollama'], args: ['serve'],
  env: [bind, ...env({ OLLAMA_HOST: '0.0.0.0:11434', OLLAMA_NO_CLOUD: '1' })],
  endpoints: [port(11434)],
  volumes: [volume(sso ? 'models-sso-ollama' : local ? 'models-local-ollama' : 'models-webui-ollama', '/root/.ollama')],
});
const privateModelsURL = 'http://127.0.0.1:18193/v1';
const webuiBoot = 'printf "%s" "$MODELS_WEBUI_IDENTITY_PATCH" | base64 -d >/tmp/stackhub-models.py; ' +
  'python3 /tmp/stackhub-models.py /app/backend/open_webui && exec bash start.sh';
await save('webui/.block', {
  ...base('service', '/webui', webui),
  command: ['bash'], args: multi ? ['-ec', webuiBoot.replaceAll('$', '\\$')] : ['start.sh'],
  env: [bind, ...env({
    WEBUI_URL: publicOrigin, WEBUI_AUTH: 'true', WEBUI_AUTH_COOKIE_SECURE: local ? 'false' : 'true',
    ENABLE_PERSISTENT_CONFIG: 'False',
    ...(!local && { WEBUI_AUTH_TRUSTED_EMAIL_HEADER: 'X-StackHub-WebUI-User', ENABLE_LOGIN_FORM: 'false' }),
    ...(sso && { ENABLE_OLLAMA_API: 'false' }),
    ...(multi && { DEFAULT_USER_ROLE: 'user', ENABLE_BASE_MODELS_CACHE: 'false',
      WEBUI_SECRET_KEY_FILE: '/app/backend/data/.stackhub-webui-secret',
      STACKHUB_PRIVATE_MODELS_URL: privateModelsURL, STACKHUB_MODELS_ISSUER: issuer,
      STACKHUB_MODELS_KEY_FILE: '/webui-key/key',
      MODELS_WEBUI_IDENTITY_PATCH: (await readFile(new URL('./webui-identity.py', import.meta.url))).toString('base64') }),
    ...((local || sso) && { DEFAULT_MODELS: 'models/default' }),
    OLLAMA_BASE_URL: 'http://127.0.0.1:18193', OPENAI_API_BASE_URL: privateModelsURL,
    OPENAI_API_KEY: 'unused-local-endpoint',
    OPENAI_API_CONFIGS: JSON.stringify({ '0': local || multi ? { auth_type: 'none' } : { auth_type: 'none', forward_cookies: true } }),
    OFFLINE_MODE: 'true', ENABLE_VERSION_UPDATE_CHECK: 'false',
  })],
  endpoints: [port(8080, 18192)],
  volumes: [volume(sso ? ssoVolumes + '-webui' : local ? 'models-local-webui' : 'models-webui-data', '/app/backend/data'),
    ...(multi ? [volume(ssoVolumes + '-webui-key', '/webui-key', true)] : [])],
});
await save('webui/models/.block', {
  ...base('service', '/webui/models', modelsImage, 'models'),
  link: 'models/models', endpoints: [port(8789, 18193)],
});
