import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
} from '@nestjs/common';
import { and, eq, or } from 'drizzle-orm';
import { schema, type Database } from '@hub/core';
import {
  CurrentPrincipal,
  RequirePermissions,
  generateApiKey,
} from '../auth/auth';
import { ROLE_RANK, canAccessMerchant, type Principal, type Role } from '../auth/rbac';
import { AppError, ZodPipe, notFound } from '../common/errors';
import { createApiKeyBody, createMerchantBody, merchantDto, uuidSchema } from '../contracts';
import { Idempotent } from '../idempotency/idempotency';
import { DB } from '../tokens';

export type MerchantRow = typeof schema.merchants.$inferSelect;

@Injectable()
export class MerchantsService {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * Loads a merchant the principal is allowed to see. Anything outside the principal's tenant
   * subtree is reported as 404 (not 403) so ids of other tenants cannot be probed.
   */
  async getAccessible(p: Principal, id: string): Promise<MerchantRow> {
    const [m] = await this.db.select().from(schema.merchants).where(eq(schema.merchants.id, id));
    if (!m || !canAccessMerchant(p, m)) throw notFound('Merchant');
    return m;
  }

  async list(p: Principal): Promise<MerchantRow[]> {
    const scope =
      p.merchantId === null
        ? eq(schema.merchants.distributorId, p.distributorId)
        : and(
            eq(schema.merchants.distributorId, p.distributorId),
            or(eq(schema.merchants.id, p.merchantId), eq(schema.merchants.parentId, p.merchantId)),
          );
    return this.db.select().from(schema.merchants).where(scope);
  }

  async createMaster(p: Principal, name: string): Promise<MerchantRow> {
    const [m] = await this.db
      .insert(schema.merchants)
      .values({ distributorId: p.distributorId, kind: 'master', name })
      .returning();
    return m!;
  }

  async createSub(p: Principal, masterId: string, name: string): Promise<MerchantRow> {
    const master = await this.getAccessible(p, masterId);
    if (master.kind !== 'master') throw new AppError(409, 'NOT_A_MASTER_MERCHANT', 'Sub-merchants can only be created under a master merchant');
    const [m] = await this.db
      .insert(schema.merchants)
      .values({ distributorId: p.distributorId, parentId: master.id, kind: 'sub', name })
      .returning();
    return m!;
  }

  /** Creates a key scoped to a merchant, never more powerful than the caller. */
  async createApiKey(p: Principal, merchantId: string, name: string, role: Role) {
    const merchant = await this.getAccessible(p, merchantId);
    if (ROLE_RANK[role] > ROLE_RANK[p.role]) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot grant a role more powerful than your own');
    }
    if (role === 'distributor_admin') {
      throw new AppError(400, 'INVALID_ROLE', 'distributor_admin keys are distributor-scoped and created by bootstrap');
    }
    if (role === 'master_admin' && merchant.kind !== 'master') {
      throw new AppError(400, 'INVALID_ROLE', 'master_admin can only be granted on a master merchant');
    }
    const key = generateApiKey();
    const [row] = await this.db
      .insert(schema.apiKeys)
      .values({
        distributorId: p.distributorId,
        merchantId: merchant.id,
        name,
        role,
        prefix: key.prefix,
        secretHash: key.secretHash,
      })
      .returning();
    return { id: row!.id, name, role, merchantId: merchant.id, apiKey: key.plaintext };
  }
}

@Controller()
export class MerchantsController {
  constructor(@Inject(MerchantsService) private readonly merchants: MerchantsService) {}

  @Post('master-merchants')
  @HttpCode(201)
  @Idempotent()
  @RequirePermissions('master:create')
  async createMaster(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(createMerchantBody)) body: { name: string },
  ) {
    return merchantDto(await this.merchants.createMaster(p, body.name));
  }

  @Post('master-merchants/:masterId/sub-merchants')
  @HttpCode(201)
  @Idempotent()
  @RequirePermissions('sub:create')
  async createSub(
    @CurrentPrincipal() p: Principal,
    @Param('masterId', new ZodPipe(uuidSchema)) masterId: string,
    @Body(new ZodPipe(createMerchantBody)) body: { name: string },
  ) {
    return merchantDto(await this.merchants.createSub(p, masterId, body.name));
  }

  @Get('merchants')
  @RequirePermissions('merchant:read')
  async list(@CurrentPrincipal() p: Principal) {
    return { items: (await this.merchants.list(p)).map(merchantDto) };
  }

  @Get('merchants/:id')
  @RequirePermissions('merchant:read')
  async get(@CurrentPrincipal() p: Principal, @Param('id', new ZodPipe(uuidSchema)) id: string) {
    return merchantDto(await this.merchants.getAccessible(p, id));
  }

  @Post('merchants/:id/api-keys')
  @HttpCode(201)
  @Idempotent({ redactResponse: true }) // the response holds the plaintext key: never persist it
  @RequirePermissions('apikey:manage')
  async createApiKey(
    @CurrentPrincipal() p: Principal,
    @Param('id', new ZodPipe(uuidSchema)) id: string,
    @Body(new ZodPipe(createApiKeyBody)) body: { name: string; role: Role },
  ) {
    return this.merchants.createApiKey(p, id, body.name, body.role);
  }
}
