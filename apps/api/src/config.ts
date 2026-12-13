import { z } from 'zod';
import { findInsecureValues, isLocalOrMockUrl } from '@hub/core';

const flag = (def: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(def)
    .transform((v) => v === 'true');

export const configSchema = z
  .object({
    NODE_ENV: z.string().default('development'),
    PORT: z.coerce.number().default(3000),
    LOG_LEVEL: z.string().default('info'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().default('redis://localhost:6379'),

    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_TTL_SECONDS: z.coerce.number().int().positive().default(900),

    /** base64, 32 bytes (`openssl rand -base64 32`). Encrypts PII columns. */
    DATA_ENCRYPTION_KEY: z.string().min(1),
    /** Comma-separated older keys, still accepted for reads during a key rotation. */
    DATA_ENCRYPTION_KEYS_PREVIOUS: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

    INTERLACE_BASE_URL: z.string().default('http://localhost:4010'),
    /** Static token: sandbox shortcut / mock. Not needed when client credentials are set. */
    INTERLACE_ACCESS_TOKEN: z.string().min(1).optional(),
    /** Real credentials: the hub authorizes, refreshes and shares tokens itself. */
    INTERLACE_CLIENT_ID: z.string().min(1).optional(),
    INTERLACE_CLIENT_SECRET: z.string().min(1).optional(),
    /** Secret that signs webhooks (Interlace uses the client secret). Unset => webhooks answer 503. */
    INTERLACE_WEBHOOK_SECRET: z.string().min(1).optional(),
    /** Older webhook secrets still accepted during a rotation. */
    INTERLACE_WEBHOOK_SECRETS_PREVIOUS: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

    RUN_MIGRATIONS: flag('false'),
    MIGRATIONS_DIR: z.string().default('./drizzle'),

    // ---- HTTP hardening ----
    /** Comma-separated browser origins allowed by CORS. Empty (default) = CORS disabled. */
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
    /** Number of reverse proxies in front of the API (so req.ip is the real client). 0 = none. */
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),

    // ---- rate limiting (per instance; see tasks.md for the shared Redis store) ----
    RATE_LIMIT_ENABLED: flag('true'),
    RATE_LIMIT_IP_PER_MIN: z.coerce.number().int().positive().default(300),
    RATE_LIMIT_KEY_PER_MIN: z.coerce.number().int().positive().default(600),
    /** Failed authentications allowed per IP, and per API-key prefix, in 15 minutes. */
    AUTH_FAIL_PER_15MIN: z.coerce.number().int().positive().default(20),

    /** Escape hatch for demos only: allows development placeholders when NODE_ENV=production. */
    ALLOW_INSECURE_DEV_SECRETS: flag('false'),
  })
  .superRefine((c, ctx) => {
    if (!c.INTERLACE_ACCESS_TOKEN && !(c.INTERLACE_CLIENT_ID && c.INTERLACE_CLIENT_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['INTERLACE_CLIENT_ID'],
        message: 'set INTERLACE_CLIENT_ID + INTERLACE_CLIENT_SECRET, or INTERLACE_ACCESS_TOKEN',
      });
    }
    if (c.NODE_ENV !== 'production' || c.ALLOW_INSECURE_DEV_SECRETS) return;

    for (const name of findInsecureValues({
      JWT_SECRET: c.JWT_SECRET,
      DATA_ENCRYPTION_KEY: c.DATA_ENCRYPTION_KEY,
      INTERLACE_ACCESS_TOKEN: c.INTERLACE_ACCESS_TOKEN ?? '',
      INTERLACE_CLIENT_SECRET: c.INTERLACE_CLIENT_SECRET ?? '',
      INTERLACE_WEBHOOK_SECRET: c.INTERLACE_WEBHOOK_SECRET ?? '',
    })) {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `${name} holds a development placeholder; refusing to start in production`,
      });
    }
    if (isLocalOrMockUrl(c.INTERLACE_BASE_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['INTERLACE_BASE_URL'],
        message: 'INTERLACE_BASE_URL points at localhost or a mock; refusing to start in production',
      });
    }
  });

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return configSchema.parse(env);
}
