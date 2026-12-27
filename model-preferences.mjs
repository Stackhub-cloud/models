import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

const selectable = /^(?:chatgpt|ollama|openai|anthropic|gemini|edge)\/[A-Za-z0-9_.:/-]{1,200}$/;

export function modelPreferences(file) {
  async function state() {
    try {
      const value = (await readFile(file, 'utf8')).trim();
      return value === 'none' || selectable.test(value) ? value : undefined;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function write(value) {
    const temporary = file + '.' + randomUUID();
    try {
      await writeFile(temporary, value + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  }
  return {
    state,
    async read() { const current = await state(); return current === 'none' ? undefined : current; },
    skip: () => write('none'),
    async save(value, catalog) {
      if (typeof value !== 'string' || !selectable.test(value) || !catalog.some(item => item.id === value)) return false;
      await write(value);
      return true;
    },
  };
}
