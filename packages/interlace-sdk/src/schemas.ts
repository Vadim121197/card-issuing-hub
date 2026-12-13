import { z } from 'zod';
import { currencyCodeSchema } from './money';

/** Interlace success code inside the response envelope. */
export const SUCCESS_CODE = '000000';

export const envelopeSchema = z.object({
  code: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
});

export const chainSchema = z.enum([
  'ARB',
  'AVAX',
  'BASE',
  'BNB',
  'BTC',
  'ETH',
  'MATIC',
  'OP',
  'SOL',
  'TON',
  'TRX',
]);
export type Chain = z.infer<typeof chainSchema>;

// ---- KYB -------------------------------------------------------------------

export const companyInformationSchema = z.object({
  companyName: z.string().min(1),
  /** 6-digit NAICS code */
  industry: z.string().regex(/^\d{6}$/),
  /** ISO 3166-1 alpha-2 or alpha-3 */
  registrationCountry: z.string().regex(/^[A-Za-z]{2,3}$/),
  registrationNumber: z.string().min(1),
  /** http(s):// URL or the literal "N/A" */
  website: z.string().refine((v) => v === 'N/A' || /^https?:\/\//.test(v), 'must be http(s) URL or N/A'),
});
export type CompanyInformation = z.infer<typeof companyInformationSchema>;

export const uboInformationSchema = z.object({
  uboFirstName: z.string().min(1),
  uboLastName: z.string().min(1),
  uboGender: z.enum(['M', 'F']),
  uboCountryCode: z.string().regex(/^[A-Za-z]{2}$/),
  uboIdType: z.enum(['CN-RIC', 'PASSPORT', 'HK-HKID', 'DLN', 'Government-Issued ID Card']),
  uboIdNumber: z.string().min(1),
  uboDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type UboInformation = z.infer<typeof uboInformationSchema>;

export const submitKybRequestSchema = z.object({
  sourceType: z.literal('lite_kyb'),
  companyInformation: companyInformationSchema.optional(),
  uboInformation: uboInformationSchema.optional(),
});
export type SubmitKybRequest = z.infer<typeof submitKybRequestSchema>;

/** PASSED / CANCELED (resubmit everything) / REQUEST (resubmit part) / PENDING (in review). */
export const interlaceKybStatusSchema = z.enum(['PASSED', 'CANCELED', 'REQUEST', 'PENDING']);
export type InterlaceKybStatus = z.infer<typeof interlaceKybStatusSchema>;

export const kybResultSchema = z.object({
  profileId: z.string(),
  status: interlaceKybStatusSchema,
  /** Present on CANCELED/REQUEST in our mock; real field name is unconfirmed. */
  reason: z.string().optional(),
});
export type KybResult = z.infer<typeof kybResultSchema>;

// ---- CryptoConnect wallets ---------------------------------------------------

export const createWalletRequestSchema = z.object({
  referenceId: z.uuid(),
  accountId: z.uuid(),
  nickname: z.string().min(1),
});
export type CreateWalletRequest = z.infer<typeof createWalletRequestSchema>;

/** Wire format: amounts are decimal strings. */
export const walletWireSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  nickname: z.string(),
  master: z.boolean(),
  referenceId: z.string(),
  balances: z.array(
    z.object({
      currency: currencyCodeSchema,
      available: z.string(),
      frozen: z.string(),
      pending: z.string(),
    }),
  ),
  addresses: z.array(
    z.object({
      currency: z.string(),
      chain: chainSchema,
      address: z.string(),
      selected: z.boolean(),
      status: z.string(),
    }),
  ),
});
export type WalletWire = z.infer<typeof walletWireSchema>;

// ---- Auth --------------------------------------------------------------------

export const accessTokenSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
  timestamp: z.number().optional(),
});
export type AccessToken = z.infer<typeof accessTokenSchema>;

export const authCodeSchema = z.object({ code: z.string(), timestamp: z.number().optional() });

/** Refresh answers with a new access token only; the refresh token stays the same. */
export const refreshedTokenSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number(),
  timestamp: z.number().optional(),
});
export type RefreshedToken = z.infer<typeof refreshedTokenSchema>;
