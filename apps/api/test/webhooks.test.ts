import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getWebhookEvent } from '@hub/core';
import { startTestDatabase, type TestDatabase } from '@hub/core/testing';
import { signWebhookResource } from '@hub/interlace-sdk';
import { createApp } from '../src/app';
import { makeConfig } from './helpers';

const SECRET = 'whsec-current-secret';
const OLD_SECRET = 'whsec-old-secret';
let testDb: TestDatabase;
const apps: INestApplication[] = [];

const boot = async (overrides: Parameters<typeof makeConfig>[1] = {}) => {
  const app = await createApp(
    makeConfig({ databaseUrl: testDb.url, interlaceUrl: 'http://127.0.0.1:1' }, {
      INTERLACE_WEBHOOK_SECRET: SECRET,
      INTERLACE_WEBHOOK_SECRETS_PREVIOUS: [OLD_SECRET],
      ...overrides,
    }),
    {
      interlace: { createWallet: async () => Promise.reject(new Error('unused')) },
      kybQueue: { enqueueSync: async () => undefined },
    },
  );
  await app.init();
  apps.push(app);
  return request(app.getHttpServer());
};

const delivery = (extra: Record<string, unknown> = {}) => {
  const resource = JSON.stringify({ accountId: randomUUID(), status: 'PASSED', name: 'Jane Roe' });
  return { id: randomUUID(), eventType: 'KYC.UPDATED', apiVersion: 'v3', resource, ...extra };
};

beforeAll(async () => {
  testDb = await startTestDatabase();
}, 120_000);
afterAll(async () => {
  for (const a of apps) await a.close();
  await testDb?.stop();
});

describe('POST /webhooks/interlace', () => {
  it('accepts a correctly signed event, stores it encrypted and acks 200', async () => {
    const http = await boot();
    const body = delivery();
    await http
      .post('/webhooks/interlace')
      .set('Signature', signWebhookResource(body.resource, SECRET))
      .send(body)
      .expect(200, { received: true });
    const row = await getWebhookEvent(testDb.db, 'interlace', body.id);
    expect(row).toMatchObject({ eventType: 'KYC.UPDATED', status: 'received', resource: body.resource });
    const raw = await testDb.pool.query('select resource from webhook_events where event_id = $1', [body.id]);
    expect(raw.rows[0].resource).not.toContain('Jane');
  });

  it('deduplicates Interlace retries', async () => {
    const http = await boot();
    const body = delivery();
    const sig = signWebhookResource(body.resource, SECRET);
    await http.post('/webhooks/interlace').set('Signature', sig).send(body).expect(200);
    await http.post('/webhooks/interlace').set('Signature', sig).send(body).expect(200);
    const n = await testDb.pool.query('select count(*)::int as n from webhook_events where event_id = $1', [body.id]);
    expect(n.rows[0].n).toBe(1);
  });

  it('rejects wrong, missing and tampered signatures and stores nothing', async () => {
    const http = await boot();
    const body = delivery();
    await http.post('/webhooks/interlace').set('Signature', signWebhookResource(body.resource, 'other')).send(body).expect(401);
    await http.post('/webhooks/interlace').send(body).expect(401);
    const tampered = { ...body, resource: body.resource.replace('PASSED', 'CANCELED') };
    await http.post('/webhooks/interlace').set('Signature', signWebhookResource(body.resource, SECRET)).send(tampered).expect(401);
    await http.post('/webhooks/interlace').set('Signature', 'x').send({ nonsense: true }).expect(401);
    expect(await getWebhookEvent(testDb.db, 'interlace', body.id)).toBeNull();
  });

  it('accepts a previous secret during rotation', async () => {
    const http = await boot();
    const body = delivery();
    await http.post('/webhooks/interlace').set('Signature', signWebhookResource(body.resource, OLD_SECRET)).send(body).expect(200);
  });

  it('acknowledges but ignores events of another apiVersion', async () => {
    const http = await boot();
    const body = delivery({ apiVersion: 'v2' });
    await http
      .post('/webhooks/interlace')
      .set('Signature', signWebhookResource(body.resource, SECRET))
      .send(body)
      .expect(200, { received: true, ignored: true });
    expect(await getWebhookEvent(testDb.db, 'interlace', body.id)).toBeNull();
  });

  it('uses a content hash as event id when none is supplied', async () => {
    const http = await boot();
    const { id: _id, ...body } = delivery();
    const sig = signWebhookResource(body.resource, SECRET);
    await http.post('/webhooks/interlace').set('Signature', sig).send(body).expect(200);
    await http.post('/webhooks/interlace').set('Signature', sig).send(body).expect(200);
    const n = await testDb.pool.query("select count(*)::int as n from webhook_events where event_id like 'sha256:%' and event_type = 'KYC.UPDATED' and resource is not null");
    expect(n.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('fails closed (503) when no secret is configured', async () => {
    const http = await boot({ INTERLACE_WEBHOOK_SECRET: undefined, INTERLACE_WEBHOOK_SECRETS_PREVIOUS: [] });
    const body = delivery();
    await http.post('/webhooks/interlace').set('Signature', signWebhookResource(body.resource, SECRET)).send(body).expect(503);
  });

  it('locks out an IP after repeated bad signatures, even for a valid one', async () => {
    const http = await boot({ AUTH_FAIL_PER_15MIN: 3 });
    const body = delivery();
    for (let i = 0; i < 3; i++) await http.post('/webhooks/interlace').set('Signature', 'bad').send(body).expect(401);
    const res = await http.post('/webhooks/interlace').set('Signature', signWebhookResource(body.resource, SECRET)).send(body).expect(429);
    expect(res.headers['retry-after']).toBeDefined();
  });
});
