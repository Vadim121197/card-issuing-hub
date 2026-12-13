import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { AppError } from '../common/errors';
import type { AppConfig } from '../config';
import { CONFIG, RATE_LIMITER } from '../tokens';
import type { AuthedRequest } from '../auth/auth';

export interface RateLimitState {
  /** Hits in the current window, including this one for `hit`. */
  count: number;
  resetInMs: number;
}

/**
 * Async on purpose: the in-memory implementation below is per instance, and a Redis-backed one
 * (shared across replicas) can replace it without touching any caller.
 */
export interface RateLimiter {
  hit(key: string, windowMs: number): Promise<RateLimitState>;
  peek(key: string): Promise<RateLimitState>;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/** Fixed-window counter held in process memory. Expired buckets are pruned lazily. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private static readonly MAX_BUCKETS = 100_000;

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowMs: number): Promise<RateLimitState> {
    const now = this.now();
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      this.prune(now);
      b = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, b);
    }
    b.count++;
    return { count: b.count, resetInMs: b.resetAt - now };
  }

  async peek(key: string): Promise<RateLimitState> {
    const now = this.now();
    const b = this.buckets.get(key);
    return !b || b.resetAt <= now ? { count: 0, resetInMs: 0 } : { count: b.count, resetInMs: b.resetAt - now };
  }

  private prune(now: number): void {
    if (this.buckets.size < MemoryRateLimiter.MAX_BUCKETS) return;
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
    // Still full of live buckets (an attack with many keys): drop the oldest rather than grow.
    if (this.buckets.size >= MemoryRateLimiter.MAX_BUCKETS) {
      const first = this.buckets.keys().next().value;
      if (first !== undefined) this.buckets.delete(first);
    }
  }
}

export const tooManyRequests = (resetInMs: number): AppError =>
  new AppError(429, 'RATE_LIMITED', 'Too many requests', undefined, {
    'Retry-After': String(Math.max(1, Math.ceil(resetInMs / 1000))),
  });

export const clientIp = (req: AuthedRequest): string => req.ip ?? 'unknown';

/** First line of defence: a per-IP request budget, applied before authentication. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (!this.config.RATE_LIMIT_ENABLED) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const { count, resetInMs } = await this.limiter.hit(`ip:${clientIp(req)}`, 60_000);
    if (count > this.config.RATE_LIMIT_IP_PER_MIN) throw tooManyRequests(resetInMs);
    return true;
  }
}
