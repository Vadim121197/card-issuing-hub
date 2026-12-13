import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { FieldCipher, configureFieldCipher } from '../crypto/field-cipher';
import { createDb, runMigrations, type DbHandle } from '../db/client';

/** Fixed key for tests only (32 bytes of 0x07). */
export const TEST_DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface TestDatabase extends DbHandle {
  url: string;
  stop(): Promise<void>;
}

/**
 * A Postgres with all migrations applied.
 * Default: a throwaway Testcontainers instance (needs Docker).
 * Set TEST_DATABASE_URL to use an existing, disposable database instead (no Docker).
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  configureFieldCipher(new FieldCipher(TEST_DATA_ENCRYPTION_KEY));
  const external = process.env.TEST_DATABASE_URL;
  const container = external ? undefined : await new PostgreSqlContainer('postgres:16-alpine').start();
  const url = external ?? container!.getConnectionUri();
  const handle = createDb(url, { max: external ? 1 : 5 });
  await runMigrations(handle.db, MIGRATIONS_FOLDER);
  return {
    ...handle,
    url,
    stop: async () => {
      await handle.close();
      await container?.stop();
    },
  };
}
