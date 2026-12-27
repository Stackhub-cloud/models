import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const [app, path] = process.argv.slice(2);
if (!['damail', 'inbox'].includes(app) || !path) throw new Error('Usage: node prepare-mail-preview.mjs damail|inbox CHECKOUT');
const root = resolve(path);
const temp = await mkdtemp(join(tmpdir(), 'mail-models-'));
const origin = `https://${app}.microstacks.local`;
const volumePrefix = `${app}-model-preview-`;
const open = (base, name) => readFile(join(base, name), 'utf8').then(JSON.parse);
async function save(name, value) {
  const file = join(root, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2) + '\n');
}
function settings(block, values) {
  block.env = [...(block.env ?? []).filter(item => !Object.hasOwn(values, item.key)),
    ...Object.entries(values).map(([key, value]) => ({ key, value }))];
}
function privateVolume(source, target, readOnly = false) { return { type: 'volume', source: volumePrefix + source, target, ...(readOnly && { readOnly }) }; }
const port = (port, virtual) => ({ port, virtual, protocol: 'tcp' });
async function* files(directory = '') {
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.block' && entry.name !== '.stack') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.name === '.stack' || entry.name === '.block') yield path;
  }
}

try {
  execFileSync(process.execPath, [fileURLToPath(new URL('./prepare-webui.mjs', import.meta.url)), temp, '--chatgpt-sso']);
  // Use new volumes, preserving the existing mail deployment for rollback.
  for await (const name of files()) {
    const block = await open(root, name);
    if (!block.volumes?.length) continue;
    for (const volume of block.volumes) if (volume.type === 'volume' && volume.source !== 'microstacks-local-tls') {
      volume.source = volumePrefix + volume.source;
    }
    await save(name, block);
  }
  const gateway = await open(root, '.stack');
  const caddy = gateway.env.find(e => e.key.endsWith('_CADDYFILE'));
  const config = caddy && Buffer.from(caddy.value, 'base64').toString();
  if (!config?.includes(origin + ' {') || !config.includes('\troute {')) throw new Error('Expected the existing HTTPS StackHub-auth mail gateway.');
  const bridge = app === 'damail' ? '/api/stack/bridge' : '/api/auth/workos/gateway';
  const routes = `
    @model_setup path /models/connect /models/connect/*
    handle @model_setup {
      reverse_proxy 127.0.0.1:18194
    }
    handle /login/complete {
      reverse_proxy 127.0.0.1:18191
    }
    handle /_models/* {
      respond 404
    }
    @app_bridge path ${bridge}
    forward_auth @app_bridge 127.0.0.1:18194 {
      uri /_models/local-ready?navigation=1
    }
`;
  const bind = { key: 'com.microstacks.block.bind', value: 'true' };
  const originBlock = config.slice(config.indexOf(origin + ' {') + origin.length + 2).trimEnd();
  const appPort = 18195;
  const rootConfig = '{\n  admin off\n}\n:8787 {' + originBlock
    .replace(/^\s*(?:bind|tls) .+$/gm, '')
    .replace(/^(\s*reverse_proxy [^\n]*?)127\.0\.0\.1:80$/gm,
      (_, directive) => `${directive}127.0.0.1:${appPort} {\n        header_up X-Forwarded-Proto https\n      }`)
    .replace(/^(\s*forward_auth [^\n]*?)127\.0\.0\.1:80 \{$/gm,
      (_, directive) => `${directive}127.0.0.1:${appPort} {\n        header_up X-Forwarded-Proto https`)
    .replace('\troute {', '\troute {\n' + routes);
  if (/\b127\.0\.0\.1:80\b/.test(rootConfig)) throw new Error('The app gateway still refers to its old app port.');
  caddy.value = Buffer.from(config.slice(0, config.indexOf(origin + ' {')) + `${origin} {
    bind {$BIND_ADDRESS:0.0.0.0}
    tls /run/microstacks/tls/local/wildcard.crt /run/microstacks/tls/local/wildcard.key
    reverse_proxy 127.0.0.1:80
  }\n`).toString('base64');
  await save('.stack', gateway);

  const main = await open(root, '.block');
  await mkdir(join(root, 'app'));
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || ['app', 'stack-auth'].includes(entry.name)) continue;
    let child;
    try { child = await open(root, join(entry.name, '.block')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (child.path === '/ollama' && app === 'inbox') { await unlink(join(root, 'ollama/.block')); continue; }
    await rename(join(root, entry.name), join(root, 'app', entry.name));
  }
  for await (const name of files('app')) {
    const block = await open(root, name);
    block.path = '/app' + block.path;
    if (block.link?.startsWith(app + '/')) block.link = app + '/app' + block.link.slice(app.length);
    await save(name, block);
  }
  const routerImage = gateway.image;
  await save('.block', { ...main, type: 'component', name: app + '-gateway', image: routerImage,
    hash: createHash('md5').update('/' + routerImage.name).digest('hex'),
    command: ['/bin/sh'], args: ['-ec', 'printf "%s" "\\$MODELS_MAIL_CADDYFILE" | base64 -d | exec caddy run --config /dev/stdin --adapter caddyfile'],
    endpoints: [port(8787, 80)], env: [bind, { key: 'MODELS_MAIL_CADDYFILE', value: Buffer.from(rootConfig).toString('base64') }], volumes: [] });

  const model = await open(temp, 'models/.block');
  settings(model, { MODELS_PUBLIC_ORIGIN: origin, MODELS_APP_NAME: app === 'damail' ? 'DaMail' : 'Inbox Zero', MODELS_MAIL_CLIENT: '1' });
  model.endpoints = [port(8788, 18194), port(8789, 18193)];
  model.volumes = [privateVolume('models-state', '/models-state'), privateVolume('sessions', '/stack-sessions', true),
    privateVolume('mail-model-key', '/mail-model-key')];
  await save('models/.block', model);
  const ollama = await open(temp, 'models/ollama/.block');
  ollama.volumes = [privateVolume('ollama', '/root/.ollama')];
  await save('models/ollama/.block', ollama);

  const auth = await open(root, 'stack-auth/.block');
  const shared = await open(temp, 'auth/.block');
  if (!auth.env?.some(e => e.key === 'STACK_AUTH_ROUTER_KEY')) throw new Error('Keep the mail stack’s existing private Auth key.');
  auth.image = shared.image;
  auth.hash = shared.hash;
  auth.volumes = [...(auth.volumes ?? []), privateVolume('sessions', '/stack-sessions')];
  settings(auth, { STACK_AUTH_SETUP_PATH: '/models/connect?handoff=1',
    STACK_AUTH_SETUP_CHECK_URL: 'http://127.0.0.1:18194/_models/local-ready', STACK_AUTH_SESSION_DIR: '/stack-sessions' });
  await save('stack-auth/.block', auth);
  const authLink = await open(temp, 'auth/models/.block');
  await save('stack-auth/models/.block', { ...authLink, path: '/stack-auth/models', link: `${app}/models`, endpoints: [port(8788, 18194)] });
  await save('app/stack-auth/.block', { ...authLink, name: 'stack-auth', path: '/app/stack-auth', link: `${app}/stack-auth`,
    image: auth.image, hash: shared.hash, endpoints: [port(8788, 18191)] });
  for await (const name of files('stack-auth')) {
    const block = await open(root, name);
    if (!block.link || block.path === '/stack-auth/models' || !block.link.startsWith(app + '/')) continue;
    block.link = app + '/app' + block.link.slice(app.length);
    await save(name, block);
  }

  const proxy = await readFile(new URL('./mail-model-client.mjs', import.meta.url), 'utf8');
  const client = { version: 1, type: 'service', name: 'model-client', path: '/app/model-client', rank: 2,
    image: model.image, hash: createHash('md5').update('/' + model.image.name).digest('hex'), mode: 'relative', health: { disabled: true },
    command: ['node'], args: ['--input-type=module', '-e', 'const { createMailModelClient } = await import("data:text/javascript;base64," + process.env.MODELS_MAIL_PROXY); createMailModelClient().listen(8789, process.env.BIND_ADDRESS || "127.0.0.1");'],
    endpoints: [port(8789, 18193)], env: [{ key: 'com.microstacks.block.bind', value: 'true' },
      { key: 'MODELS_MAIL_PROXY', value: Buffer.from(proxy).toString('base64') }],
    volumes: [privateVolume('mail-model-key', '/mail-model-key', true)],
  };
  await save('app/model-client/.block', client);
  await save('app/model-client/models/.block', { ...authLink, path: '/app/model-client/models', link: `${app}/models`, endpoints: [port(8789, 18193)] });
  main.path = '/app';
  main.type = 'service';
  main.rank = 2;
  main.name = 'app';
  main.endpoints = main.endpoints.map(entry => ({ ...entry, virtual: appPort }));
  if (app === 'inbox') main.env = main.env.filter(entry => !['OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'LOCAL_LLM_THINKING'].includes(entry.key));
  settings(main, app === 'damail' ? { DAMAIL_CHATGPT_PLAN: 'false', DAMAIL_LOCAL_AI_URL: 'http://127.0.0.1:18193/v1',
    DAMAIL_LOCAL_AI_MODEL: 'models/default' } : { DEFAULT_LLMS: 'openai-compatible:models/default',
    OPENAI_COMPATIBLE_MODEL: 'models/default', OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:18193/v1' });
  await save('app/.block', main);
} finally { await rm(temp, { recursive: true, force: true }); }
