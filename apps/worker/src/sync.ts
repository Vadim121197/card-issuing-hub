import { eq } from 'drizzle-orm';
import {
  InterlaceApiError,
  companyInformationSchema,
  uboInformationSchema,
  type InterlaceClient,
  type KybResult,
} from '@hub/interlace-sdk';
import {
  eventForInterlaceStatus,
  schema,
  transitionKybCase,
  type Database,
} from '@hub/core';

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface SyncDeps {
  db: Database;
  interlace: Pick<InterlaceClient, 'submitAccountKyb' | 'getAccountKyb'>;
  logger: Logger;
}

export type SyncOutcome = 'skipped' | 'pending' | 'approved' | 'rejected';

const ACTOR = 'worker:kyb-sync';

/**
 * Drives one SUBMITTED KYB case forward. Safe to call repeatedly (idempotent):
 *  1. not yet sent to Interlace  -> submit it (a 409 means an earlier attempt went through
 *     with an unknown outcome, so we fall through to reading the result);
 *  2. sent                       -> read the decision and apply it through the state machine.
 * Retryable Interlace failures (network, 5xx, 429) are rethrown so BullMQ retries with backoff.
 */
export async function syncKybCase(deps: SyncDeps, caseId: string): Promise<SyncOutcome> {
  const { db, interlace, logger } = deps;
  const [row] = await db
    .select({ kyb: schema.kybCases, accountId: schema.merchants.interlaceAccountId })
    .from(schema.kybCases)
    .innerJoin(schema.merchants, eq(schema.merchants.id, schema.kybCases.merchantId))
    .where(eq(schema.kybCases.id, caseId));

  if (!row || row.kyb.status !== 'SUBMITTED') return 'skipped';
  const { kyb, accountId } = row;

  let result: KybResult | undefined;

  if (!kyb.interlaceProfileId) {
    const company = companyInformationSchema.safeParse(kyb.company);
    const ubo = uboInformationSchema.safeParse(kyb.ubo);
    if (!company.success || !ubo.success) {
      await transitionKybCase(db, caseId, { event: 'reject', actor: ACTOR, reason: 'Stored KYB data is invalid' });
      return 'rejected';
    }
    try {
      result = await interlace.submitAccountKyb(accountId, {
        sourceType: 'lite_kyb',
        companyInformation: company.data,
        uboInformation: ubo.data,
      });
    } catch (err) {
      if (!(err instanceof InterlaceApiError) || err.retryable) throw err;
      if (err.httpStatus !== 409) {
        await transitionKybCase(db, caseId, {
          event: 'reject',
          actor: ACTOR,
          reason: `Interlace refused submission: ${err.apiMessage}`,
        });
        return 'rejected';
      }
      // 409: possibly our own earlier attempt. Read what Interlace has.
      result = await interlace.getAccountKyb(accountId);
    }
  } else {
    result = await interlace.getAccountKyb(accountId);
  }

  const event = eventForInterlaceStatus(result.status);
  if (!event) {
    if (!kyb.interlaceProfileId) {
      await db
        .update(schema.kybCases)
        .set({ interlaceProfileId: result.profileId })
        .where(eq(schema.kybCases.id, caseId));
    }
    return 'pending';
  }

  await transitionKybCase(db, caseId, {
    event,
    actor: ACTOR,
    reason: result.reason ?? (event === 'reject' ? `Interlace status ${result.status}` : undefined),
    patch: { interlaceProfileId: result.profileId },
  });
  logger.info({ caseId, status: result.status }, 'KYB decision applied');
  return event === 'approve' ? 'approved' : 'rejected';
}

/** Ids of every case that still needs attention. */
export async function listSubmittedCaseIds(db: Database): Promise<string[]> {
  const rows = await db
    .select({ id: schema.kybCases.id })
    .from(schema.kybCases)
    .where(eq(schema.kybCases.status, 'SUBMITTED'));
  return rows.map((r) => r.id);
}
