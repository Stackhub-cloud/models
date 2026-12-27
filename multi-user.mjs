import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createCodexDevice } from './codex-device.mjs';
import { createLocalConnect } from './local-connect.mjs';
import { createStackHubIdentity } from './local-owner.mjs';
import { modelPreferences } from './model-preferences.mjs';
import { modelConnections } from './provider-connections.mjs';
import { createModelsService } from './server.mjs';

const listenOptions = { requestTimeout: 15_000, headersTimeout: 10_000 };

export function createMultiUserModels({ origin, issuer, sessions, directory, appKey, fetcher = fetch,
  makeChatGPT = directory => createCodexDevice({ directory, local: true, binary: '/opt/models-codex/node_modules/.bin/codex' }),
  maxAccounts = 64 }) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(appKey)) throw new Error('A private Models app key is required.');
  const identity = createStackHubIdentity({ sessions, issuer });
  const expected = Buffer.from('Bearer ' + appKey);
  const accounts = new Map();

  function accountFor({ issuer, subject }) {
    const id = createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex');
    if (!accounts.has(id)) {
      if (accounts.size >= maxAccounts) return;
      const setup = (async () => {
        const path = join(directory, id);
        await mkdir(path, { recursive: true, mode: 0o700 });
        const chatgpt = makeChatGPT(join(path, 'codex'));
        const preferences = modelPreferences(join(path, 'default-model'));
        const connections = modelConnections(join(path, 'providers.json'), { fetcher, allowEdge: false });
        // The outer handler verifies the session and picks the same account for setup and inference.
        const page = createLocalConnect({ origin, owner: async () => 204, chatgpt, preferences, connections }).listeners('request')[0];
        const model = createModelsService({ chatgpt, preferences, modelConnections: connections, fetcher,
          restrictToCatalog: true }).listeners('request')[0];
        return { page, model, chatgpt };
      })().catch(error => { accounts.delete(id); throw error; });
      accounts.set(id, setup);
    }
    return accounts.get(id);
  }

  function dispatch(api) {
    return async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (api && req.method === 'GET' && req.url === '/healthz') return res.writeHead(204).end();
        if (api) {
          const supplied = Buffer.from(req.headers.authorization ?? '');
          if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.writeHead(401).end();
        }
        const user = await identity(req);
        if (!user) {
          if (!api && req.method === 'GET' && (req.url === '/models/connect' || req.url === '/models/connect?handoff=1' ||
              req.url === '/_models/local-ready?navigation=1')) return res.writeHead(303, { Location: '/login' }).end();
          return res.writeHead(401).end();
        }
        if (api && (req.headers['x-stackhub-models-subject'] !== user.subject ||
            req.headers['x-stackhub-models-issuer'] !== user.issuer)) return res.writeHead(403).end();
        const account = await accountFor(user);
        if (!account) return res.writeHead(503).end();
        await (api ? account.model : account.page)(req, res);
      } catch {
        if (res.headersSent) res.end();
        else res.writeHead(503).end();
      }
    };
  }

  return {
    page: createServer(listenOptions, dispatch(false)),
    api: createServer(listenOptions, dispatch(true)),
    async shutdown() { for (const pending of accounts.values()) (await pending.catch(() => undefined))?.chatgpt.shutdown(); },
  };
}

export async function serveMultiUserModels(env) {
  const path = '/webui-key/key';
  try { await writeFile(path, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o644 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const models = createMultiUserModels({ origin: env.MODELS_PUBLIC_ORIGIN, issuer: env.MODELS_STACKHUB_ORIGIN,
    sessions: '/stack-sessions', directory: '/models-state/accounts', appKey: (await readFile(path, 'utf8')).trim() });
  const bind = env.BIND_ADDRESS || '127.0.0.1';
  models.page.listen(8788, bind);
  models.api.listen(8789, bind);
}
