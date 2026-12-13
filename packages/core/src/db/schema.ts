import { sql } from 'drizzle-orm';
import {
  bigint,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { encryptedJson, encryptedText } from './encrypted-json';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** Money columns: bigint minor units. mode 'bigint' => JS bigint, never number. */
const minor = (name: string) => bigint(name, { mode: 'bigint' }).notNull().default(sql`0`);

export const merchantKind = pgEnum('merchant_kind', ['master', 'sub']);
export const kybStatus = pgEnum('kyb_status', ['DRAFT', 'SUBMITTED', 'PASSED', 'REJECTED']);
export const walletStatus = pgEnum('wallet_status', ['PENDING', 'ACTIVE', 'FAILED']);
export const role = pgEnum('role', ['distributor_admin', 'master_admin', 'merchant_operator', 'viewer']);

// ---- tenancy: distributor -> master merchant -> sub-merchant ------------------------

export const distributors = pgTable('distributors', {
  id: id(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const merchants = pgTable(
  'merchants',
  {
    id: id(),
    distributorId: uuid('distributor_id')
      .notNull()
      .references(() => distributors.id),
    /** NULL for master merchants; master merchant id for sub-merchants. */
    parentId: uuid('parent_id'),
    kind: merchantKind('kind').notNull(),
    name: text('name').notNull(),
    /** Account id used on the Interlace side (assigned by the hub in stage 1). */
    interlaceAccountId: uuid('interlace_account_id').notNull().unique().default(sql`gen_random_uuid()`),
    createdAt: createdAt(),
  },
  (t) => [index('merchants_distributor_idx').on(t.distributorId), index('merchants_parent_idx').on(t.parentId)],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    distributorId: uuid('distributor_id')
      .notNull()
      .references(() => distributors.id),
    /** NULL = distributor-wide scope. */
    merchantId: uuid('merchant_id').references(() => merchants.id),
    name: text('name').notNull(),
    role: role('role').notNull(),
    /** Public lookup part of the key; the secret part is only stored as a SHA-256 hash. */
    prefix: text('prefix').notNull().unique(),
    secretHash: text('secret_hash').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('api_keys_distributor_idx').on(t.distributorId)],
);

// ---- KYB -------------------------------------------------------------------------

export const kybCases = pgTable(
  'kyb_cases',
  {
    id: id(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id),
    status: kybStatus('status').notNull().default('DRAFT'),
    /**
     * Company and UBO details are PII. Both are stored AES-256-GCM encrypted (see
     * encryptedJson) and validated against the SDK schemas before submission.
     */
    company: encryptedJson('company'),
    ubo: encryptedJson('ubo'),
    interlaceProfileId: text('interlace_profile_id'),
    decisionReason: text('decision_reason'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('kyb_cases_merchant_uq').on(t.merchantId), index('kyb_cases_status_idx').on(t.status)],
);

/** Append-only audit trail of every state change. */
export const kybEvents = pgTable(
  'kyb_events',
  {
    id: id(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => kybCases.id),
    fromStatus: kybStatus('from_status').notNull(),
    toStatus: kybStatus('to_status').notNull(),
    event: text('event').notNull(),
    actor: text('actor').notNull(),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (t) => [index('kyb_events_case_idx').on(t.caseId)],
);

// ---- wallets ---------------------------------------------------------------------

export const wallets = pgTable(
  'wallets',
  {
    id: id(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id),
    /** Sent to Interlace as referenceId; deterministic per client Idempotency-Key. */
    referenceId: uuid('reference_id').notNull().unique(),
    nickname: text('nickname').notNull(),
    status: walletStatus('status').notNull().default('PENDING'),
    interlaceWalletId: text('interlace_wallet_id'),
    addresses: jsonb('addresses').$type<WalletAddress[]>().notNull().default([]),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('wallets_merchant_idx').on(t.merchantId)],
);

export interface WalletAddress {
  currency: string;
  chain: string;
  address: string;
  selected: boolean;
  status: string;
}

export const walletBalances = pgTable(
  'wallet_balances',
  {
    walletId: uuid('wallet_id')
      .notNull()
      .references(() => wallets.id),
    currency: text('currency').notNull(),
    availableMinor: minor('available_minor'),
    frozenMinor: minor('frozen_minor'),
    pendingMinor: minor('pending_minor'),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.walletId, t.currency] })],
);

// ---- idempotency -------------------------------------------------------------------

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: id(),
    distributorId: uuid('distributor_id')
      .notNull()
      .references(() => distributors.id),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    state: text('state', { enum: ['in_progress', 'completed'] }).notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('idempotency_scope_uq').on(t.distributorId, t.key)],
);

// ---- Interlace integration state ---------------------------------------------------------

/**
 * The one live Interlace token pair per client id. Interlace invalidates every previous access
 * token whenever one process refreshes, so all processes must share this row. Encrypted at rest.
 */
export const interlaceTokens = pgTable('interlace_tokens', {
  clientId: text('client_id').primaryKey(),
  accessToken: encryptedText('access_token').notNull(),
  refreshToken: encryptedText('refresh_token').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
});

/**
 * Inbox of verified webhook deliveries. A row is written (and the delivery acknowledged) BEFORE
 * any processing, so a crash after the 200 cannot lose an event; `(source, event_id)` dedups
 * Interlace's retries. The payload is encrypted because resources can carry PII.
 */
export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: id(),
    source: text('source').notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    resource: encryptedText('resource').notNull(),
    status: text('status', { enum: ['received', 'processed', 'failed'] })
      .notNull()
      .default('received'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [unique('webhook_events_source_event_uq').on(t.source, t.eventId), index('webhook_events_status_idx').on(t.status)],
);
