import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TokenManager } from '@hub/interlace-sdk';
import { DbTokenStore, getWebhookEvent, recordWebhookEvent } from '../src';
import { startTestDatabase, type TestDatabase } from '../src/testing';

let t: TestDatabase;
beforeAll(async () => {
  t = await startTestDatabase();
}, 120_000);
afterAll(async () => {
  await t.stop();
});

describe('DbTokenStore', () => {
  it('round-trips and stores tokens encrypted', async () => {
    const clientId = `c-${randomUUID()}`;
    const store = new DbTokenStore(t.db, clientId);
    expect(await store.load()).toBeNull();
    const expiresAt = new Date(Date.now() + 3600_000);
    await store.save({ accessToken: 'plain-access', refreshToken: 'plain-refresh', expiresAt });
    await store.save({ accessToken: 'plain-access-2', refreshToken: 'plain-refresh-2', expiresAt });
    expect(await store.load()).toEqual({ accessToken: 'plain-access-2', refreshToken: 'plain-refresh-2', expiresAt });
    const raw = await t.pool.query('select access_token, refresh_token from interlace_tokens where client_id = $1', [clientId]);
    expect(raw.rows[0].access_token).toMatch(/^enc:v1:/);
    expect(raw.rows[0].refresh_token).not.toContain('plain');
  });

  it('withLock serializes holders and hands out a transaction-bound store', async () => {
    const store = new DbTokenStore(t.db, `c-${randomUUID()}`);
    const order: string[] = [];
    const run = (name: string) =>
      store.withLock(async (s) => {
        order.push(`${name}:in`);
        await s.save({ accessToken: name, refreshToken: name, expiresAt: new Date() });
        await new Promise((r) => setTimeout(r, 30));
        order.push(`${name}:out`);
      });
    await Promise.all([run('a'), run('b')]);
    expect(order[0]!.endsWith(':in')).toBe(true);
    expect(order[1]).toBe(order[0]!.replace(':in', ':out'));
  });

  it('two managers over one DB store refresh once', async () => {
    // minimal fake Interlace: counts refreshes
    const calls = { auth: 0, token: 0, refresh: 0 };
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      const env = (data: unknown) =>
        new Response(JSON.stringify({ code: '000000', message: 'ok', data }), { headers: { 'content-type': 'application/json' } });
      if (url.includes('/authorize')) { calls.auth++; return env({ code: 'c' }); }
      if (url.includes('/access-token')) { calls.token++; return env({ accessToken: 'a1', refreshToken: 'r1', expiresIn: 100 }); }
      calls.refresh++;
      return env({ accessToken: `a-refreshed`, expiresIn: 100 });
    };
    let clock = Date.now();
    const clientId = `c-${randomUUID()}`;
    const mk = () =>
      new TokenManager({ store: new DbTokenStore(t.db, clientId), baseUrl: 'http://x', clientId, clientSecret: 's', fetch: fakeFetch, now: () => clock, skewMs: 10_000 });
    const m1 = mk();
    const m2 = mk();
    await m1.getAccessToken();
    clock += 95_000;
    const [a, b] = await Promise.all([m1.getAccessToken(), m2.getAccessToken()]);
    expect(a).toBe('a-refreshed');
    expect(b).toBe('a-refreshed');
    expect(calls).toEqual({ auth: 1, token: 1, refresh: 1 });
  });
});

describe('webhook inbox', () => {
  it('stores once, dedups retries, encrypts the resource', async () => {
    const eventId = `evt-${randomUUID()}`;
    const e = { source: 'interlace', eventId, eventType: 'KYC.UPDATED', resource: '{"pii":"John Smith"}' };
    const first = await recordWebhookEvent(t.db, e);
    const second = await recordWebhookEvent(t.db, e);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    const row = await getWebhookEvent(t.db, 'interlace', eventId);
    expect(row).toMatchObject({ status: 'received', attempts: 0, resource: e.resource });
    const raw = await t.pool.query('select resource from webhook_events where event_id = $1', [eventId]);
    expect(raw.rows[0].resource).not.toContain('John');
  });

  it('falls back to a content hash when the event has no id', async () => {
    const resource = `{"n":"${randomUUID()}"}`;
    const a = await recordWebhookEvent(t.db, { source: 'interlace', eventType: 'X', resource });
    const b = await recordWebhookEvent(t.db, { source: 'interlace', eventType: 'X', resource });
    expect([a.duplicate, b.duplicate]).toEqual([false, true]);
    expect(await t.db.execute(sql`select 1`)).toBeTruthy();
  });
});
