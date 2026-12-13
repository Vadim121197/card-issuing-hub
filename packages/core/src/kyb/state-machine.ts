/**
 * KYB onboarding state machine.
 *
 *   DRAFT --submit--> SUBMITTED --approve--> PASSED
 *                         |
 *                         +-------reject---> REJECTED --reopen--> DRAFT
 *
 * PASSED is terminal. `reopen` is a deliberate addition to the minimal
 * DRAFT -> SUBMITTED -> PASSED/REJECTED flow: Interlace requires full/partial resubmission
 * after a negative result, so REJECTED must not be a dead end.
 */
export const KYB_STATUSES = ['DRAFT', 'SUBMITTED', 'PASSED', 'REJECTED'] as const;
export type KybStatus = (typeof KYB_STATUSES)[number];

export const KYB_EVENTS = ['submit', 'approve', 'reject', 'reopen'] as const;
export type KybEvent = (typeof KYB_EVENTS)[number];

const TRANSITIONS: Readonly<Record<KybStatus, Partial<Record<KybEvent, KybStatus>>>> = {
  DRAFT: { submit: 'SUBMITTED' },
  SUBMITTED: { approve: 'PASSED', reject: 'REJECTED' },
  PASSED: {},
  REJECTED: { reopen: 'DRAFT' },
};

export class InvalidKybTransitionError extends Error {
  constructor(
    readonly from: KybStatus,
    readonly event: KybEvent,
  ) {
    super(`KYB case in status ${from} cannot handle event "${event}"`);
    this.name = 'InvalidKybTransitionError';
  }
}

export function canTransition(from: KybStatus, event: KybEvent): boolean {
  return TRANSITIONS[from][event] !== undefined;
}

export function nextKybStatus(from: KybStatus, event: KybEvent): KybStatus {
  const to = TRANSITIONS[from][event];
  if (!to) throw new InvalidKybTransitionError(from, event);
  return to;
}

/** Only DRAFT cases are editable. */
export const isEditable = (s: KybStatus): boolean => s === 'DRAFT';

/** Maps the Interlace status to a state machine event; null = still pending, do nothing. */
export function eventForInterlaceStatus(status: 'PASSED' | 'CANCELED' | 'REQUEST' | 'PENDING'): KybEvent | null {
  switch (status) {
    case 'PASSED':
      return 'approve';
    case 'CANCELED':
    case 'REQUEST':
      return 'reject';
    case 'PENDING':
      return null;
  }
}
