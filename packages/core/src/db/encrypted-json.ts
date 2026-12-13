import { customType } from 'drizzle-orm/pg-core';
import { getFieldCipher } from '../crypto/field-cipher';

/**
 * A JSON value stored encrypted in a `text` column. Encryption and decryption happen inside the
 * schema layer, so services read and write plain objects and never touch ciphertext.
 * The column name is the AEAD context, which pins each ciphertext to its column.
 */
export const encryptedJson = (column: string) =>
  customType<{ data: unknown; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) =>
      value === null || value === undefined
        ? (value as never)
        : getFieldCipher().encrypt(JSON.stringify(value), column),
    fromDriver: (value) =>
      value === null || value === undefined
        ? (value as never)
        : (JSON.parse(getFieldCipher().decrypt(value, column)) as unknown),
  })(column);

/** A plain string stored encrypted in a `text` column (tokens, secrets). Same AAD rule as above. */
export const encryptedText = (column: string) =>
  customType<{ data: string; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => getFieldCipher().encrypt(value, column),
    fromDriver: (value) => getFieldCipher().decrypt(value, column),
  })(column);
