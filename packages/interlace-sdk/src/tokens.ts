import { InterlaceApiError } from './errors';
import { requestAccessToken, requestAuthCode, requestRefreshedToken } from './client';

export interface StoredToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

/**
 * Where the current token lives. Interlace invalidates an access token the moment ANY process
 * refreshes it, so every process of the hub must share one store (the database in production)
 * and refresh under a cross-process lock.
 */
export interface TokenStore {
  load(): Promise<StoredToken | null>;
  save(token: StoredToken): Promise<void>;
  /** Runs `fn` while holding an exclusive lock; `fn` receives a store bound to that lock. */
  withLock<T>(fn: (store: TokenStore) => Promise<T>): Promise<T>;
}

/** Single-process store for tests and the mock. */
export class MemoryTokenStore implements TokenStore {
  private token: StoredToken | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  async load(): Promise<StoredToken | null> {
    return this.token ? { ...this.token } : null;
  }
  async save(token: StoredToken): Promise<void> {
    this.token = { ...token };
  }
  withLock<T>(fn: (store: TokenStore) => Promise<T>): Promise<T> {
    const run = this.tail.then(() => fn(this));
    this.tail = run.catch(() => undefined);
    return run;
  }
}

export interface TokenManagerOptions {
  store: TokenStore;
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** A token this close to expiry is treated as expired. */
  skewMs?: number;
}

/**
 * Keeps a valid Interlace access token available.
 *  - hands out the stored token while it is fresh;
 *  - refreshes with the refresh token when it is not, falling back to a full re-authorisation
 *    (authorize -> access-token) when the refresh token itself is refused;
 *  - one refresh at a time per process (shared promise) and per cluster (store lock);
 *  - after taking the lock it re-reads the store: if another process already refreshed, that
 *    token is used and no second refresh is made.
 */
export class TokenManager {
  private inflight: Promise<string> | undefined;
  private readonly now: () => number;
  private readonly skewMs: number;

  constructor(private readonly o: TokenManagerOptions) {
    this.now = o.now ?? Date.now;
    this.skewMs = o.skewMs ?? 60_000;
  }

  async getAccessToken(): Promise<string> {
    const t = await this.o.store.load();
    if (t && this.isFresh(t)) return t.accessToken;
    return this.refreshShared(t?.accessToken);
  }

  /** Call when Interlace rejected `rejected` (error 401003): obtain a different, valid token. */
  async onRejected(rejected: string): Promise<void> {
    await this.refreshShared(rejected);
  }

  private isFresh(t: StoredToken): boolean {
    return t.expiresAt.getTime() - this.skewMs > this.now();
  }

  private refreshShared(stale: string | undefined): Promise<string> {
    this.inflight ??= this.refreshLocked(stale).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private refreshLocked(stale: string | undefined): Promise<string> {
    return this.o.store.withLock(async (store) => {
      const current = await store.load();
      // Someone else (another process, or an earlier call) already replaced the stale token.
      if (current && current.accessToken !== stale && this.isFresh(current)) return current.accessToken;

      const common = { baseUrl: this.o.baseUrl, clientId: this.o.clientId, fetch: this.o.fetch };

      if (current?.refreshToken) {
        try {
          const r = await requestRefreshedToken({ ...common, refreshToken: current.refreshToken });
          await store.save({
            accessToken: r.accessToken,
            refreshToken: current.refreshToken,
            expiresAt: new Date(this.now() + r.expiresIn * 1000),
          });
          return r.accessToken;
        } catch (err) {
          // Only a definite refusal justifies starting over; network errors and 5xx must not.
          if (!(err instanceof InterlaceApiError) || err.retryable) throw err;
        }
      }

      const code = await requestAuthCode(common);
      const t = await requestAccessToken({ ...common, clientSecret: this.o.clientSecret, code, now: this.now });
      await store.save({
        accessToken: t.accessToken,
        refreshToken: t.refreshToken,
        expiresAt: new Date(this.now() + t.expiresIn * 1000),
      });
      return t.accessToken;
    });
  }
}
