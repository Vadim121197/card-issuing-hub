import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '@hub/core';
import { startTestDatabase, type TestDatabase } from '@hub/core/testing';
import { createApp } from '../src/app';
import { generateApiKey } from '../src/auth/auth';
import { MemoryRateLimiter } from '../src/security/rate-limit';
import { makeConfig } from './helpers';

let testDb: TestDatabase;
const apps: INestApplication[] = [];

const boot = async (overrides: Parameters<typeof makeConfig>[1] = {}) => {
  const app = await createApp(makeConfig({ databaseUrl: testDb.url, interlaceUrl: 'http://127.0.0.1:1' }, overrides), {
    interlace: { createWallet: async () => Promise.reject(new Error('unused')) },
    kybQueue: { enqueueSync: async () => undefined },
  });
  await app.init();
  apps.push(app);
  return request(app.getHttpServer());
};

async function seedKey(): Promise<string> {
  const [d] = await testDb.db.insert(schema.distributors).values({ name: `D-${randomUUID()}` }).returning();
  const key = generateApiKey();
  await testDb.db.insert(schema.apiKeys).values({
    distributorId: d!.id,
    name: 'admin',
    role: 'distributor_admin',
    prefix: key.prefix,
    secretHash: key.secretHash,
  });
  return key.plaintext;
}

beforeAll(async () => {
  testDb = await startTestDatabase();
}, 120_000);

afterAll(async () => {
  for (const a of apps) await a.close();
  await testDb?.stop();
});

describe('HTTP hardening', () => {
  it('sets security headers, hides the framework and does not enable CORS by default', async () => {
    const http = await boot();
    const res = await http.get('/health').set('Origin', 'https://evil.example').expect(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only the configured CORS origins', async () => {
    const http = await boot({ CORS_ORIGINS: ['https://app.example'] });
    const ok = await http.get('/health').set('Origin', 'https://app.example').expect(200);
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example');
    const bad = await http.get('/health').set('Origin', 'https://evil.example').expect(200);
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects oversized request bodies', async () => {
    const http = await boot();
    const key = await seedKey();
    const res = await http
      .post('/master-merchants')
      .set('x-api-key', key)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'x'.repeat(200_000) });
    expect(res.status).toBe(413);
  });
});

describe('rate limiting', () => {
  it('limits requests per client IP and tells the client when to retry', async () => {
    const http = await boot({ RATE_LIMIT_IP_PER_MIN: 5 });
    for (let i = 0; i < 5; i++) await http.get('/health').expect(200);
    const res = await http.get('/health').expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('locks out an IP after repeated failed authentications, without touching the database', async () => {
    const http = await boot({ AUTH_FAIL_PER_15MIN: 3 });
    for (let i = 0; i < 3; i++) {
      await http.get('/merchants').set('x-api-key', 'chk_aaaaaaaaaaaa_wrongwrongwrongwrongwrong').expect(401);
    }
    // even a different, valid key from the same IP is now refused
    const valid = await seedKey();
    await http.get('/merchants').set('x-api-key', valid).expect(429);
  });

  it('locks out guesses against one key prefix', async () => {
    const http = await boot({ AUTH_FAIL_PER_15MIN: 2 });
    const prefix = 'bbbbbbbbbbbb';
    for (let i = 0; i < 2; i++) {
      await http.get('/merchants').set('x-api-key', `chk_${prefix}_guess${i}guess${i}guess${i}guess`).expect(401);
    }
    const res = await http.get('/merchants').set('x-api-key', `chk_${prefix}_anotherguessanotherguess`);
    expect(res.status).toBe(429);
  });

  it('applies the same lockout to the token endpoint, and a JWT cannot mint another JWT', async () => {
    const http = await boot({ AUTH_FAIL_PER_15MIN: 2 });
    for (let i = 0; i < 2; i++) await http.post('/auth/token').set('x-api-key', 'chk_cccccccccccc_wrongwrongwrongwrong').expect(401);
    await http.post('/auth/token').set('x-api-key', 'chk_cccccccccccc_wrongwrongwrongwrong').expect(429);

    const http2 = await boot();
    const key = await seedKey();
    const tok = await http2.post('/auth/token').set('x-api-key', key).expect(200);
    await http2.post('/auth/token').set('Authorization', `Bearer ${tok.body.accessToken}`).expect(401);
  });

  it('holds an authenticated principal to its own budget', async () => {
    const http = await boot({ RATE_LIMIT_KEY_PER_MIN: 3 });
    const key = await seedKey();
    for (let i = 0; i < 3; i++) await http.get('/merchants').set('x-api-key', key).expect(200);
    await http.get('/merchants').set('x-api-key', key).expect(429);
  });

  it('can be switched off', async () => {
    const http = await boot({ RATE_LIMIT_ENABLED: false, RATE_LIMIT_IP_PER_MIN: 1 });
    for (let i = 0; i < 5; i++) await http.get('/health').expect(200);
  });
});

describe('MemoryRateLimiter', () => {
  it('starts a new window after the old one expires', async () => {
    let now = 1_000;
    const l = new MemoryRateLimiter(() => now);
    expect((await l.hit('k', 1000)).count).toBe(1);
    expect((await l.hit('k', 1000)).count).toBe(2);
    expect((await l.peek('k')).count).toBe(2);
    now += 1001;
    expect((await l.peek('k')).count).toBe(0);
    expect((await l.hit('k', 1000)).count).toBe(1);
  });
});
