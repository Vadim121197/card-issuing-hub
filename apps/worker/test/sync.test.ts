import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, transitionKybCase } from '@hub/core';
import { startTestDatabase, type TestDatabase } from '@hub/core/testing';
import { InterlaceClient } from '@hub/interlace-sdk';
import { buildMockServer } from '@hub/interlace-mock';
import { syncKybCase } from '../src/sync';

let testDb: TestDatabase;
let mock: FastifyInstance;
let interlace: InterlaceClient;
let distributorId: string;
const logger = { info: () => undefined, warn: () => undefined };

beforeAll(async () => {
  testDb = await startTestDatabase();
  mock = buildMockServer({ accessToken: 't', kybDecisionDelayMs: 0 });
  interlace = new InterlaceClient({ baseUrl: await mock.listen({ port: 0, host: '127.0.0.1' }), accessToken: 't' });
  const [d] = await testDb.db.insert(schema.distributors).values({ name: 'Dist' }).returning();
  distributorId = d!.id;
}, 120_000);

afterAll(async () => {
  await mock?.close();
  await testDb?.stop();
});

async function submittedCase(companyName: string): Promise<string> {
  const [m] = await testDb.db
    .insert(schema.merchants)
    .values({ distributorId, kind: 'master', name: companyName })
    .returning();
  const [c] = await testDb.db
    .insert(schema.kybCases)
    .values({
      merchantId: m!.id,
      company: {
        companyName,
        industry: '522320',
        registrationCountry: 'GB',
        registrationNumber: randomUUID(),
        website: 'https://example.com',
      },
      ubo: {
        uboFirstName: 'A',
        uboLastName: 'B',
        uboGender: 'F',
        uboCountryCode: 'GB',
        uboIdType: 'PASSPORT',
        uboIdNumber: '123',
        uboDob: '1990-01-01',
      },
    })
    .returning();
  await transitionKybCase(testDb.db, c!.id, { event: 'submit', actor: 'test' });
  return c!.id;
}

/** One pass submits (Interlace answers PENDING), the next pass reads the decision. */
async function syncTwice(id: string) {
  const first = await syncKybCase({ db: testDb.db, interlace, logger }, id);
  expect(first).toBe('pending');
  return syncKybCase({ db: testDb.db, interlace, logger }, id);
}

const load = async (id: string) =>
  (await testDb.db.select().from(schema.kybCases).where(eq(schema.kybCases.id, id)))[0]!;

describe('syncKybCase', () => {
  it('submits to Interlace and moves SUBMITTED -> PASSED, with an audit trail', async () => {
    const id = await submittedCase('Good Co');
    expect(await syncTwice(id)).toBe('approved');
    const row = await load(id);
    expect(row.status).toBe('PASSED');
    expect(row.interlaceProfileId).toBeTruthy();
    const events = await testDb.db.select().from(schema.kybEvents).where(eq(schema.kybEvents.caseId, id));
    expect(events.map((e) => e.event).sort()).toEqual(['approve', 'submit']);
  });

  it('moves to REJECTED with the Interlace reason', async () => {
    const id = await submittedCase('Reject Corp');
    expect(await syncTwice(id)).toBe('rejected');
    expect(await load(id)).toMatchObject({ status: 'REJECTED', decisionReason: 'Company failed screening' });
  });

  it('is a no-op for cases that are not SUBMITTED, and idempotent when repeated', async () => {
    const id = await submittedCase('Another Good Co');
    await syncTwice(id);
    expect(await syncKybCase({ db: testDb.db, interlace, logger }, id)).toBe('skipped');
    expect(await syncKybCase({ db: testDb.db, interlace, logger }, randomUUID())).toBe('skipped');
  });

  it('stays SUBMITTED while Interlace is PENDING, then resolves on a later pass', async () => {
    const slow = buildMockServer({ accessToken: 't', kybDecisionDelayMs: 300 });
    const slowClient = new InterlaceClient({ baseUrl: await slow.listen({ port: 0, host: '127.0.0.1' }), accessToken: 't' });
    try {
      const id = await submittedCase('Slow Co');
      const deps = { db: testDb.db, interlace: slowClient, logger };
      expect(await syncKybCase(deps, id)).toBe('pending');
      const mid = await load(id);
      expect(mid).toMatchObject({ status: 'SUBMITTED' });
      expect(mid.interlaceProfileId).toBeTruthy();
      await new Promise((r) => setTimeout(r, 350));
      expect(await syncKybCase(deps, id)).toBe('approved');
    } finally {
      await slow.close();
    }
  });

  it('rethrows retryable failures so BullMQ can retry, leaving the case SUBMITTED', async () => {
    const id = await submittedCase('Retry Co');
    const down = new InterlaceClient({ baseUrl: 'http://127.0.0.1:1', accessToken: 't', timeoutMs: 300 });
    await expect(syncKybCase({ db: testDb.db, interlace: down, logger }, id)).rejects.toMatchObject({
      retryable: true,
    });
    expect((await load(id)).status).toBe('SUBMITTED');
  });
});
