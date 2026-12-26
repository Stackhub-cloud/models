import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const output = process.argv[2] && resolve(process.argv[2]);
if (!output) throw new Error('Usage: node prepare-webui.mjs OUTPUT');
const host = 'models-webui.microstacks.local';
const publicOrigin = 'https://' + host;
const issuer = 'https://stackhub-oauth.onrender.com';
const root = JSON.parse(await readFile(new URL('./.block', import.meta.url), 'utf8'));
const template = root.type === 'service' ? root :
  JSON.parse(await readFile(new URL('./models/.block', import.meta.url), 'utf8'));
const webui = 'ghcr.io/open-webui/open-webui@sha256:3b7c536d0441ffe9fe38f214f371d294e62e67d1d3dd8fe85bfda2a6379cfbe4';
const ollama = 'ollama/ollama@sha256:4dea9fb511947e24a84237bb636b0203abcb2ff0d3fbc7b4ff865deb91362131';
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
function caddy(config) {
  return {
    command: ['/bin/sh'],
    args: ['-ec', 'printf "%s" "\\$MODELS_CADDYFILE" | base64 -d | exec caddy run --config /dev/stdin --adapter caddyfile'],
    env: [bind, { key: 'MODELS_CADDYFILE', value: Buffer.from(config).toString('base64') }],
  };
}
await save('.stack', {
  version: 1, type: 'gateway', image: { name: 'caddy:2' }, mode: 'relative', health: { disabled: true },
  ...caddy(`{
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
  endpoints: [port(80), port(443)],
  volumes: [volume('microstacks-local-tls', '/run/microstacks/tls', true)],
});
await save('.block', {
  ...base('component', '/', 'caddy:2', 'webui-gateway'),
  ...caddy(`{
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
}`),
  endpoints: [port(8787, 80)],
});

const library = {};
for (const file of ['server.mjs', 'webui-session.mjs']) library[file] = await readFile(new URL(file, import.meta.url), 'utf8');
const bundle = gzipSync(JSON.stringify(library)).toString('base64');
const loader = `import { mkdtempSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
const folder = mkdtempSync('/tmp/models-webui-');
const files = JSON.parse(gunzipSync(Buffer.from(process.env.MODELS_WEBUI_BUNDLE, 'base64')).toString());
for (const name of ['server.mjs', 'webui-session.mjs']) writeFileSync(folder + '/' + name, files[name], { mode: 0o600 });
const { serveWebUIModels } = await import(pathToFileURL(folder + '/webui-session.mjs'));
serveWebUIModels(process.env);`;
await save('models/.block', {
  ...base('service', '/models', template.image.name),
  command: ['node'], args: ['--input-type=module', '-e', loader],
  env: [bind, ...env({ MODELS_PUBLIC_ORIGIN: publicOrigin, MODELS_STACKHUB_ORIGIN: issuer, MODELS_WEBUI_BUNDLE: bundle })],
  endpoints: [port(8789, 18193), port(8788, 18191)],
  volumes: [volume('models-webui-owner', '/owner')],
});
await save('models/ollama/.block', {
  ...base('service', '/models/ollama', ollama),
  command: ['/bin/ollama'], args: ['serve'],
  env: [bind, ...env({ OLLAMA_HOST: '0.0.0.0:11434', OLLAMA_NO_CLOUD: '1' })],
  endpoints: [port(11434)],
  volumes: [volume('models-webui-ollama', '/root/.ollama')],
});
await save('webui/.block', {
  ...base('service', '/webui', webui),
  command: ['bash'], args: ['start.sh'],
  env: [bind, ...env({
    WEBUI_URL: publicOrigin, WEBUI_AUTH: 'true', WEBUI_AUTH_COOKIE_SECURE: 'true', ENABLE_PERSISTENT_CONFIG: 'False',
    WEBUI_AUTH_TRUSTED_EMAIL_HEADER: 'X-StackHub-WebUI-User', ENABLE_LOGIN_FORM: 'false',
    OLLAMA_BASE_URL: 'http://127.0.0.1:18193', OPENAI_API_BASE_URL: 'http://127.0.0.1:18193/v1',
    OPENAI_API_KEY: 'unused-local-endpoint',
    OPENAI_API_CONFIGS: JSON.stringify({ '0': { auth_type: 'none', forward_cookies: true } }),
    OFFLINE_MODE: 'true', ENABLE_VERSION_UPDATE_CHECK: 'false',
  })],
  endpoints: [port(8080, 18192)],
  volumes: [volume('models-webui-data', '/app/backend/data')],
});
await save('webui/models/.block', {
  ...base('service', '/webui/models', template.image.name, 'models'),
  link: 'models/models', endpoints: [port(8789, 18193)],
});
