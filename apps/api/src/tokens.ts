import type { InterlaceClient } from '@hub/interlace-sdk';

export const CONFIG = Symbol('CONFIG');
export const DB = Symbol('DB');
export const INTERLACE = Symbol('INTERLACE');
export const KYB_QUEUE = Symbol('KYB_QUEUE');
export const RATE_LIMITER = Symbol('RATE_LIMITER');

/** What the API needs from Interlace (narrow, so tests can fake it). */
export type InterlacePort = Pick<InterlaceClient, 'createWallet'>;

/** Producer side of the KYB sync queue. Best effort: the worker's reconcile loop is the safety net. */
export interface KybQueuePort {
  enqueueSync(caseId: string): Promise<void>;
}
