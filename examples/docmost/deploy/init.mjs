import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
const env = `DOCMOST_PORT=18116\nAPP_SECRET=${randomBytes(32).toString('hex')}\nDB_PASSWORD=${randomBytes(24).toString('hex')}\n`;
await writeFile(new URL('.env', import.meta.url), env, { flag: 'wx', mode: 0o600 });
console.log('Created private deploy/.env. Existing configuration is never overwritten.');
