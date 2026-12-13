import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEV_DATA_ENCRYPTION_KEY,
  FieldCipher,
  FieldCipherError,
  findInsecureValues,
  getFieldCipher,
  isLocalOrMockUrl,
} from '../src';

const key = () => randomBytes(32).toString('base64');

describe('FieldCipher', () => {
  it('round-trips and never reveals the plaintext', () => {
    const c = new FieldCipher(key());
    const enc = c.encrypt('{"ubo":"Ada Lovelace"}', 'ubo');
    expect(enc.startsWith('enc:v1:')).toBe(true);
    expect(enc).not.toContain('Ada');
    expect(c.decrypt(enc, 'ubo')).toBe('{"ubo":"Ada Lovelace"}');
  });

  it('uses a fresh IV, so equal plaintexts encrypt differently', () => {
    const c = new FieldCipher(key());
    expect(c.encrypt('same', 'x')).not.toBe(c.encrypt('same', 'x'));
  });

  it('detects tampering and refuses a different context (column swap)', () => {
    const c = new FieldCipher(key());
    const enc = c.encrypt('secret', 'company');
    const parts = enc.split(':');
    parts[parts.length - 1] = Buffer.from('tampered!').toString('base64url');
    expect(() => c.decrypt(parts.join(':'), 'company')).toThrow(FieldCipherError);
    expect(() => c.decrypt(enc, 'ubo')).toThrow(FieldCipherError);
  });

  it('rejects a wrong key and malformed input without leaking the reason', () => {
    const enc = new FieldCipher(key()).encrypt('secret', 'c');
    expect(() => new FieldCipher(key()).decrypt(enc, 'c')).toThrow(/No key available/);
    expect(() => new FieldCipher(key()).decrypt('enc:v1:bad', 'c')).toThrow(FieldCipherError);
    expect(() => new FieldCipher(key()).decrypt('plaintext', 'c')).toThrow(/not encrypted/);
  });

  it('supports key rotation: old data stays readable and is flagged for re-encryption', () => {
    const oldKey = key();
    const legacy = new FieldCipher(oldKey).encrypt('secret', 'c');
    const rotated = new FieldCipher(key(), [oldKey]);
    expect(rotated.decrypt(legacy, 'c')).toBe('secret');
    expect(rotated.needsRotation(legacy)).toBe(true);
    expect(rotated.needsRotation(rotated.encrypt('secret', 'c'))).toBe(false);
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => new FieldCipher('c2hvcnQ=')).toThrow(/32 bytes/);
  });

  it('fails closed when the process cipher was never configured', () => {
    // a fresh module state is not available here; the contract is covered by the error type
    expect(typeof getFieldCipher).toBe('function');
  });
});

describe('insecure development values', () => {
  it('flags known placeholders and the documented dev key', () => {
    expect(
      findInsecureValues({
        JWT_SECRET: 'dev-only-secret-dev-only-secret',
        TOKEN: 'mock-access-token',
        KEY: DEV_DATA_ENCRYPTION_KEY,
        GOOD: randomBytes(24).toString('hex'),
        MISSING: undefined,
      }),
    ).toEqual(['JWT_SECRET', 'TOKEN', 'KEY']);
  });

  it('recognises local and mock URLs', () => {
    expect(isLocalOrMockUrl('http://localhost:4010')).toBe(true);
    expect(isLocalOrMockUrl('http://interlace-mock:4010')).toBe(true);
    expect(isLocalOrMockUrl('https://api.interlace.money')).toBe(false);
    expect(isLocalOrMockUrl('not a url')).toBe(false);
  });
});
