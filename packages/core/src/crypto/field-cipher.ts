import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Field-level encryption for PII at rest (AES-256-GCM).
 *
 * Stored format:  enc:v1:<kid>:<iv>:<tag>:<ciphertext>   (base64url parts)
 *  - `kid` is a fingerprint of the key, so ciphertexts say which key made them and keys can be
 *    rotated: encrypt with the current key, decrypt with the current or any previous key;
 *  - a fresh random 96-bit IV per value;
 *  - the key id and a caller-supplied context (the column name) are authenticated as AAD, so a
 *    ciphertext cannot be moved to another column and still decrypt;
 *  - any tampering fails authentication and throws.
 */
const PREFIX = 'enc:v1:';

export class FieldCipherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldCipherError';
  }
}

const b64u = (b: Buffer): string => b.toString('base64url');

function parseKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) {
    throw new FieldCipherError('Data encryption key must be 32 bytes, base64-encoded (e.g. `openssl rand -base64 32`)');
  }
  return key;
}

const keyId = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, 8);

export class FieldCipher {
  private readonly current: { kid: string; key: Buffer };
  private readonly keys = new Map<string, Buffer>();

  /** @param currentKey base64 32-byte key used for new writes; @param previousKeys still accepted for reads */
  constructor(currentKey: string, previousKeys: readonly string[] = []) {
    const key = parseKey(currentKey);
    this.current = { kid: keyId(key), key };
    this.keys.set(this.current.kid, key);
    for (const prev of previousKeys) {
      const k = parseKey(prev);
      this.keys.set(keyId(k), k);
    }
  }

  static isEncrypted(value: string): boolean {
    return value.startsWith(PREFIX);
  }

  encrypt(plaintext: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.current.key, iv);
    cipher.setAAD(Buffer.from(`${this.current.kid}|${context}`));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `${PREFIX}${this.current.kid}:${b64u(iv)}:${b64u(cipher.getAuthTag())}:${b64u(ct)}`;
  }

  decrypt(payload: string, context: string): string {
    if (!payload.startsWith(PREFIX)) throw new FieldCipherError('Value is not encrypted');
    const [kid, iv, tag, ct, ...rest] = payload.slice(PREFIX.length).split(':');
    if (!kid || !iv || !tag || !ct || rest.length > 0) throw new FieldCipherError('Malformed ciphertext');
    const key = this.keys.get(kid);
    if (!key) throw new FieldCipherError(`No key available for key id ${kid}`);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(`${kid}|${context}`));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      // Do not leak why: wrong key, wrong context and tampering all look the same.
      throw new FieldCipherError('Decryption failed');
    }
  }

  /** True when the value was written with an older key and should be re-encrypted. */
  needsRotation(payload: string): boolean {
    return payload.startsWith(PREFIX) && payload.slice(PREFIX.length).split(':')[0] !== this.current.kid;
  }
}

// ---- process-wide instance (set once at startup) -------------------------------------------

let instance: FieldCipher | undefined;

export function configureFieldCipher(cipher: FieldCipher): void {
  instance = cipher;
}

/** Fails closed: reading or writing an encrypted column before configuration is an error. */
export function getFieldCipher(): FieldCipher {
  if (!instance) throw new FieldCipherError('Field cipher is not configured; call configureFieldCipher() at startup');
  return instance;
}
