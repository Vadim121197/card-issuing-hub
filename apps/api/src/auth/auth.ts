import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { schema, type Database } from '@hub/core';
import { AppError } from '../common/errors';
import { CONFIG, DB, RATE_LIMITER } from '../tokens';
import { clientIp, tooManyRequests, type RateLimiter } from '../security/rate-limit';
import type { AppConfig } from '../config';
import { ROLES, hasPermission, type Permission, type Principal } from './rbac';

export type AuthedRequest = Request & { principal?: Principal };

// ---- decorators ----------------------------------------------------------------------

const PUBLIC_KEY = 'auth:public';
const PERMISSIONS_KEY = 'auth:permissions';

/** Opt a route out of authentication. Everything else is fail-closed. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(PUBLIC_KEY, true);
/** Every non-public route must declare what it needs; a route with none is rejected. */
export const RequirePermissions = (...p: Permission[]): MethodDecorator & ClassDecorator =>
  SetMetadata(PERMISSIONS_KEY, p);

export const CurrentPrincipal = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.principal) throw new AppError(401, 'UNAUTHORIZED', 'Not authenticated');
  return req.principal;
});

// ---- API keys ------------------------------------------------------------------------

const KEY_RE = /^chk_([0-9a-f]{12})_(.{20,})$/;
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export interface GeneratedKey {
  prefix: string;
  secretHash: string;
  /** Shown to the caller exactly once; never stored. */
  plaintext: string;
}

export function generateApiKey(): GeneratedKey {
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(24).toString('base64url');
  return { prefix, secretHash: sha256(secret), plaintext: `chk_${prefix}_${secret}` };
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  private static readonly FAIL_WINDOW_MS = 15 * 60_000;

  /**
   * Authenticates and throttles. Failed attempts are counted per client IP and, for API keys,
   * per key prefix (which also stops a distributed guess against one key). Once a bucket is
   * full the request is refused with 429 without touching the database. A successful request
   * is additionally held to a per-principal budget.
   */
  async authenticate(req: AuthedRequest): Promise<Principal> {
    const apiKey = req.header('x-api-key');
    const bearer = /^Bearer (.+)$/i.exec(req.header('authorization') ?? '')?.[1];
    if (!apiKey && !bearer) throw new AppError(401, 'UNAUTHORIZED', 'Missing credentials');

    const enabled = this.config.RATE_LIMIT_ENABLED;
    const ipKey = `authfail:ip:${clientIp(req)}`;
    const prefix = apiKey ? KEY_RE.exec(apiKey)?.[1] : undefined;
    const prefixKey = prefix ? `authfail:key:${prefix}` : undefined;

    if (enabled) {
      for (const k of [ipKey, prefixKey]) {
        if (!k) continue;
        const { count, resetInMs } = await this.limiter.peek(k);
        if (count >= this.config.AUTH_FAIL_PER_15MIN) throw tooManyRequests(resetInMs);
      }
    }

    let principal: Principal;
    try {
      principal = apiKey ? await this.verifyApiKey(apiKey) : await this.verifyJwt(bearer!);
    } catch (err) {
      if (enabled && err instanceof AppError && err.status === 401) {
        for (const k of [ipKey, prefixKey]) if (k) await this.limiter.hit(k, AuthService.FAIL_WINDOW_MS);
      }
      throw err;
    }

    if (enabled) {
      const { count, resetInMs } = await this.limiter.hit(`principal:${principal.keyId}`, 60_000);
      if (count > this.config.RATE_LIMIT_KEY_PER_MIN) throw tooManyRequests(resetInMs);
    }
    return principal;
  }

  async verifyApiKey(raw: string): Promise<Principal> {
    const m = KEY_RE.exec(raw);
    if (!m) throw new AppError(401, 'UNAUTHORIZED', 'Invalid API key');
    const [, prefix, secret] = m as unknown as [string, string, string];
    const [key] = await this.db
      .select()
      .from(schema.apiKeys)
      .where(and(eq(schema.apiKeys.prefix, prefix), isNull(schema.apiKeys.revokedAt)));
    const expected = Buffer.from(key?.secretHash ?? '0'.repeat(64));
    const actual = Buffer.from(sha256(secret));
    if (!key || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid API key');
    }
    void this.db
      .update(schema.apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(schema.apiKeys.id, key.id))
      .catch(() => undefined);
    return { keyId: key.id, distributorId: key.distributorId, merchantId: key.merchantId, role: key.role };
  }

  private get secret(): Uint8Array {
    return new TextEncoder().encode(this.config.JWT_SECRET);
  }

  async issueJwt(p: Principal): Promise<{ accessToken: string; expiresIn: number }> {
    const expiresIn = this.config.JWT_TTL_SECONDS;
    const accessToken = await new SignJWT({ did: p.distributorId, mid: p.merchantId, role: p.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(p.keyId)
      .setIssuedAt()
      .setExpirationTime(`${expiresIn}s`)
      .sign(this.secret);
    return { accessToken, expiresIn };
  }

  /**
   * JWTs are stateless: revoking an API key stops new tokens immediately, but tokens already
   * issued live until they expire (JWT_TTL_SECONDS, 15 min by default).
   */
  async verifyJwt(token: string): Promise<Principal> {
    try {
      const { payload } = await jwtVerify(token, this.secret, { algorithms: ['HS256'] });
      const claims = z
        .object({ sub: z.string(), did: z.uuid(), mid: z.uuid().nullable(), role: z.enum(ROLES) })
        .parse(payload);
      return { keyId: claims.sub, distributorId: claims.did, merchantId: claims.mid, role: claims.role };
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
    }
  }
}

/** Authenticates (x-api-key or Bearer JWT) and authorises (RBAC) every request. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_KEY, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const principal = await this.auth.authenticate(req);
    req.principal = principal;

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, targets);
    if (!required) throw new AppError(403, 'FORBIDDEN', 'Route declares no permissions'); // fail closed
    const missing = required.filter((perm) => !hasPermission(principal, perm));
    if (missing.length > 0) throw new AppError(403, 'FORBIDDEN', `Missing permission: ${missing.join(', ')}`);
    return true;
  }
}
