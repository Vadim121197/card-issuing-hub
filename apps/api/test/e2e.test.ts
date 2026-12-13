import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, transitionKybCase } from '@hub/core';
import { startTestDatabase, type TestDatabase } from '@hub/core/testing';
import { InterlaceClient, InterlaceNetworkError, type UboInformation, type Wallet } from '@hub/interlace-sdk';
import { buildMockServer } from '@hub/interlace-mock';
import { createApp } from '../src/app';
import { generateApiKey } from '../src/auth/auth';
import type { Role } from '../src/auth/rbac';
import type { InterlacePort } from '../src/tokens';
import { makeConfig } from './helpers';

let testDb: TestDatabase;
let mock: FastifyInstance;
let app: INestApplication;
let http: ReturnType<typeof request>;
let failNextWallet = false;
let real: InterlaceClient;
const enqueued: string[] = [];

const company = (name: string) => ({
  companyName: name,
  industry: '522320',
  registrationCountry: 'GB',
  registrationNumber: randomUUID(),
  website: 'https://example.com',
});
const ubo: UboInformation = {
  uboFirstName: 'Ada',
  uboLastName: 'Lovelace',
  uboGender: 'F',
  uboCountryCode: 'GB',
  uboIdType: 'PASSPORT',
  uboIdNumber: 'X123',
  uboDob: '1990-01-01',
};

async function seedDistributor(name: string): Promise<{ distributorId: string; adminKey: string }> {
  const [d] = await testDb.db.insert(schema.distributors).values({ name }).returning();
  const key = generateApiKey();
  await testDb.db.insert(schema.apiKeys).values({
    distributorId: d!.id,
    name: 'admin',
    role: 'distributor_admin',
    prefix: key.prefix,
    secretHash: key.secretHash,
  });
  return { distributorId: d!.id, adminKey: key.plaintext };
}

const idem = () => randomUUID();
const post = (path: string, key: string, body?: object, idemKey = idem()) =>
  http.post(path).set('x-api-key', key).set('Idempotency-Key', idemKey).send(body);

async function createMaster(adminKey: string, name = 'Master') {
  const res = await post('/master-merchants', adminKey, { name });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}
async function createSub(key: string, masterId: string, name = 'Sub') {
  const res = await post(`/master-merchants/${masterId}/sub-merchants`, key, { name });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}
async function createKey(key: string, merchantId: string, role: Role) {
  const res = await post(`/merchants/${merchantId}/api-keys`, key, { name: role, role });
  expect(res.status).toBe(201);
  return res.body.apiKey as string;
}
/**
 * Plays the worker's role: submits the same KYB to the mock and walks the case to PASSED
 * through the real state machine.
 */
async function passKyb(merchantId: string, adminKey: string) {
  const body = { company: company('Good Co'), ubo };
  await http.put(`/merchants/${merchantId}/kyb`).set('x-api-key', adminKey).send(body).expect(200);
  const [m] = await testDb.db.select().from(schema.merchants).where(eq(schema.merchants.id, merchantId));
  await real.submitAccountKyb(m!.interlaceAccountId, {
    sourceType: 'lite_kyb',
    companyInformation: body.company,
    uboInformation: body.ubo,
  });
  const submit = await post(`/merchants/${merchantId}/kyb/submit`, adminKey).expect(200);
  await transitionKybCase(testDb.db, submit.body.id, { event: 'approve', actor: 'test' });
}

beforeAll(async () => {
  testDb = await startTestDatabase();
  mock = buildMockServer({ accessToken: 'tok', kybDecisionDelayMs: 0 });
  const baseUrl = await mock.listen({ port: 0, host: '127.0.0.1' });
  real = new InterlaceClient({ baseUrl, accessToken: 'tok' });
  // Wraps the real SDK; lets a test simulate one network failure.
  const interlace: InterlacePort = {
    createWallet: async (body, opts): Promise<Wallet> => {
      if (failNextWallet) {
        failNextWallet = false;
        throw new InterlaceNetworkError('simulated timeout');
      }
      return real.createWallet(body, opts);
    },
  };
  app = await createApp(
    makeConfig({ databaseUrl: testDb.url, interlaceUrl: baseUrl }),
    { interlace, kybQueue: { enqueueSync: async (id) => void enqueued.push(id) } },
  );
  await app.init();
  http = request(app.getHttpServer());
}, 120_000);

afterAll(async () => {
  await app?.close();
  await mock?.close();
  await testDb?.stop();
});

describe('authentication', () => {
  it('rejects missing and bogus credentials', async () => {
    await http.get('/merchants').expect(401);
    await http.get('/merchants').set('x-api-key', 'chk_000000000000_notarealsecretnotarealsecret').expect(401);
    await http.get('/merchants').set('Authorization', 'Bearer abc.def.ghi').expect(401);
  });

  it('exchanges an API key for a JWT that works as a Bearer token', async () => {
    const { adminKey } = await seedDistributor('JWT Dist');
    const tok = await http.post('/auth/token').set('x-api-key', adminKey).expect(200);
    expect(tok.body).toMatchObject({ tokenType: 'Bearer', expiresIn: 900 });
    await http.get('/merchants').set('Authorization', `Bearer ${tok.body.accessToken}`).expect(200);
  });

  it('never returns error bodies in any other shape', async () => {
    const res = await http.get('/merchants').expect(401);
    expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Missing credentials' } });
  });
});

describe('tenancy and RBAC', () => {
  it('isolates tenants and scopes keys to their subtree', async () => {
    const a = await seedDistributor('Dist A');
    const b = await seedDistributor('Dist B');
    const masterA1 = await createMaster(a.adminKey, 'A1');
    const masterA2 = await createMaster(a.adminKey, 'A2');
    const subA1 = await createSub(a.adminKey, masterA1.id);
    const masterB = await createMaster(b.adminKey, 'B');

    // another distributor cannot even tell that the merchant exists
    await http.get(`/merchants/${masterA1.id}`).set('x-api-key', b.adminKey).expect(404);
    await http.get(`/merchants/${masterB.id}`).set('x-api-key', a.adminKey).expect(404);

    const masterKey = await createKey(a.adminKey, masterA1.id, 'master_admin');
    const list = await http.get('/merchants').set('x-api-key', masterKey).expect(200);
    expect(list.body.items.map((m: { id: string }) => m.id).sort()).toEqual([masterA1.id, subA1.id].sort());
    await http.get(`/merchants/${masterA2.id}`).set('x-api-key', masterKey).expect(404);

    // a master can create sub-merchants under itself but not under a sibling master
    await createSub(masterKey, masterA1.id, 'Another sub');
    await post(`/master-merchants/${masterA2.id}/sub-merchants`, masterKey, { name: 'x' }).expect(404);
    // ...and cannot create masters
    await post('/master-merchants', masterKey, { name: 'nope' }).expect(403);

    const subKey = await createKey(masterKey, subA1.id, 'merchant_operator');
    const subList = await http.get('/merchants').set('x-api-key', subKey).expect(200);
    expect(subList.body.items).toHaveLength(1);
    await http.get(`/merchants/${masterA1.id}`).set('x-api-key', subKey).expect(404);
  });

  it('enforces role permissions and prevents privilege escalation', async () => {
    const { adminKey } = await seedDistributor('RBAC Dist');
    const master = await createMaster(adminKey);
    const sub = await createSub(adminKey, master.id);
    const viewerKey = await createKey(adminKey, sub.id, 'viewer');
    const operatorKey = await createKey(adminKey, sub.id, 'merchant_operator');

    await http.get(`/merchants/${sub.id}`).set('x-api-key', viewerKey).expect(200);
    await http.put(`/merchants/${sub.id}/kyb`).set('x-api-key', viewerKey).send({ company: company('X'), ubo }).expect(403);
    await post(`/merchants/${sub.id}/api-keys`, operatorKey, { name: 'k', role: 'viewer' }).expect(403); // no apikey:manage

    const masterKey = await createKey(adminKey, master.id, 'master_admin');
    await post(`/merchants/${master.id}/api-keys`, masterKey, { name: 'k', role: 'distributor_admin' }).expect(403);
    await post(`/merchants/${sub.id}/api-keys`, masterKey, { name: 'k', role: 'master_admin' }).expect(400); // sub is not a master
  });

  it('validates request bodies', async () => {
    const { adminKey } = await seedDistributor('Validation Dist');
    const res = await post('/master-merchants', adminKey, { name: '' }).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    await http.get('/merchants/not-a-uuid').set('x-api-key', adminKey).expect(400);
  });
});

describe('Idempotency-Key', () => {
  it('is required on POST endpoints', async () => {
    const { adminKey } = await seedDistributor('Idem Dist 1');
    const res = await http.post('/master-merchants').set('x-api-key', adminKey).send({ name: 'x' }).expect(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('replays the stored response for the same key and body, creating nothing twice', async () => {
    const { adminKey, distributorId } = await seedDistributor('Idem Dist 2');
    const key = idem();
    const first = await post('/master-merchants', adminKey, { name: 'Once' }, key).expect(201);
    const second = await post('/master-merchants', adminKey, { name: 'Once' }, key).expect(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const rows = await testDb.db.select().from(schema.merchants).where(eq(schema.merchants.distributorId, distributorId));
    expect(rows).toHaveLength(1);
  });

  it('rejects the same key with a different body (422) and does not store failures', async () => {
    const { adminKey } = await seedDistributor('Idem Dist 3');
    const key = idem();
    await post('/master-merchants', adminKey, { name: 'A' }, key).expect(201);
    const res = await post('/master-merchants', adminKey, { name: 'B' }, key).expect(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const badKey = idem();
    await post('/master-merchants', adminKey, { name: '' }, badKey).expect(400);
    await post('/master-merchants', adminKey, { name: 'fixed' }, badKey).expect(201); // retry after fixing
  });

  it('never persists a one-time API key in the idempotency table', async () => {
    const { adminKey, distributorId } = await seedDistributor('Idem Dist Secret');
    const master = await createMaster(adminKey);
    const key = idem();
    const created = await post(`/merchants/${master.id}/api-keys`, adminKey, { name: 'k', role: 'viewer' }, key).expect(201);
    expect(created.body.apiKey).toMatch(/^chk_/);

    // the plaintext secret is nowhere in the stored idempotency record
    const rows = await testDb.db
      .select()
      .from(schema.idempotencyKeys)
      .where(eq(schema.idempotencyKeys.distributorId, distributorId));
    expect(JSON.stringify(rows)).not.toContain(created.body.apiKey);

    // a replay does not re-issue the secret
    const replay = await post(`/merchants/${master.id}/api-keys`, adminKey, { name: 'k', role: 'viewer' }, key).expect(409);
    expect(replay.body.error.code).toBe('IDEMPOTENT_RESPONSE_UNAVAILABLE');
    expect(JSON.stringify(replay.body)).not.toContain(created.body.apiKey);
  });

  it('serialises concurrent requests with the same key', async () => {
    const { adminKey, distributorId } = await seedDistributor('Idem Dist 4');
    const key = idem();
    const results = await Promise.all([1, 2, 3].map(() => post('/master-merchants', adminKey, { name: 'Race' }, key)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    const rows = await testDb.db.select().from(schema.merchants).where(eq(schema.merchants.distributorId, distributorId));
    expect(rows).toHaveLength(1);
  });
});

describe('KYB onboarding', () => {
  it('walks DRAFT -> SUBMITTED and freezes the data', async () => {
    const { adminKey } = await seedDistributor('KYB Dist');
    const master = await createMaster(adminKey);

    await http.get(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).expect(404);
    await post(`/merchants/${master.id}/kyb/submit`, adminKey).expect(409); // nothing saved yet

    const draft = await http.put(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).send({ company: company('Acme'), ubo }).expect(200);
    expect(draft.body.status).toBe('DRAFT');
    await http.put(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).send({ company: company('Acme 2'), ubo }).expect(200);

    const submitted = await post(`/merchants/${master.id}/kyb/submit`, adminKey).expect(200);
    expect(submitted.body.status).toBe('SUBMITTED');
    expect(enqueued).toContain(submitted.body.id);

    await http.put(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).send({ company: company('Late'), ubo }).expect(409);
    const again = await post(`/merchants/${master.id}/kyb/submit`, adminKey).expect(409);
    expect(again.body.error.code).toBe('KYB_INVALID_STATE');

    const events = await testDb.db.select().from(schema.kybEvents).where(eq(schema.kybEvents.caseId, submitted.body.id));
    expect(events.map((e) => `${e.fromStatus}>${e.toStatus}`)).toEqual(['DRAFT>SUBMITTED']);
  });

  it('keeps company/UBO details encrypted at rest and out of the idempotency table', async () => {
    const { adminKey, distributorId } = await seedDistributor('PII Dist');
    const master = await createMaster(adminKey);
    const uniqueName = `Confidential Holdings ${randomUUID()}`;
    const body = { company: company(uniqueName), ubo };
    await http.put(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).send(body).expect(200);

    // the API still returns plaintext to an authorised caller (transparent decryption)
    const read = await http.get(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).expect(200);
    expect(read.body.company.companyName).toBe(uniqueName);
    expect(read.body.ubo.uboIdNumber).toBe('X123');

    // ...but the database holds only ciphertext
    const raw = await testDb.db.execute(
      sql`select company, ubo from kyb_cases where merchant_id = ${master.id}`,
    );
    const row = raw.rows[0] as { company: string; ubo: string };
    expect(row.company.startsWith('enc:v1:')).toBe(true);
    expect(row.ubo.startsWith('enc:v1:')).toBe(true);
    expect(JSON.stringify(row)).not.toContain(uniqueName);
    expect(JSON.stringify(row)).not.toContain('X123');

    // an idempotent response must not carry PII, so nothing sensitive is persisted there either
    const submit = await post(`/merchants/${master.id}/kyb/submit`, adminKey).expect(200);
    expect(submit.body).not.toHaveProperty('company');
    expect(submit.body).not.toHaveProperty('ubo');
    const stored = await testDb.db
      .select()
      .from(schema.idempotencyKeys)
      .where(eq(schema.idempotencyKeys.distributorId, distributorId));
    expect(JSON.stringify(stored)).not.toContain(uniqueName);
    expect(JSON.stringify(stored)).not.toContain('X123');
  });

  it('can be reopened after a rejection and resubmitted', async () => {
    const { adminKey } = await seedDistributor('KYB Dist 2');
    const master = await createMaster(adminKey);
    await http.put(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).send({ company: company('Bad'), ubo });
    const submitted = await post(`/merchants/${master.id}/kyb/submit`, adminKey).expect(200);
    await post(`/merchants/${master.id}/kyb/reopen`, adminKey).expect(409); // not rejected yet
    await transitionKybCase(testDb.db, submitted.body.id, { event: 'reject', actor: 'test', reason: 'nope' });
    const rejected = await http.get(`/merchants/${master.id}/kyb`).set('x-api-key', adminKey).expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', decisionReason: 'nope' });
    expect((await post(`/merchants/${master.id}/kyb/reopen`, adminKey).expect(200)).body.status).toBe('DRAFT');
  });
});

describe('CryptoConnect wallets', () => {
  it('requires KYB PASSED', async () => {
    const { adminKey } = await seedDistributor('Wallet Dist 1');
    const master = await createMaster(adminKey);
    const res = await post(`/merchants/${master.id}/wallets`, adminKey, { nickname: 'main' }).expect(409);
    expect(res.body.error.code).toBe('KYB_NOT_PASSED');
  });

  it('creates a wallet via the mock, stores bigint balances and replays on the same key', async () => {
    const { adminKey } = await seedDistributor('Wallet Dist 2');
    const master = await createMaster(adminKey);
    const sub = await createSub(adminKey, master.id);
    await passKyb(sub.id, adminKey);

    const key = idem();
    const created = await post(`/merchants/${sub.id}/wallets`, adminKey, { nickname: 'main' }, key).expect(201);
    expect(created.body).toMatchObject({ merchantId: sub.id, status: 'ACTIVE', nickname: 'main' });
    expect(created.body.balances[0]).toMatchObject({ availableMinor: '0', frozenMinor: '0', pendingMinor: '0' });
    expect(created.body.addresses.length).toBeGreaterThan(0);

    const replay = await post(`/merchants/${sub.id}/wallets`, adminKey, { nickname: 'main' }, key).expect(201);
    expect(replay.body.id).toBe(created.body.id);
    const other = await post(`/merchants/${sub.id}/wallets`, adminKey, { nickname: 'second' }).expect(201);
    expect(other.body.id).not.toBe(created.body.id);

    const list = await http.get(`/merchants/${sub.id}/wallets`).set('x-api-key', adminKey).expect(200);
    expect(list.body.items).toHaveLength(2);
    await http.get(`/wallets/${created.body.id}`).set('x-api-key', adminKey).expect(200);
  });

  it('stores balances as bigint in the database', async () => {
    const rows = await testDb.db.select().from(schema.walletBalances).limit(1);
    expect(typeof rows[0]!.availableMinor).toBe('bigint');
  });

  it('hides wallets from other tenants', async () => {
    const a = await seedDistributor('Wallet Dist 3a');
    const b = await seedDistributor('Wallet Dist 3b');
    const master = await createMaster(a.adminKey);
    await passKyb(master.id, a.adminKey);
    const w = await post(`/merchants/${master.id}/wallets`, a.adminKey, { nickname: 'w' }).expect(201);
    await http.get(`/wallets/${w.body.id}`).set('x-api-key', b.adminKey).expect(404);
  });

  it('resumes the same wallet after an Interlace timeout when the client retries with its key', async () => {
    const { adminKey } = await seedDistributor('Wallet Dist 4');
    const master = await createMaster(adminKey);
    await passKyb(master.id, adminKey);

    const key = idem();
    failNextWallet = true;
    const failed = await post(`/merchants/${master.id}/wallets`, adminKey, { nickname: 'retry' }, key).expect(504);
    expect(failed.body.error.code).toBe('INTERLACE_UNAVAILABLE');

    const ok = await post(`/merchants/${master.id}/wallets`, adminKey, { nickname: 'retry' }, key).expect(201);
    expect(ok.body.status).toBe('ACTIVE');
    const rows = await testDb.db.select().from(schema.wallets).where(eq(schema.wallets.merchantId, master.id));
    expect(rows).toHaveLength(1); // no orphaned FAILED row
  });
});

describe('system', () => {
  it('serves health and an OpenAPI document without auth', async () => {
    await http.get('/health').expect(200, { status: 'ok' });
    const doc = await http.get('/openapi.json').expect(200);
    expect(doc.body.openapi).toBe('3.1.0');
    expect(Object.keys(doc.body.paths)).toContain('/merchants/{id}/wallets');
  });
});
