import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InterlaceApiError,
  InterlaceClient,
  InterlaceNetworkError,
  requestAccessToken,
  type SubmitKybRequest,
} from '@hub/interlace-sdk';
import { buildMockServer } from '../src/server';

const TOKEN = 'test-token';
let app: FastifyInstance;
let baseUrl: string;
let clock = 1_000_000;

const kyb = (companyName: string, registrationNumber = randomUUID()): SubmitKybRequest => ({
  sourceType: 'lite_kyb',
  companyInformation: {
    companyName,
    industry: '522320',
    registrationCountry: 'GB',
    registrationNumber,
    website: 'https://example.com',
  },
});

beforeAll(async () => {
  app = buildMockServer({ accessToken: TOKEN, kybDecisionDelayMs: 1000, now: () => clock });
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(() => app.close());

const client = () => new InterlaceClient({ baseUrl, accessToken: TOKEN });

describe('SDK <-> mock contract', () => {
  it('rejects a bad access token', async () => {
    const bad = new InterlaceClient({ baseUrl, accessToken: 'nope' });
    await expect(bad.getAccountKyb(randomUUID())).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('KYB goes PENDING -> PASSED after the delay', async () => {
    const accountId = randomUUID();
    const submitted = await client().submitAccountKyb(accountId, kyb('Acme Ltd'));
    expect(submitted.status).toBe('PENDING');
    expect((await client().getAccountKyb(accountId)).status).toBe('PENDING');
    clock += 1000;
    expect(await client().getAccountKyb(accountId)).toMatchObject({ profileId: submitted.profileId, status: 'PASSED' });
  });

  it('KYB maps company names to negative outcomes and rejects duplicate registration numbers', async () => {
    const accountId = randomUUID();
    const reg = randomUUID();
    await client().submitAccountKyb(accountId, kyb('Reject Corp', reg));
    clock += 1000;
    expect(await client().getAccountKyb(accountId)).toMatchObject({ status: 'CANCELED' });
    await expect(client().submitAccountKyb(randomUUID(), kyb('Other', reg))).rejects.toMatchObject({
      httpStatus: 409,
    });
  });

  it('refuses wallets until KYB passed, then creates idempotently with bigint balances', async () => {
    const accountId = randomUUID();
    const referenceId = randomUUID();
    await expect(
      client().createWallet({ accountId, referenceId, nickname: 'main' }),
    ).rejects.toBeInstanceOf(InterlaceApiError);

    await client().submitAccountKyb(accountId, kyb('Good Co'));
    clock += 1000;

    const first = await client().createWallet({ accountId, referenceId, nickname: 'main' }, { idempotencyKey: 'k1' });
    const replay = await client().createWallet({ accountId, referenceId, nickname: 'main' }, { idempotencyKey: 'k1' });
    expect(replay.id).toBe(first.id);
    expect(first.balances[0]).toMatchObject({ availableMinor: 0n, frozenMinor: 0n });

    await expect(
      client().createWallet({ accountId, referenceId: randomUUID(), nickname: 'x' }, { idempotencyKey: 'k1' }),
    ).rejects.toMatchObject({ httpStatus: 409 });
    await expect(client().createWallet({ accountId, referenceId, nickname: 'again' })).rejects.toMatchObject({
      httpStatus: 409,
    });
  });

  it('issues access tokens for a correctly signed request only', async () => {
    const token = await requestAccessToken({
      baseUrl,
      clientId: 'c',
      clientSecret: 'mock-secret',
      code: 'abc',
      now: () => clock,
    });
    expect(token.accessToken).toBe(TOKEN);
    await expect(
      requestAccessToken({ baseUrl, clientId: 'c', clientSecret: 'wrong', code: 'abc', now: () => clock }),
    ).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('reports network failures as retryable InterlaceNetworkError', async () => {
    const dead = new InterlaceClient({ baseUrl: 'http://127.0.0.1:1', accessToken: TOKEN, timeoutMs: 500 });
    const err = await dead.getAccountKyb(randomUUID()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InterlaceNetworkError);
  });
});
