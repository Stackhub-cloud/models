import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

const selectable = /^(?:chatgpt\/[A-Za-z0-9_.:-]{1,200}|ollama\/[A-Za-z0-9_.:/-]{1,200})$/;

export function modelPreferences(file) {
  return {
    async read() {
      try {
        const value = (await readFile(file, 'utf8')).trim();
        return selectable.test(value) ? value : undefined;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    async save(value, catalog) {
      if (typeof value !== 'string' || !selectable.test(value) || !catalog.some(item => item.id === value)) return false;
      const temporary = file + '.' + randomUUID();
      try {
        await writeFile(temporary, value + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
      } finally { await rm(temporary, { force: true }); }
      return true;
    },
  };
}
