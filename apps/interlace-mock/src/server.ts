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
  /** Value expected in `x-access-token`. */
  accessToken: string;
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

  // ---- auth ------------------------------------------------------------------
  app.post('/open-api/v3/oauth/access-token', async (req, reply) => {
    const parsed = z.object({ clientId: z.string(), code: z.string() }).safeParse(req.body);
    const ts = Number(req.headers['x-timestamp']);
    const sig = String(req.headers['x-signature'] ?? '');
    if (!parsed.success) return fail(reply, 400, '400001', 'Invalid parameter');
    const age = now() / 1000 - ts;
    if (!Number.isFinite(ts) || age > 300 || age < -5) return fail(reply, 401, '401000', 'Invalid timestamp');
    const expected = createHmac('sha256', opts.clientSecret ?? 'mock-secret')
      .update(`clientId=${parsed.data.clientId}&code=${parsed.data.code}`)
      .digest('base64');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return fail(reply, 401, '401000', 'Invalid signature');
    return ok({ accessToken: opts.accessToken, refreshToken: randomUUID(), expiresIn: 86400, timestamp: Math.floor(now() / 1000) });
  });

  // ---- everything else needs x-access-token -------------------------------------
  app.addHook('preHandler', async (req, reply) => {
    if (req.url.startsWith('/open-api/v3/oauth') || req.url === '/health') return;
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
