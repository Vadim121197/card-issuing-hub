import { describe, expect, it } from 'vitest';
import {
  InvalidKybTransitionError,
  KYB_EVENTS,
  KYB_STATUSES,
  canTransition,
  eventForInterlaceStatus,
  nextKybStatus,
} from '../src';

describe('KYB state machine', () => {
  it('follows DRAFT -> SUBMITTED -> PASSED / REJECTED', () => {
    expect(nextKybStatus('DRAFT', 'submit')).toBe('SUBMITTED');
    expect(nextKybStatus('SUBMITTED', 'approve')).toBe('PASSED');
    expect(nextKybStatus('SUBMITTED', 'reject')).toBe('REJECTED');
    expect(nextKybStatus('REJECTED', 'reopen')).toBe('DRAFT');
  });

  it('allows exactly the 4 documented transitions, nothing else', () => {
    const allowed = KYB_STATUSES.flatMap((s) => KYB_EVENTS.filter((e) => canTransition(s, e)).map((e) => `${s}:${e}`));
    expect(allowed.sort()).toEqual(['DRAFT:submit', 'REJECTED:reopen', 'SUBMITTED:approve', 'SUBMITTED:reject']);
  });

  it('PASSED is terminal and illegal events throw', () => {
    for (const e of KYB_EVENTS) expect(() => nextKybStatus('PASSED', e)).toThrow(InvalidKybTransitionError);
    expect(() => nextKybStatus('DRAFT', 'approve')).toThrow(InvalidKybTransitionError);
  });

  it('maps Interlace statuses to events', () => {
    expect(eventForInterlaceStatus('PASSED')).toBe('approve');
    expect(eventForInterlaceStatus('CANCELED')).toBe('reject');
    expect(eventForInterlaceStatus('REQUEST')).toBe('reject');
    expect(eventForInterlaceStatus('PENDING')).toBeNull();
  });
});
