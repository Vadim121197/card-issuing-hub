import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  createWalletRequestSchema,
  submitKybRequestSchema,
  type InterlaceKybStatus,
  type SubmitKybRequest,
  type WalletWire,
} from '@hub/interlace-sdk';

export interface MockOptions {
  /** Value expected in `x-access-token` (static mode). Ignored when `oauth` is set. */
  accessToken: string;
  /**
   * Realistic token lifecycle: tokens come from authorize -> access-token, expire after
   * `accessTtlSec`, and EVERY refresh invalidates the previously issued access token
   * (as Interlace does). A rejected token is answered with code 401003.
   */
  oauth?: { clientId: string; clientSecret: string; accessTtlSec?: number };
  /** How long a KYB case stays PENDING before a decision is returned. */
  kybDecisionDelayMs: number;
  clientId?: string;
  clientSecret?: string;
  logger?: boolean | object;
  now?: () => number;
}

interface KybCase {
  profileId: string;
  accountId: string;
  request: SubmitKybRequest;
  submittedAt: number;
}

export interface MockStats {
  authorize: number;
  accessToken: number;
  refresh: number;
}
const statsByApp = new WeakMap<FastifyInstance, MockStats>();
const stateByApp = new WeakMap<FastifyInstance, { refreshToken: string | null }>();
export const mockStats = (app: FastifyInstance): MockStats => statsByApp.get(app)!;
/** Test helper: makes the stored refresh token invalid, so refresh is refused. */
export const mockRevokeRefreshToken = (app: FastifyInstance): void => {
  stateByApp.get(app)!.refreshToken = `revoked-${randomUUID()}`;
};

const ok = (data: unknown) => ({ code: '000000', message: 'success', data });
const fail = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ code, message });

/**
 * Deterministic KYB outcome, driven by the company name so tests and demos can pick a path:
 *   contains "reject"  -> CANCELED
 *   contains "request" -> REQUEST (more info needed)
 *   anything else      -> PASSED
 */
function decide(c: KybCase): { status: InterlaceKybStatus; reason?: string } {
  const name = (c.request.companyInformation?.companyName ?? '').toLowerCase();
  if (name.includes('reject')) return { status: 'CANCELED', reason: 'Company failed screening' };
  if (name.includes('request')) return { status: 'REQUEST', reason: 'Additional documents required' };
  return { status: 'PASSED' };
}

function fakeAddress(chain: string): string {
  return chain === 'TRX' ? `T${randomBytes(16).toString('hex').slice(0, 33)}` : `0x${randomBytes(20).toString('hex')}`;
}

export function buildMockServer(opts: MockOptions): FastifyInstance {
  const now = opts.now ?? Date.now;
  const app = Fastify({ logger: opts.logger ?? false });

  const kybByAccount = new Map<string, KybCase>();
  const registrationOwner = new Map<string, string>(); // registrationNumber -> accountId
  const wallets = new Map<string, WalletWire>();
  const walletByReference = new Map<string, string>();
  const idempotency = new Map<string, { hash: string; wallet: WalletWire }>();

  app.get('/health', async () => ({ ok: true }));

  const stats: MockStats = { authorize: 0, accessToken: 0, refresh: 0 };
  statsByApp.set(app, stats);
  const mockState: { refreshToken: string | null } = { refreshToken: null };
  stateByApp.set(app, mockState);

  // oauth mode state
  const oauth = opts.oauth;
  const ttlMs = (oauth?.accessTtlSec ?? 3600) * 1000;
  let issued: { access: string; expiresAt: number } | null = null;
  const validCodes = new Set<string>();
  const issueAccess = (): { accessToken: string; expiresIn: number } => {
    const accessToken = `at-${randomUUID()}`;
    issued = { access: accessToken, expiresAt: now() + ttlMs };
    return { accessToken, expiresIn: Math.floor(ttlMs / 1000) };
  };

  app.get('/open-api/v3/oauth/authorize', async (req, reply) => {
    stats.authorize++;
    const q = z.object({ clientId: z.string() }).safeParse(req.query);
    if (!oauth || !q.success || q.data.clientId !== oauth.clientId) return fail(reply, 401, '401000', 'Invalid client');
    const code = randomUUID();
    validCodes.add(code);
    return ok({ code, timestamp: Math.floor(now() / 1000) });
  });

  app.post('/open-api/v3/oauth/refresh-token', async (req, reply) => {
    stats.refresh++;
    const b = z.object({ clientId: z.string(), refreshToken: z.string() }).safeParse(req.body);
    if (!oauth || !b.success || b.data.clientId !== oauth.clientId) return fail(reply, 401, '401000', 'Invalid client');
    if (b.data.refreshToken !== mockState.refreshToken) return fail(reply, 401, '401004', 'Invalid refresh token');
    return ok({ ...issueAccess(), timestamp: Math.floor(now() / 1000) });
  });

  // ---- auth ------------------------------------------------------------------
  app.post('/open-api/v3/oauth/access-token', async (req, reply) => {
    const parsed = z.object({ clientId: z.string(), code: z.string() }).safeParse(req.body);
    const ts = Number(req.headers['x-timestamp']);
    const sig = String(req.headers['x-signature'] ?? '');
    if (!parsed.success) return fail(reply, 400, '400001', 'Invalid parameter');
    const age = now() / 1000 - ts;
    if (!Number.isFinite(ts) || age > 300 || age < -5) return fail(reply, 401, '401000', 'Invalid timestamp');
    stats.accessToken++;
    const expected = createHmac('sha256', oauth?.clientSecret ?? opts.clientSecret ?? 'mock-secret')
      .update(`clientId=${parsed.data.clientId}&code=${parsed.data.code}`)
      .digest('base64');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return fail(reply, 401, '401000', 'Invalid signature');
    if (oauth) {
      if (!validCodes.delete(parsed.data.code) || parsed.data.clientId !== oauth.clientId) {
        return fail(reply, 401, '401000', 'Invalid authorization code');
      }
      mockState.refreshToken = `rt-${randomUUID()}`;
      return ok({ ...issueAccess(), refreshToken: mockState.refreshToken, timestamp: Math.floor(now() / 1000) });
    }
    return ok({ accessToken: opts.accessToken, refreshToken: randomUUID(), expiresIn: 86400, timestamp: Math.floor(now() / 1000) });
  });

  // ---- everything else needs x-access-token -------------------------------------
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.startsWith('/open-api/v3/oauth') || req.url === '/health') return;
    if (oauth) {
      const token = req.headers['x-access-token'];
      if (!issued || token !== issued.access || now() >= issued.expiresAt) {
        return fail(reply, 401, '401003', 'Access token is invalid or expired');
      }
      return;
    }
    if (req.headers['x-access-token'] !== opts.accessToken) {
      return fail(reply, 401, '401000', 'Invalid access token');
    }
  });

  // ---- KYB ---------------------------------------------------------------------
  app.post<{ Params: { accountId: string } }>('/open-api/v3/accounts/:accountId/kyb', async (req, reply) => {
    const { accountId } = req.params;
    const body = submitKybRequestSchema.safeParse(req.body);
    if (!body.success || !body.data.companyInformation) return fail(reply, 400, '400001', 'Invalid parameter');

    const regNo = body.data.companyInformation.registrationNumber;
    const owner = registrationOwner.get(regNo);
    if (owner && owner !== accountId) return fail(reply, 409, '409000', 'registrationNumber conflict');

    const existing = kybByAccount.get(accountId);
    if (existing) {
      const status = decide(existing).status;
      const final = now() - existing.submittedAt >= opts.kybDecisionDelayMs;
      // Resubmission is only allowed after a negative decision.
      if (!final || status === 'PASSED') return fail(reply, 409, '409000', 'KYB already submitted');
    }
    const kase: KybCase = { profileId: randomUUID(), accountId, request: body.data, submittedAt: now() };
    kybByAccount.set(accountId, kase);
    registrationOwner.set(regNo, accountId);
    return ok({ profileId: kase.profileId, status: 'PENDING' });
  });

  app.get<{ Params: { accountId: string } }>('/open-api/v3/accounts/:accountId/kyb', async (req, reply) => {
    const kase = kybByAccount.get(req.params.accountId);
    if (!kase) return fail(reply, 404, '404000', 'KYB not found');
    if (now() - kase.submittedAt < opts.kybDecisionDelayMs) {
      return ok({ profileId: kase.profileId, status: 'PENDING' });
    }
    return ok({ profileId: kase.profileId, ...decide(kase) });
  });

  // ---- CryptoConnect wallets -------------------------------------------------------
  app.post('/open-api/v3/cryptoconnect/wallets', async (req, reply) => {
    const body = createWalletRequestSchema.safeParse(req.body);
    if (!body.success) return fail(reply, 400, '400001', 'Invalid parameter');

    const kase = kybByAccount.get(body.data.accountId);
    const passed =
      kase && now() - kase.submittedAt >= opts.kybDecisionDelayMs && decide(kase).status === 'PASSED';
    if (!passed) return fail(reply, 403, '403000', 'Permission denied');

    const idemKey = req.headers['idempotency-key'];
    const hash = createHash('sha256').update(JSON.stringify(body.data)).digest('hex');
    if (typeof idemKey === 'string') {
      const prev = idempotency.get(idemKey);
      if (prev) {
        if (prev.hash !== hash) return fail(reply, 409, '409000', 'Idempotency-Key conflict');
        return ok(prev.wallet);
      }
    }
    if (walletByReference.has(body.data.referenceId)) return fail(reply, 409, '409000', 'referenceId conflict');

    const wallet: WalletWire = {
      id: randomUUID(),
      accountId: body.data.accountId,
      nickname: body.data.nickname,
      master: false,
      referenceId: body.data.referenceId,
      balances: (['USDT', 'USDC'] as const).map((currency) => ({
        currency,
        available: '0',
        frozen: '0',
        pending: '0',
      })),
      addresses: [
        { currency: 'USDT', chain: 'TRX', address: fakeAddress('TRX'), selected: true, status: 'ACTIVE' },
        { currency: 'USDC', chain: 'ETH', address: fakeAddress('ETH'), selected: true, status: 'ACTIVE' },
      ],
    };
    wallets.set(wallet.id, wallet);
    walletByReference.set(wallet.referenceId, wallet.id);
    if (typeof idemKey === 'string') idempotency.set(idemKey, { hash, wallet });
    return ok(wallet);
  });

  app.get<{ Params: { walletId: string } }>('/open-api/v3/cryptoconnect/wallets/:walletId', async (req, reply) => {
    const w = wallets.get(req.params.walletId);
    return w ? ok(w) : fail(reply, 404, '404000', 'Wallet not found');
  });

  return app;
}
