import { Body, Controller, Get, HttpCode, Inject, Injectable, Logger, Param, Post, Put } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { isEditable, schema, transitionKybCase, type Database } from '@hub/core';
import { CurrentPrincipal, RequirePermissions } from '../auth/auth';
import type { Principal } from '../auth/rbac';
import { AppError, ZodPipe, notFound } from '../common/errors';
import { kybDraftBody, kybDto, kybSummaryDto, uuidSchema } from '../contracts';
import { Idempotent } from '../idempotency/idempotency';
import { MerchantsService } from '../tenancy/tenancy';
import { DB, KYB_QUEUE, type KybQueuePort } from '../tokens';
import type { z } from 'zod';

export type KybCaseRow = typeof schema.kybCases.$inferSelect;

@Injectable()
export class KybService {
  private readonly logger = new Logger(KybService.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(MerchantsService) private readonly merchants: MerchantsService,
    @Inject(KYB_QUEUE) private readonly queue: KybQueuePort,
  ) {}

  async find(merchantId: string): Promise<KybCaseRow | undefined> {
    const [row] = await this.db.select().from(schema.kybCases).where(eq(schema.kybCases.merchantId, merchantId));
    return row;
  }

  async get(p: Principal, merchantId: string): Promise<KybCaseRow> {
    await this.merchants.getAccessible(p, merchantId);
    const row = await this.find(merchantId);
    if (!row) throw notFound('KYB case');
    return row;
  }

  /** Creates or updates the DRAFT. Once submitted the data is frozen until a reopen. */
  async saveDraft(p: Principal, merchantId: string, draft: z.infer<typeof kybDraftBody>): Promise<KybCaseRow> {
    await this.merchants.getAccessible(p, merchantId);
    const existing = await this.find(merchantId);
    if (!existing) {
      const [row] = await this.db
        .insert(schema.kybCases)
        .values({ merchantId, company: draft.company, ubo: draft.ubo })
        .onConflictDoNothing()
        .returning();
      if (row) return row;
      return this.saveDraft(p, merchantId, draft); // lost a creation race; update path
    }
    if (!isEditable(existing.status)) {
      throw new AppError(409, 'KYB_NOT_EDITABLE', `KYB case is ${existing.status}; only DRAFT can be edited`);
    }
    const [row] = await this.db
      .update(schema.kybCases)
      .set({ company: draft.company, ubo: draft.ubo })
      .where(eq(schema.kybCases.id, existing.id))
      .returning();
    return row!;
  }

  async submit(p: Principal, merchantId: string): Promise<KybCaseRow> {
    await this.merchants.getAccessible(p, merchantId);
    const existing = await this.find(merchantId);
    if (!existing || !existing.company || !existing.ubo) {
      throw new AppError(409, 'KYB_INCOMPLETE', 'Save company and UBO information before submitting');
    }
    const row = await transitionKybCase(this.db, existing.id, { event: 'submit', actor: `api-key:${p.keyId}` });
    // Best effort. If Redis is down the worker's reconcile loop still picks the case up.
    await this.queue.enqueueSync(row.id).catch((err: unknown) => this.logger.warn(`enqueue failed: ${String(err)}`));
    return row;
  }

  async reopen(p: Principal, merchantId: string): Promise<KybCaseRow> {
    const existing = await this.get(p, merchantId);
    return transitionKybCase(this.db, existing.id, { event: 'reopen', actor: `api-key:${p.keyId}` });
  }
}

@Controller('merchants/:id/kyb')
export class KybController {
  constructor(@Inject(KybService) private readonly kyb: KybService) {}

  @Put()
  @RequirePermissions('kyb:submit')
  async saveDraft(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ZodPipe(uuidSchema)) id: string,
    @Body(new ZodPipe(kybDraftBody)) body: z.infer<typeof kybDraftBody>,
  ) {
    return kybDto(await this.kyb.saveDraft(p, id, body));
  }

  @Get()
  @RequirePermissions('kyb:read')
  async get(@CurrentPrincipal() p: Principal, @Param('id', new ZodPipe(uuidSchema)) id: string) {
    return kybDto(await this.kyb.get(p, id));
  }

  @Post('submit')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('kyb:submit')
  async submit(@CurrentPrincipal() p: Principal, @Param('id', new ZodPipe(uuidSchema)) id: string) {
    return kybSummaryDto(await this.kyb.submit(p, id)); // no PII: this response is stored for idempotency
  }

  @Post('reopen')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions('kyb:submit')
  async reopen(@CurrentPrincipal() p: Principal, @Param('id', new ZodPipe(uuidSchema)) id: string) {
    return kybSummaryDto(await this.kyb.reopen(p, id));
  }
}
