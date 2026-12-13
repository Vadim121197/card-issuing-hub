import { eq, sql } from 'drizzle-orm';
import { InterlaceClient, TokenManager, type StoredToken, type TokenStore } from '@hub/interlace-sdk';
import type { Database, Executor } from '../db/client';
import { interlaceTokens } from '../db/schema';

/**
 * Postgres-backed token store. `withLock` opens a transaction holding a transaction-scoped
 * advisory lock, so only one process at a time can refresh; the store handed to `fn` is bound
 * to that transaction (important with small pools: nothing inside may need a second connection).
 */
export class DbTokenStore implements TokenStore {
  constructor(
    private readonly db: Database,
    private readonly clientId: string,
    private readonly exec: Executor = db,
  ) {}

  async load(): Promise<StoredToken | null> {
    const [row] = await this.exec.select().from(interlaceTokens).where(eq(interlaceTokens.clientId, this.clientId));
    return row ? { accessToken: row.accessToken, refreshToken: row.refreshToken, expiresAt: row.expiresAt } : null;
  }

  async save(token: StoredToken): Promise<void> {
    await this.exec
      .insert(interlaceTokens)
      .values({ clientId: this.clientId, ...token })
      .onConflictDoUpdate({
        target: interlaceTokens.clientId,
        set: { accessToken: token.accessToken, refreshToken: token.refreshToken, expiresAt: token.expiresAt, updatedAt: new Date() },
      });
  }

  async withLock<T>(fn: (store: TokenStore) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`interlace-token:${this.clientId}`}))`);
      return fn(new DbTokenStore(this.db, this.clientId, tx));
    });
  }
}

export interface InterlaceClientConfig {
  baseUrl: string;
  db: Database;
  /** Static token (sandbox shortcut / mock). */
  accessToken?: string;
  /** Real credentials: enables shared, auto-refreshing tokens. */
  oauth?: { clientId: string; clientSecret: string };
}

/** The single way apps build an Interlace client, so token handling is identical everywhere. */
export function createInterlaceClient(cfg: InterlaceClientConfig): InterlaceClient {
  if (cfg.oauth) {
    const tokens = new TokenManager({
      store: new DbTokenStore(cfg.db, cfg.oauth.clientId),
      baseUrl: cfg.baseUrl,
      clientId: cfg.oauth.clientId,
      clientSecret: cfg.oauth.clientSecret,
    });
    return new InterlaceClient({ baseUrl: cfg.baseUrl, tokens });
  }
  if (!cfg.accessToken) throw new Error('Interlace client needs either oauth credentials or an access token');
  return new InterlaceClient({ baseUrl: cfg.baseUrl, accessToken: cfg.accessToken });
}
