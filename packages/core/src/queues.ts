import { z } from 'zod';

/** Queue contracts shared by the API (producer) and the worker (consumer). */
export const QUEUES = {
  kybSync: 'kyb-sync',
} as const;

export const JOBS = {
  /** Submit a SUBMITTED case to Interlace (if not yet sent) or poll its decision. */
  syncCase: 'sync-case',
  /** Repeatable: finds SUBMITTED cases and enqueues sync-case for each (this drives polling). */
  reconcile: 'reconcile',
} as const;

export const syncCaseJobSchema = z.object({
  caseId: z.uuid(),
});
export type SyncCaseJob = z.infer<typeof syncCaseJobSchema>;

/** BullMQ job id for dedup: at most one pending sync per case. */
export const syncCaseJobId = (caseId: string): string => `sync-${caseId}`;
