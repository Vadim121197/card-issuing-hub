import { fileURLToPath } from 'node:url';
import { createDb, runMigrations } from './db/client';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const handle = createDb(url, { max: 1 });
await runMigrations(handle.db, fileURLToPath(new URL('../drizzle', import.meta.url)));
await handle.close();
console.log('migrations applied');
