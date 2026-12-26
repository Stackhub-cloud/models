import { readFile, unlink } from 'node:fs/promises';
import { createModelsService } from './server.mjs';

// A disposable test broker only. The normal launcher never loads this module.
const filename = '/tmp/models-smoke-key';
const apiKey = (await readFile(filename, 'utf8')).trim();
await unlink(filename);
if (!/^[\x21-\x7e]{1,1024}$/.test(apiKey)) throw new Error('A valid Anthropic API key is required.');
const grant = 'Bearer ' + process.env.MODELS_SMOKE_GRANT;
const origin = 'https://models-smoke.invalid';
let catalog;

async function model() {
  if (!catalog) {
    catalog = (async () => {
      const response = await fetch('https://api.anthropic.com/v1/models', {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Anthropic refused model listing.');
      const { data } = await response.json();
      const requested = process.env.MODELS_SMOKE_ANTHROPIC_MODEL;
      const found = requested ? data.find(({ id }) => id === requested) :
        data.find(({ id }) => id.includes('haiku')) ?? data[0];
      if (!found?.id) throw new Error('No matching Anthropic model is available.');
      return found.id;
    })().catch(error => { catalog = undefined; throw error; });
  }
  return catalog;
}

createModelsService({
  stackHubOrigin: origin, ollama: true, allowOllamaPull: true,
  async fetcher(url, init) {
    const request = new Request(url, init);
    const target = new URL(request.url);
    if (target.origin !== origin) return fetch(request);
    if (request.headers.get('authorization') !== grant) return new Response(null, { status: 401 });
    try {
      const id = await model();
      if (target.pathname === '/api/my-models/app/catalog') {
        return Response.json({ connections: [{ provider: 'anthropic', models: [id] }] });
      }
      if (target.pathname === '/api/my-models/app/credential') {
        const { provider, model } = await request.json();
        if (provider === 'anthropic' && model === id) return Response.json({ apiKey });
      }
    } catch {
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 404 });
  },
}).listen(18193, '127.0.0.1');
