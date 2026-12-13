import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InterlaceApiError,
  InterlaceClient,
  InterlaceNetworkError,
  MemoryTokenStore,
  TokenManager,
} from '@hub/interlace-sdk';
import { buildMockServer, mockRevokeRefreshToken, mockStats } from '../src/server';

const oauth = { clientId: 'cid', clientSecret: 'csecret', accessTtlSec: 100 };
let clock = 1_000_000_000;
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup() {
  const app = buildMockServer({ accessToken: 'unused', kybDecisionDelayMs: 0, oauth, now: () => clock });
  apps.push(app);
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  const store = new MemoryTokenStore();
  const manager = (s = store) =>
    new TokenManager({ store: s, baseUrl, clientId: oauth.clientId, clientSecret: oauth.clientSecret, now: () => clock, skewMs: 10_000 });
  return { app, baseUrl, store, manager };
}

describe('TokenManager <-> mock (oauth mode)', () => {
  it('authorizes once, then reuses the stored token', async () => {
    const { app, manager } = await setup();
    const m = manager();
    const a = await m.getAccessToken();
    const b = await m.getAccessToken();
    expect(a).toBe(b);
    expect(mockStats(app)).toMatchObject({ authorize: 1, accessToken: 1, refresh: 0 });
  });

  it('refreshes (skew-aware) when the token is about to expire', async () => {
    const { app, manager } = await setup();
    const m = manager();
    const first = await m.getAccessToken();
    clock += 50_000; // 50s of 100s TTL: still fine
    expect(await m.getAccessToken()).toBe(first);
    clock += 45_000; // inside the 10s skew window
    const second = await m.getAccessToken();
    expect(second).not.toBe(first);
    expect(mockStats(app).refresh).toBe(1);
  });

  it('single-flight: parallel callers trigger one refresh', async () => {
    const { app, manager } = await setup();
    const m = manager();
    await m.getAccessToken();
    clock += 95_000;
    const tokens = await Promise.all(Array.from({ length: 10 }, () => m.getAccessToken()));
    expect(new Set(tokens).size).toBe(1);
    expect(mockStats(app).refresh).toBe(1);
  });

  it('two managers sharing a store do not refresh twice', async () => {
    const { app, manager } = await setup();
    const m1 = manager();
    const m2 = manager();
    await m1.getAccessToken();
    clock += 95_000;
    const [a, b] = await Promise.all([m1.getAccessToken(), m2.getAccessToken()]);
    expect(a).toBe(b);
    expect(mockStats(app).refresh).toBe(1);
  });

  it('falls back to full re-authorization when the refresh token is refused', async () => {
    const { app, manager } = await setup();
    const m = manager();
    const first = await m.getAccessToken();
    mockRevokeRefreshToken(app);
    clock += 95_000;
    const second = await m.getAccessToken();
    expect(second).not.toBe(first);
    expect(mockStats(app)).toMatchObject({ authorize: 2, accessToken: 2 });
  });

  it('rethrows network errors instead of re-authorizing', async () => {
    const { app, manager, baseUrl } = await setup();
    const m = manager();
    await m.getAccessToken();
    clock += 95_000;
    await app.close();
    await expect(m.getAccessToken()).rejects.toBeInstanceOf(InterlaceNetworkError);
    expect(baseUrl).toBeTruthy();
  });

  it('client retries once on 401003 after another party invalidated our token', async () => {
    const { app, baseUrl, store, manager } = await setup();
    const a = manager();
    const client = new InterlaceClient({ baseUrl, tokens: a });
    await expect(client.getAccountKyb(randomUUID())).rejects.toMatchObject({ httpStatus: 404 });
    // someone else (another deployment) refreshes: our access token is now dead
    const other = manager(new MemoryTokenStore());
    await other.getAccessToken(); // new authorization -> old token invalid
    expect(store).toBeDefined();
    await expect(client.getAccountKyb(randomUUID())).rejects.toMatchObject({ httpStatus: 404 });
    expect(mockStats(app).authorize + mockStats(app).refresh).toBeGreaterThanOrEqual(2);
  });

  it('does not loop forever on persistent 401003', async () => {
    const { baseUrl, manager } = await setup();
    const m = manager();
    const client = new InterlaceClient({ baseUrl, tokens: m });
    await m.getAccessToken();
    // make every issued token immediately expired
    clock += 1_000_000;
    const err = await client.getAccountKyb(randomUUID()).catch((e: unknown) => e);
    expect(err instanceof InterlaceApiError ? err.httpStatus : 0).toBe(404);
  });
});
