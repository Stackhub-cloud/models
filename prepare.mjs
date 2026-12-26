import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync, gunzipSync } from 'node:zlib';

const { values: args } = parseArgs({ options: {
  check: { type: 'boolean' }, mount: { type: 'string' }, ollama: { type: 'boolean' },
  'allow-pull': { type: 'boolean' }, 'local-only': { type: 'boolean' },
} });
if ((args.ollama && !args.mount) || ((args['allow-pull'] || args['local-only']) && !args.ollama)) {
  throw new Error('Use --mount PATH --ollama with optional --allow-pull and --local-only.');
}
if (args.check && args.mount) throw new Error('--check only verifies the checked-in default manifest.');
const target = args.mount ? resolve(args.mount) : fileURLToPath(new URL('.', import.meta.url));
const url = join(target, '.block');
const checking = args.check;
const previous = checking ? await readFile(url, 'utf8') : undefined;
const previousEnv = previous ? new Map(JSON.parse(previous).env.map(({ key, value }) => [key, value])) : new Map();
const existing = previousEnv.get('MODELS_STACKHUB_ORIGIN');
const origin = args['local-only'] ? undefined : process.env.MODELS_STACKHUB_ORIGIN || existing || 'https://stackhub-oauth.onrender.com';
if (origin && (new URL(origin).origin !== origin || !origin.startsWith('https://'))) throw new Error('Use an exact HTTPS StackHub origin.');
const image = 'node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f';
const ollamaImage = 'ollama/ollama@sha256:4dea9fb511947e24a84237bb636b0203abcb2ff0d3fbc7b4ff865deb91362131';
const hash = name => createHash('md5').update('/' + name).digest('hex');
const env = (key, value) => ({ key, value });
const source = await readFile(new URL('./server.mjs', import.meta.url));
const existingBundle = previousEnv.get('MODELS_BUNDLE');
if (checking && (!existingBundle || !gunzipSync(Buffer.from(existingBundle, 'base64')).equals(source))) {
  throw new Error('Run node prepare.mjs to refresh the manifest bundle.');
}
const bundle = checking ? existingBundle : gzipSync(source).toString('base64');
const manifest = {
  version: 1, type: 'service', name: 'models', path: '/models', rank: 2, mode: 'absolute',
  image: { name: image },
  hash: hash(image),
  command: ['/bin/sh'],
  args: ['-ec', 'umask 077; printf "%s" "\\$MODELS_BUNDLE" | base64 -d | gzip -d > /tmp/models.mjs; unset MODELS_BUNDLE; exec node /tmp/models.mjs'],
  env: [
    env('com.microstacks.block.bind', 'true'),
    env('MODELS_HOST', '0.0.0.0'),
    ...(origin ? [env('MODELS_STACKHUB_ORIGIN', origin)] : []),
    ...(args.ollama ? [env('MODELS_OLLAMA', '1')] : []),
    ...(args['allow-pull'] ? [env('MODELS_OLLAMA_ALLOW_PULL', '1')] : []),
    env('MODELS_BUNDLE', bundle),
  ],
  endpoints: [{ port: 8789, virtual: 18193, protocol: 'tcp' }],
  health: { disabled: true },
};
const contents = JSON.stringify(manifest, null, 2) + '\n';
if (checking && previous !== contents) throw new Error('Run node models/prepare.mjs to refresh the manifest.');
if (!checking) {
  await mkdir(target, { recursive: true });
  await writeFile(url, contents);
}
if (args.ollama) {
  const child = {
    version: 1, type: 'service', name: 'ollama', path: '/models/ollama', rank: 2, mode: 'relative',
    image: { name: ollamaImage }, hash: hash(ollamaImage), command: ['/bin/ollama'], args: ['serve'],
    env: [env('com.microstacks.block.bind', 'true'), env('OLLAMA_HOST', '0.0.0.0:11434'), env('OLLAMA_NO_CLOUD', '1')],
    endpoints: [{ port: 11434, protocol: 'tcp' }], health: { disabled: true },
    volumes: [{ type: 'volume', source: 'ollama-models', target: '/root/.ollama' }],
  };
  await mkdir(join(target, 'ollama'), { recursive: true });
  await writeFile(join(target, 'ollama', '.block'), JSON.stringify(child, null, 2) + '\n');
}
