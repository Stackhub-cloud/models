import { serveLocalModels } from './local-connect.mjs';
import { createLocalOwner } from './local-owner.mjs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { modelPreferences } from './model-preferences.mjs';

export async function serveLocalSSO(env) {
  const owner = createLocalOwner({ sessions: '/stack-sessions', ownerFile: '/models-state/owner', issuer: env.MODELS_STACKHUB_ORIGIN });
  let authorize = owner;
  let toolClient;
  if (env.MODELS_MAIL_CLIENT === '1') {
    const file = '/mail-model-key/key';
    try { await writeFile(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const key = (await readFile(file, 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('Invalid local Models service key.');
    const expected = Buffer.from('Bearer ' + key);
    const preferences = modelPreferences('/models-state/default-model');
    const mailClient = req => {
      const actual = Buffer.from(req.headers.authorization || '');
      return !req.headers.cookie && actual.length === expected.length && timingSafeEqual(expected, actual);
    };
    toolClient = req => mailClient(req) ? 'private-mail' : undefined;
    authorize = async req => {
      if (mailClient(req) && ['/v1/models', '/v1/chat/completions'].includes(req.url)) {
        return await preferences.read() ? 204 : 401;
      }
      return owner(req);
    };
  }
  serveLocalModels(env, owner, authorize, toolClient);
}
