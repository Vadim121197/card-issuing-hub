import { createHash } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, Post, Req } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { schema, type Database } from '@hub/core';
import { InterlaceApiError, InterlaceNetworkError, type Wallet as InterlaceWallet } from '@hub/interlace-sdk';
import { CurrentPrincipal, RequirePermissions, type AuthedRequest } from '../auth/auth';
import type { Principal } from '../auth/rbac';
import { AppError, ZodPipe, notFound } from '../common/errors';
import { createWalletBody, uuidSchema, walletDto } from '../contracts';
import { Idempotent, idempotencyKeyOf } from '../idempotency/idempotency';
import { KybService } from '../kyb/kyb';
import { MerchantsService } from '../tenancy/tenancy';
import { DB, INTERLACE, type InterlacePort } from '../tokens';

type WalletRow = typeof schema.wallets.$inferSelect;

/** Stable UUID (v4-shaped) derived from its inputs; same inputs always give the same id. */
export function deterministicUuid(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

@Injectable()
export class WalletsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(INTERLACE) private readonly interlace: InterlacePort,
    @Inject(MerchantsService) private readonly merchants: MerchantsService,
    @Inject(KybService) private readonly kyb: KybService,
  ) {}

  private async withBalances(w: WalletRow) {
    const balances = await this.db.select().from(schema.walletBalances).where(eq(schema.walletBalances.walletId, w.id));
    return walletDto(w, balances);
  }

  /**
   * Creates a CryptoConnect wallet through Interlace. Crash/retry safe:
   *  1. the local row is written FIRST with a referenceId derived from the client's
   *     Idempotency-Key, so a retry resumes the same row instead of creating a second wallet;
   *  2. the same referenceId (and Idempotency-Key header) go to Interlace, which dedupes;
   *  3. the row becomes ACTIVE together with its balances in one transaction.
   */
  async create(p: Principal, merchantId: string, nickname: string, clientKey: string) {
    const merchant = await this.merchants.getAccessible(p, merchantId);
    const kybCase = await this.kyb.find(merchant.id);
    if (kybCase?.status !== 'PASSED') {
      throw new AppError(409, 'KYB_NOT_PASSED', 'Merchant KYB must be PASSED before creating wallets');
    }

    const referenceId = deterministicUuid(p.distributorId, merchant.id, clientKey);
    await this.db
      .insert(schema.wallets)
      .values({ merchantId: merchant.id, referenceId, nickname })
      .onConflictDoNothing();
    const [row] = await this.db.select().from(schema.wallets).where(eq(schema.wallets.referenceId, referenceId));
    if (!row) throw new AppError(500, 'INTERNAL', 'Wallet row vanished');
    if (row.status === 'ACTIVE') return this.withBalances(row);

    let remote: InterlaceWallet;
    try {
      remote = await this.interlace.createWallet(
        { referenceId, accountId: merchant.interlaceAccountId, nickname: row.nickname },
        { idempotencyKey: referenceId },
      );
    } catch (err) {
      await this.db
        .update(schema.wallets)
        .set({ status: 'FAILED', failureReason: String(err).slice(0, 500) })
        .where(eq(schema.wallets.id, row.id));
      if (err instanceof InterlaceNetworkError) {
        throw new AppError(504, 'INTERLACE_UNAVAILABLE', 'Interlace did not respond; retry with the same Idempotency-Key');
      }
      if (err instanceof InterlaceApiError) {
        throw new AppError(502, 'INTERLACE_ERROR', `Interlace rejected the request: ${err.apiMessage}`, {
          interlaceCode: err.code,
          retryable: err.retryable,
        });
      }
      throw err;
    }

    const active = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(schema.wallets)
        .set({ status: 'ACTIVE', interlaceWalletId: remote.id, addresses: remote.addresses, failureReason: null })
        .where(eq(schema.wallets.id, row.id))
        .returning();
      for (const b of remote.balances) {
        await tx
          .insert(schema.walletBalances)
          .values({
            walletId: row.id,
            currency: b.currency,
            availableMinor: b.availableMinor,
            frozenMinor: b.frozenMinor,
            pendingMinor: b.pendingMinor,
          })
          .onConflictDoNothing();
      }
      return updated!;
    });
    return this.withBalances(active);
  }

  async listForMerchant(p: Principal, merchantId: string) {
    const merchant = await this.merchants.getAccessible(p, merchantId);
    const rows = await this.db.select().from(schema.wallets).where(eq(schema.wallets.merchantId, merchant.id));
    return { items: await Promise.all(rows.map((w) => this.withBalances(w))) };
  }

  async get(p: Principal, walletId: string) {
    const [row] = await this.db.select().from(schema.wallets).where(eq(schema.wallets.id, walletId));
    if (!row) throw notFound('Wallet');
    await this.merchants.getAccessible(p, row.merchantId); // 404 if outside the tenant
    return this.withBalances(row);
  }
}

@Controller()
export class WalletsController {
  constructor(@Inject(WalletsService) private readonly wallets: WalletsService) {}

  @Post('merchants/:id/wallets')
  @HttpCode(201)
  @Idempotent()
  @RequirePermissions('wallet:create')
  create(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ZodPipe(uuidSchema)) id: string,
    @Body(new ZodPipe(createWalletBody)) body: { nickname: string },
    @Req() req: AuthedRequest,
  ) {
    return this.wallets.create(p, id, body.nickname, idempotencyKeyOf(req));
  }

  @Get('merchants/:id/wallets')
  @RequirePermissions('wallet:read')
  list(@CurrentPrincipal() p: Principal, @Param('id', new ZodPipe(uuidSchema)) id: string) {
    return this.wallets.listForMerchant(p, id);
  }

  @Get('wallets/:walletId')
  @RequirePermissions('wallet:read')
  get(@CurrentPrincipal() p: Principal, @Param('walletId', new ZodPipe(uuidSchema)) walletId: string) {
    return this.wallets.get(p, walletId);
  }
}
