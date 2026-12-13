import { eq } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client';
import { kybCases, kybEvents } from '../db/schema';
import { nextKybStatus, type KybEvent, type KybStatus } from './state-machine';

export type KybCaseRow = typeof kybCases.$inferSelect;

export class KybCaseNotFoundError extends Error {
  constructor(caseId: string) {
    super(`KYB case ${caseId} not found`);
    this.name = 'KybCaseNotFoundError';
  }
}

export interface TransitionInput {
  event: KybEvent;
  /** Who/what caused it, e.g. "api-key:<id>" or "worker:kyb-sync". */
  actor: string;
  reason?: string;
  /** Extra column updates applied atomically with the transition. */
  patch?: Partial<Pick<KybCaseRow, 'interlaceProfileId'>>;
}

/**
 * The single write path for status changes: locks the row, validates the transition against
 * the state machine, updates the case and appends an audit event, all in one transaction.
 * Throws InvalidKybTransitionError when the event is not allowed from the current status.
 */
export async function transitionKybCase(
  db: Database,
  caseId: string,
  input: TransitionInput,
): Promise<KybCaseRow> {
  return db.transaction((tx) => transitionKybCaseTx(tx, caseId, input));
}

export async function transitionKybCaseTx(
  tx: Transaction,
  caseId: string,
  input: TransitionInput,
): Promise<KybCaseRow> {
  const [current] = await tx.select().from(kybCases).where(eq(kybCases.id, caseId)).for('update');
  if (!current) throw new KybCaseNotFoundError(caseId);

  const to: KybStatus = nextKybStatus(current.status, input.event);
  const now = new Date();
  const [updated] = await tx
    .update(kybCases)
    .set({
      status: to,
      decisionReason: input.event === 'reopen' || input.event === 'submit' ? null : (input.reason ?? null),
      submittedAt: input.event === 'submit' ? now : current.submittedAt,
      decidedAt: input.event === 'approve' || input.event === 'reject' ? now : null,
      ...input.patch,
    })
    .where(eq(kybCases.id, caseId))
    .returning();
  await tx.insert(kybEvents).values({
    caseId,
    fromStatus: current.status,
    toStatus: to,
    event: input.event,
    actor: input.actor,
    reason: input.reason ?? null,
  });
  return updated!;
}
