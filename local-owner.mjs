import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function createStackHubIdentity({ sessions, issuer, now = Date.now }) {
  if (!issuer?.startsWith('https://') || new URL(issuer).origin !== issuer) throw new Error('Use the exact StackHub issuer.');
  return async function identity(req) {
    const prefix = '__Host-stackhub_session=';
    const cookies = (req.headers.cookie ?? '').split(';').map(x => x.trim()).filter(x => x.startsWith(prefix));
    const token = cookies.length === 1 && cookies[0].slice(prefix.length);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    try {
      const hash = createHash('sha256').update(token).digest('hex');
      const record = JSON.parse(await readFile(join(sessions, hash + '.json'), 'utf8'));
      const generation = await readFile(join(sessions, 'generation'), 'utf8');
      if (record.generation === generation && record.expires > now() && record.issuer === issuer &&
          typeof record.subject === 'string' && /^user_[A-Za-z0-9]{1,128}$/.test(record.subject)) {
        return { issuer: record.issuer, subject: record.subject };
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
}

export function createLocalOwner({ sessions, ownerFile, issuer, now }) {
  const identity = createStackHubIdentity({ sessions, issuer, now });
  async function owner(req, enroll = false) {
    const account = await identity(req);
    if (!account) return 401;
    const subject = JSON.stringify([account.issuer, account.subject]);
    try { return (await readFile(ownerFile, 'utf8')) === subject ? 204 : 403; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!enroll) return 409;
    await mkdir(dirname(ownerFile), { recursive: true, mode: 0o700 });
    const temporary = ownerFile + '.' + randomUUID();
    await writeFile(temporary, subject, { flag: 'wx', mode: 0o600 });
    try { await link(temporary, ownerFile); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { await unlink(temporary); }
    return (await readFile(ownerFile, 'utf8')) === subject ? 204 : 403;
  }
  return owner;
}
