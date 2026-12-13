import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEV_DATA_ENCRYPTION_KEY } from '@hub/core';
import { loadConfig } from '../src/config';

const good = () => ({
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://db/hub',
  JWT_SECRET: randomBytes(32).toString('hex'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  INTERLACE_BASE_URL: 'https://api.interlace.example',
  INTERLACE_ACCESS_TOKEN: randomBytes(16).toString('hex'),
});

describe('production configuration guard', () => {
  it('accepts real secrets', () => {
    expect(() => loadConfig(good())).not.toThrow();
  });

  it('refuses development placeholders in production', () => {
    expect(() => loadConfig({ ...good(), JWT_SECRET: 'dev-only-secret-dev-only-secret-dev-only' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...good(), DATA_ENCRYPTION_KEY: DEV_DATA_ENCRYPTION_KEY })).toThrow(/DATA_ENCRYPTION_KEY/);
    expect(() => loadConfig({ ...good(), INTERLACE_ACCESS_TOKEN: 'mock-access-token' })).toThrow(/INTERLACE_ACCESS_TOKEN/);
  });

  it('refuses a localhost or mock Interlace URL in production', () => {
    expect(() => loadConfig({ ...good(), INTERLACE_BASE_URL: 'http://interlace-mock:4010' })).toThrow(/INTERLACE_BASE_URL/);
    expect(() => loadConfig({ ...good(), INTERLACE_BASE_URL: 'http://localhost:4010' })).toThrow(/INTERLACE_BASE_URL/);
  });

  it('allows placeholders outside production, or with the explicit demo override', () => {
    const dev = { ...good(), NODE_ENV: 'development', JWT_SECRET: 'dev-only-secret-dev-only-secret-dev-only', INTERLACE_BASE_URL: 'http://localhost:4010' };
    expect(() => loadConfig(dev)).not.toThrow();
    expect(() => loadConfig({ ...dev, NODE_ENV: 'production', ALLOW_INSECURE_DEV_SECRETS: 'true' })).not.toThrow();
  });

  it('parses list and boolean settings', () => {
    const c = loadConfig({ ...good(), CORS_ORIGINS: 'https://a.example, https://b.example', RATE_LIMIT_ENABLED: 'false' });
    expect(c.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
    expect(c.RATE_LIMIT_ENABLED).toBe(false);
  });
});
