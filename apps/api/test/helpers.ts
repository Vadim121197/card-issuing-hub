import { TEST_DATA_ENCRYPTION_KEY } from '@hub/core/testing';
import type { AppConfig } from '../src/config';

/** A complete test configuration; rate limits are effectively off unless a test lowers them. */
export function makeConfig(p: { databaseUrl: string; interlaceUrl: string }, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    NODE_ENV: 'test',
    PORT: 0,
    LOG_LEVEL: 'silent',
    DATABASE_URL: p.databaseUrl,
    REDIS_URL: 'redis://unused',
    JWT_SECRET: 'x'.repeat(40),
    JWT_TTL_SECONDS: 900,
    DATA_ENCRYPTION_KEY: TEST_DATA_ENCRYPTION_KEY,
    DATA_ENCRYPTION_KEYS_PREVIOUS: [],
    INTERLACE_BASE_URL: p.interlaceUrl,
    INTERLACE_ACCESS_TOKEN: 'tok',
    INTERLACE_WEBHOOK_SECRETS_PREVIOUS: [],
    RUN_MIGRATIONS: false,
    MIGRATIONS_DIR: '',
    CORS_ORIGINS: [],
    TRUST_PROXY: 0,
    RATE_LIMIT_ENABLED: true,
    RATE_LIMIT_IP_PER_MIN: 100_000,
    RATE_LIMIT_KEY_PER_MIN: 100_000,
    AUTH_FAIL_PER_15MIN: 100_000,
    ALLOW_INSECURE_DEV_SECRETS: false,
    ...overrides,
  };
}
