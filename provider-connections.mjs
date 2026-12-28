import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { ApiError } from './server.mjs';

export const providerNames = { openai: 'OpenAI API', anthropic: 'Anthropic', gemini: 'Google Gemini', edge: 'Local models' };
export const providerBases = { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai' };
export const edgeHost = 'host.edge.microstacks.local';
const legacyEdgeHost = 'com.microstacks.edge.local';
const defaultEdge = { port: 11434 };
const ids = new Set(Object.keys(providerNames));
const keyFormat = /^[\x21-\x7e]{1,1024}$/;
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535;
const textModel = (provider, id) => typeof id === 'string' && id.length <= 200 &&
  /^[A-Za-z0-9_.:-]+(?:\/[A-Za-z0-9_.:-]+)*$/.test(id) &&
  !/(?:^|[-/])(?:embed(?:ding)?|whisper|tts|audio|image|realtime|moderation|transcrib\w*)(?:[-/:]|$)/i.test(id) &&
  (provider !== 'openai' || !/^(?:dall-e|babbage|davinci|sora|text-)/.test(id));

function config(provider, values, stored = false) {
  if (!ids.has(provider)) throw new ApiError(404, 'Unknown model connection.');
  const key = typeof values?.key === 'string' ? values.key.trim() : '';
  if (provider === 'edge') {
    const raw = String(values?.port ?? (stored ? '' : defaultEdge.port));
    if (!/^\d{1,5}$/.test(raw) || !validPort(Number(raw))) throw new ApiError(400, 'Enter a valid local server port.');
    return { port: Number(raw) }; // Never send a cloud credential to the host endpoint.
  }
  if (!keyFormat.test(key)) throw new ApiError(400, 'Enter a valid API key.');
  return { key };
}

function target(provider, record) {
  if (provider === 'edge') return { base: 'http://' + edgeHost + ':' + record.port + '/v1', headers: {} };
  return { base: providerBases[provider], headers: provider === 'anthropic' ?
    { 'x-api-key': record.key, 'anthropic-version': '2023-06-01' } : { Authorization: 'Bearer ' + record.key } };
}

const dnsFailed = error => ['ENOTFOUND', 'EAI_AGAIN'].includes(error.cause?.code ?? error.code);
const privateIPv4 = address => {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
};

async function lookupEdge(host) {
  return new Resolver({ timeout: 1000, tries: 1 }).resolve4(host).catch(() => []);
}

export async function requestModelEndpoint(fetcher, url, options, resolveEdge = lookupEdge) {
  const endpoint = new URL(url);
  try { return await fetcher(endpoint, options); }
  catch (error) {
    if (endpoint.hostname !== edgeHost || !dnsFailed(error)) throw error;
    // Older Sandbox releases only publish this alias. Do not retry HTTP errors or established requests.
    const host = endpoint.host;
    const fallbackOptions = { ...options, headers: { ...options.headers, Host: host } };
    const primary = (await resolveEdge(edgeHost)).find(privateIPv4);
    if (primary) {
      endpoint.hostname = primary;
      return fetcher(endpoint, fallbackOptions);
    }
    endpoint.hostname = legacyEdgeHost;
    try { return await fetcher(endpoint, fallbackOptions); }
    catch (fallback) {
      if (!dnsFailed(fallback)) throw fallback;
      const legacy = (await resolveEdge(legacyEdgeHost)).find(privateIPv4);
      if (!legacy) throw error;
      endpoint.hostname = legacy;
      return fetcher(endpoint, fallbackOptions);
    }
  }
}

export function modelConnections(file, { fetcher = fetch, allowEdge = true } = {}) {
  const cache = new Map();
  const enabled = id => ids.has(id) && (id !== 'edge' || allowEdge);
  let writes = Promise.resolve();
  async function read() {
    let data;
    try { data = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    return Object.fromEntries(Object.entries(data).filter(([id]) => enabled(id)).map(([id, record]) => [id, config(id, record, true)]));
  }
  function update(provider, record) {
    const task = writes.then(async () => {
      const next = await read();
      if (record) next[provider] = record; else delete next[provider];
      const temporary = file + '.' + randomUUID();
      try {
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
      } finally { await rm(temporary, { force: true }); }
      cache.delete(provider);
    });
    writes = task.catch(() => {});
    return task;
  }
  async function catalog(provider, record) {
    const { base, headers } = target(provider, record);
    const signal = AbortSignal.timeout(provider === 'edge' ? 1800 : 5000);
    const models = new Map();
    let after;
    try {
      for (let i = 0; i < 4; i++) {
        const url = new URL(base + '/models');
        if (provider === 'anthropic') {
          url.searchParams.set('limit', '100');
          if (after) url.searchParams.set('after_id', after);
        }
        const response = await requestModelEndpoint(fetcher, url, { headers, signal, redirect: 'error' });
        if (!response.ok) {
          await response.body?.cancel();
          if ([401, 403].includes(response.status)) throw new ApiError(400, `${providerNames[provider]} rejected the connection.`);
          throw new Error();
        }
        const { data, has_more, last_id } = await response.json();
        if (!Array.isArray(data)) throw new Error();
        for (const model of data) if (textModel(provider, model?.id)) models.set(model.id, {
          id: provider + '/' + model.id, name: typeof model.display_name === 'string' ? model.display_name.slice(0, 120) : model.id,
          object: 'model', created: Number.isSafeInteger(model.created) ? model.created : 0, owned_by: provider,
        });
        if (provider !== 'anthropic' || !has_more || !textModel(provider, last_id) || last_id === after) break;
        after = last_id;
      }
      return [...models.values()];
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, provider === 'edge' ? `Cannot reach the model server at ${edgeHost}:${record.port}.` :
        `Could not load the ${providerNames[provider]} catalog.`);
    }
  }
  async function connectionStatus(id, record) {
    const status = { id, ...(id === 'edge' && { port: record.port }) };
    const key = JSON.stringify(record);
    let entry = cache.get(id);
    if (!entry || entry.key !== key || entry.until < Date.now()) {
      const result = catalog(id, record).then(models => ({ models }), () => ({ models: [], offline: true }));
      entry = { key, until: Date.now() + 30_000, result };
      cache.set(id, entry);
      // Share concurrent probes, but don't show a stale host result on the next page load.
      if (id === 'edge') void result.then(() => { if (cache.get(id)?.result === result) cache.delete(id); });
    }
    return { ...status, ...await entry.result };
  }
  return {
    async connect(provider, fields) {
      if (!enabled(provider)) throw new ApiError(404, 'Unknown model connection.');
      const record = config(provider, fields);
      const models = await catalog(provider, record);
      if (!models.length) throw new ApiError(409, 'The server did not return any chat models.');
      await update(provider, record);
    },
    async disconnect(provider) {
      if (!ids.has(provider)) throw new ApiError(404, 'Unknown model connection.');
      await update(provider);
    },
    async snapshot() {
      const records = await read();
      if (allowEdge) records.edge ??= defaultEdge;
      const checks = Object.entries(records).map(([id, record]) => connectionStatus(id, record));
      return (await Promise.all(checks)).filter(status => status.id !== 'edge' || status.models.length);
    },
    async hasEdgeModel(model) {
      if (!allowEdge) return false;
      const { models } = await connectionStatus('edge', (await read()).edge ?? defaultEdge);
      return models.some(item => item.id === model);
    },
    async endpoint(provider) {
      if (!enabled(provider)) return;
      const record = (await read())[provider] ?? (provider === 'edge' ? defaultEdge : undefined);
      if (record) return target(provider, record);
    },
    request(fetcher, url, options) { return requestModelEndpoint(fetcher, url, options); },
  };
}
