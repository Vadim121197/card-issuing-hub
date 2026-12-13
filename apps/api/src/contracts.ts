import { z } from 'zod';
import { companyInformationSchema, uboInformationSchema } from '@hub/interlace-sdk';
import type { schema } from '@hub/core';
import { ROLES } from './auth/rbac';

// ---- request bodies (also the source for the OpenAPI document) ---------------------------

export const uuidSchema = z.uuid();
export const createMerchantBody = z.object({ name: z.string().trim().min(1).max(200) });
export const createApiKeyBody = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.enum(ROLES),
});
export const kybDraftBody = z.object({
  company: companyInformationSchema,
  ubo: uboInformationSchema,
});
export const createWalletBody = z.object({ nickname: z.string().trim().min(1).max(100) });

// ---- responses -----------------------------------------------------------------------------
// Money is serialised as a decimal STRING of minor units: JSON numbers cannot hold a bigint safely.

type Merchant = typeof schema.merchants.$inferSelect;
type KybCase = typeof schema.kybCases.$inferSelect;
type Wallet = typeof schema.wallets.$inferSelect;
type Balance = typeof schema.walletBalances.$inferSelect;

export const merchantDto = (m: Merchant) => ({
  id: m.id,
  kind: m.kind,
  name: m.name,
  parentId: m.parentId,
  distributorId: m.distributorId,
  createdAt: m.createdAt.toISOString(),
});

export const kybDto = (k: KybCase) => ({
  id: k.id,
  merchantId: k.merchantId,
  status: k.status,
  company: k.company,
  ubo: k.ubo,
  decisionReason: k.decisionReason,
  submittedAt: k.submittedAt?.toISOString() ?? null,
  decidedAt: k.decidedAt?.toISOString() ?? null,
});

/**
 * KYB state without company/UBO details. Used by the idempotent endpoints (submit, reopen):
 * their responses are stored in the idempotency table, which must never hold PII.
 */
export const kybSummaryDto = (k: KybCase) => ({
  id: k.id,
  merchantId: k.merchantId,
  status: k.status,
  decisionReason: k.decisionReason,
  submittedAt: k.submittedAt?.toISOString() ?? null,
  decidedAt: k.decidedAt?.toISOString() ?? null,
});

export const walletDto = (w: Wallet, balances: Balance[]) => ({
  id: w.id,
  merchantId: w.merchantId,
  nickname: w.nickname,
  status: w.status,
  addresses: w.addresses,
  balances: balances.map((b) => ({
    currency: b.currency,
    availableMinor: b.availableMinor.toString(),
    frozenMinor: b.frozenMinor.toString(),
    pendingMinor: b.pendingMinor.toString(),
  })),
  createdAt: w.createdAt.toISOString(),
});
