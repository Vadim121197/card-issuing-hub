import { createHmac } from 'node:crypto';
import type { z } from 'zod';
import { InterlaceApiError, InterlaceNetworkError, InterlaceProtocolError } from './errors';
import { CURRENCY_DECIMALS, parseDecimalToMinor, type CurrencyCode } from './money';
import type { TokenManager } from './tokens';
import {
  SUCCESS_CODE,
  accessTokenSchema,
  authCodeSchema,
  refreshedTokenSchema,
  type RefreshedToken,
  envelopeSchema,
  kybResultSchema,
  walletWireSchema,
  type AccessToken,
  type Chain,
  type CreateWalletRequest,
  type KybResult,
  type SubmitKybRequest,
  type WalletWire,
} from './schemas';

/** Error code Interlace uses for an access token that is no longer valid. */
export const TOKEN_EXPIRED_CODE = '401003';

interface ClientBase {
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Authentication is either a static token / provider (dev, mock) or a TokenManager, which
 * refreshes tokens and lets the client retry once when Interlace answers 401003.
 */
export type InterlaceClientOptions = ClientBase &
  (
    | { accessToken: string | (() => string | Promise<string>); tokens?: undefined }
    | { tokens: TokenManager; accessToken?: undefined }
  );

export interface RequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** Domain wallet: balances are bigint minor units, never floats or decimal strings. */
export interface Wallet {
  id: string;
  accountId: string;
  nickname: string;
  master: boolean;
  referenceId: string;
  balances: {
    currency: CurrencyCode;
    availableMinor: bigint;
    frozenMinor: bigint;
    pendingMinor: bigint;
  }[];
  addresses: { currency: string; chain: Chain; address: string; selected: boolean; status: string }[];
}

export function mapWallet(wire: WalletWire): Wallet {
  return {
    id: wire.id,
    accountId: wire.accountId,
    nickname: wire.nickname,
    master: wire.master,
    referenceId: wire.referenceId,
    balances: wire.balances.map((b) => {
      const d = CURRENCY_DECIMALS[b.currency];
      return {
        currency: b.currency,
        availableMinor: parseDecimalToMinor(b.available, d),
        frozenMinor: parseDecimalToMinor(b.frozen, d),
        pendingMinor: parseDecimalToMinor(b.pending, d),
      };
    }),
    addresses: wire.addresses,
  };
}

export class InterlaceClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: InterlaceClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** POST /open-api/v3/accounts/{accountId}/kyb */
  submitAccountKyb(
    accountId: string,
    body: SubmitKybRequest,
    opts: RequestOptions = {},
  ): Promise<KybResult> {
    return this.request('POST', `/open-api/v3/accounts/${encodeURIComponent(accountId)}/kyb`, {
      body,
      schema: kybResultSchema,
      ...opts,
    });
  }

  /**
   * Current KYB verification result for an account.
   * ASSUMPTION: path is not confirmed in the public spec we read ("Get KYB verification
   * result"); it mirrors the submit path. Adjust here only when verified against the sandbox.
   */
  getAccountKyb(accountId: string, opts: RequestOptions = {}): Promise<KybResult> {
    return this.request('GET', `/open-api/v3/accounts/${encodeURIComponent(accountId)}/kyb`, {
      schema: kybResultSchema,
      ...opts,
    });
  }

  /** POST /open-api/v3/cryptoconnect/wallets */
  async createWallet(body: CreateWalletRequest, opts: RequestOptions = {}): Promise<Wallet> {
    const wire = await this.request('POST', '/open-api/v3/cryptoconnect/wallets', {
      body,
      schema: walletWireSchema,
      ...opts,
    });
    return mapWallet(wire);
  }

  private async request<S extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    o: { body?: unknown; schema: S; idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<z.infer<S>> {
    const { tokens } = this.options;
    for (let attempt = 0; ; attempt++) {
      const token = await this.currentToken();
      try {
        return await this.send(method, path, token, o);
      } catch (err) {
        // 401003 means the token was rejected before the request was processed, so retrying
        // (once, with a freshly obtained token) cannot duplicate any effect.
        if (tokens && attempt === 0 && err instanceof InterlaceApiError && err.code === TOKEN_EXPIRED_CODE) {
          await tokens.onRejected(token);
          continue;
        }
        throw err;
      }
    }
  }

  private async currentToken(): Promise<string> {
    const { tokens, accessToken } = this.options;
    if (tokens) return tokens.getAccessToken();
    return typeof accessToken === 'function' ? accessToken() : accessToken;
  }

  private async send<S extends z.ZodType>(
    method: 'GET' | 'POST',
    path: string,
    token: string,
    o: { body?: unknown; schema: S; idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<z.infer<S>> {
    const headers: Record<string, string> = { 'x-access-token': token, accept: 'application/json' };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    if (o.idempotencyKey) headers['idempotency-key'] = o.idempotencyKey;

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;

    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
        signal,
      });
      text = await res.text();
    } catch (cause) {
      throw new InterlaceNetworkError(`${method} ${path} failed: ${String(cause)}`, { cause });
    }
    return parseEnvelope(res.status, text, o.schema);
  }
}

export function parseEnvelope<S extends z.ZodType>(
  httpStatus: number,
  text: string,
  schema: S,
): z.infer<S> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (cause) {
    if (httpStatus >= 400) throw new InterlaceApiError(httpStatus, String(httpStatus), text.slice(0, 200));
    throw new InterlaceProtocolError('Response is not valid JSON', { cause });
  }
  const envelope = envelopeSchema.safeParse(json);
  if (!envelope.success) {
    if (httpStatus >= 400) throw new InterlaceApiError(httpStatus, String(httpStatus), 'Unrecognised error body');
    throw new InterlaceProtocolError('Response is not an Interlace envelope', { cause: envelope.error });
  }
  const { code, message, data } = envelope.data;
  if (httpStatus >= 400 || code !== SUCCESS_CODE) {
    throw new InterlaceApiError(httpStatus, code, message);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new InterlaceProtocolError('Response data does not match the expected schema', {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

// ---- OAuth-style access token ---------------------------------------------------

/** Base64(HMAC-SHA256(secret, `clientId=${clientId}&code=${code}`)) as required by Interlace. */
export function signAccessTokenRequest(p: { clientId: string; code: string; clientSecret: string }): string {
  return createHmac('sha256', p.clientSecret).update(`clientId=${p.clientId}&code=${p.code}`).digest('base64');
}

export async function requestAccessToken(p: {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  code: string;
  fetch?: typeof fetch;
  now?: () => number;
}): Promise<AccessToken> {
  const timestamp = Math.floor((p.now?.() ?? Date.now()) / 1000);
  const path = '/open-api/v3/oauth/access-token';
  let res: Response;
  let text: string;
  try {
    res = await (p.fetch ?? fetch)(`${p.baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-timestamp': String(timestamp),
        'x-signature': signAccessTokenRequest(p),
      },
      body: JSON.stringify({ clientId: p.clientId, code: p.code }),
      signal: AbortSignal.timeout(10_000),
    });
    text = await res.text();
  } catch (cause) {
    throw new InterlaceNetworkError(`POST ${path} failed: ${String(cause)}`, { cause });
  }
  return parseEnvelope(res.status, text, accessTokenSchema);
}

// ---- public OAuth calls (no access token) ---------------------------------------------------

interface PublicCall {
  baseUrl: string;
  fetch?: typeof fetch;
}

async function publicCall<S extends z.ZodType>(
  p: PublicCall,
  method: 'GET' | 'POST',
  path: string,
  schema: S,
  body?: unknown,
): Promise<z.infer<S>> {
  let res: Response;
  let text: string;
  try {
    res = await (p.fetch ?? fetch)(`${p.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    text = await res.text();
  } catch (cause) {
    throw new InterlaceNetworkError(`${method} ${path} failed: ${String(cause)}`, { cause });
  }
  return parseEnvelope(res.status, text, schema);
}

/** GET /open-api/v3/oauth/authorize?clientId=...  ->  one-time authorisation code. */
export async function requestAuthCode(p: PublicCall & { clientId: string }): Promise<string> {
  const r = await publicCall(
    p,
    'GET',
    `/open-api/v3/oauth/authorize?clientId=${encodeURIComponent(p.clientId)}`,
    authCodeSchema,
  );
  return r.code;
}

/** POST /open-api/v3/oauth/refresh-token. Note: invalidates every previously issued access token. */
export async function requestRefreshedToken(
  p: PublicCall & { clientId: string; refreshToken: string },
): Promise<RefreshedToken> {
  return publicCall(p, 'POST', '/open-api/v3/oauth/refresh-token', refreshedTokenSchema, {
    clientId: p.clientId,
    refreshToken: p.refreshToken,
  });
}
