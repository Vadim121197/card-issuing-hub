# tasks.md — card-issuing-hub development plan

Goal: the full Interlace Gateway flow — master merchant → sub-merchant → KYC/KYB → wallets → Infinity funding → cards → transactions.

Legend: `[x]` done · `[ ]` to do · ⚠️ assumption not confirmed by Interlace documentation (verify in the sandbox).

Interlace information comes from [Distributor API Integration](https://developer.interlace.money/docs/distributor-api-integration). The docs list endpoints only as links, **without HTTP methods or request bodies** — these must be verified in the sandbox. The docs never define the MoR and Gateway modes; they only show up as section labels.

---

## Actors

| Who | Role |
|---|---|
| Distributor | Owns the hub, creates master merchants. `distributor_admin` keys |
| Master merchant | Main merchant: approves sub-merchants, collects fees. `master_admin` keys |
| Sub-merchant | End business: funds its account, issues cards. `merchant_operator` / `viewer` keys |
| Hub | API (NestJS) + worker (BullMQ) + Postgres + Redis |
| Interlace | External system (our mock during development) |

---

## Stage 0 — Foundation (done)

- [x] pnpm monorepo: `apps/api`, `apps/worker`, `apps/interlace-mock`, `packages/interlace-sdk`, `packages/core`
- [x] Tenancy: distributor → master merchant → sub-merchant, isolation (foreign resource = 404)
- [x] RBAC, API keys (SHA-256) + JWT, fail-closed guard
- [x] KYB as a state machine `DRAFT → SUBMITTED → PASSED/REJECTED` (+ `reopen`), `kyb_events` audit table
- [x] Worker: send cases to Interlace, poll the decision, reconcile loop
- [x] CryptoConnect wallet creation through the mock, recovery after a timeout
- [x] `Idempotency-Key` on POST (replay, 422 on body change, 409 on race)
- [x] Money only as `bigint` (minor units), strings in JSON
- [x] Docker Compose, GitHub Actions, README
- [x] Security fix: one-time API keys are no longer persisted in `idempotency_keys` (`@Idempotent({ redactResponse: true })`; a replay answers `409 IDEMPOTENT_RESPONSE_UNAVAILABLE`; covered by a test)
- [x] Security pass 1 (see "Security audit log" below): PII encrypted at rest, no PII in idempotency records, per-instance rate limiting and auth lockout, production refuses dev secrets, `helmet` + closed CORS + body limit
- [ ] Push the code to GitHub and run CI (needs `gh auth login`)
- [ ] Verify what has not been run: `docker compose up --build`, Testcontainers on real Postgres, BullMQ with a real Redis

---

## Stage 1 — Sub-merchant (Gateway) and webhooks

### 1.1 Interlace token
- [x] Store the access/refresh token in the DB (`interlace_tokens`, both tokens encrypted at rest)
- [x] Race-free refresh: in-process single-flight + cross-process Postgres advisory lock (`DbTokenStore.withLock`); a token refreshed by another process is reused
- [x] On error `401003`, drop the cache, re-read the token and retry the request **once** (`InterlaceClient` + `TokenManager.onRejected`)
- [x] Refresh refused (4xx) → full re-authorization; network errors are rethrown, never turned into re-auth
- [x] Tests: parallel requests with an expired token → a single refresh (mock in `oauth` mode that invalidates old tokens, as Interlace does), two managers over one DB store → one refresh
- ⚠️ Unverified against the real API: paths `/open-api/v3/oauth/*` (ToonPay uses `/v3/...`), whether `access-token` needs the signed headers, refresh-token invalidation semantics

### 1.2 Sub-merchant registration through Interlace
- [ ] Sub-merchant state `REGISTERING → REGISTERED → ACTIVE` (column + migration)
- [ ] Call `registeraccount` with `parentAccountId` = the master's account id
- [ ] Store the `accountId` returned by Interlace instead of the locally invented one
- [ ] Deterministic idempotency key towards Interlace (derived from the client key + merchant)
- [ ] A retry after a network error continues the same step, without a duplicate
- [ ] Update the mock: `registeraccount` that validates `parentAccountId`
- ⚠️ Exact `registeraccount` fields and HTTP method

### 1.3 Interlace webhooks
- [x] `POST /webhooks/interlace` (public, fails closed: 503 when no secret is configured)
- [x] Signature check: HMAC-SHA256 over the `resource` string, base64, `Signature` header, constant-time, every configured secret is evaluated (rotation via `INTERLACE_WEBHOOK_SECRETS_PREVIOUS`)
- [x] 401 on missing/invalid signature or unparsable body (an unauthenticated sender learns nothing else), non-v3 events acknowledged and ignored
- [x] **Inbox pattern**: verify → persist in Postgres (`webhook_events`, resource encrypted) → respond 200
- [x] Event deduplication (unique `(source, event_id)`; content hash when the event has no id)
- [x] Failed signatures: per-IP lockout (429) and one ALERT log per 5-minute window after 5 rejections
- [x] Tests: valid, tampered, missing, rotation, non-v3, duplicate, no id, unconfigured, lockout, stored encrypted
- [ ] Inbox processor (worker): read `received` events, route by `eventType` (`KYC.UPDATED`, `CARDHOLDER.*`, `CARD.CREATED`, `CARD_TRANSACTION.*`, `BLOCKCHAIN_TRANSFER.UPDATE`), mark `processed`/`failed`, retry with attempts
- [ ] Event ordering: ignore a stale status event (compare against the entity's current state)
- [ ] The mock sends signed webhooks (for e2e)
- [ ] Alert delivery to a real channel (currently only a log line)
- ⚠️ Unverified: `resource` arrives as a JSON string (we verify over exactly that string), the secret is the client secret, the event id field name

---

## Stage 2 — Sub-merchant verification

### 2.1 Extended KYB states
- [ ] Add states: `NEEDS_INFO` (Interlace `REQUEST`), `SUPPORT` (`AWAIT_ADDITIONAL` / `CHECK_ADDITIONAL`); `REJECTED` only for `CANCELED` / `BLACKLISTED`
- [ ] Update the transition table and `eventForInterlaceStatus`
- [ ] Allowed transitions: `NEEDS_INFO` / `REJECTED → DRAFT` (reopen)
- [ ] Migration for the `kyb_status` enum, update state machine tests

### 2.2 Submission and decision
- [ ] ⚠️ Decide the call: `submitaccountkyc` (Gateway) or `submitaccountkyb`; company/UBO fields
- [ ] Receive the decision via the `KYC.UPDATED` webhook (primary path)
- [ ] Worker polling as a safety net, rate-limited per case (a Redis `SET NX` claim slot; without Redis, just run)
- [ ] Repair of stuck cases: ask Interlace for the real state and bring the local one in line; safe to repeat
- [ ] Classify rejection reasons (submission limit / duplicate identity / profile mismatch / unusable documents / address field) → decide what to clear

### 2.3 Approval by the master merchant
- [ ] ⚠️ Find out how approval works in the Interlace API ("MM reviews and approves")
- [ ] Temporarily: a separate `APPROVED_BY_MASTER` step in the hub, `master_admin` only
- [ ] After approval, wait for the automatic creation of wallets and the Infinity account, then sub → `ACTIVE`

---

## Stage 3 — Wallets and Infinity funding

### 3.1 Wallets
- [ ] Sync the sub-merchant's wallets once `ACTIVE` (`cryptoconnect-list-wallets`); master wallets are provisioned by default
- [ ] `POST /merchants/:id/wallets/addresses` — new address for a chain (`cryptoconnect-creation-wallet-address`), idempotent
- [ ] Store wallets, addresses and balances (`bigint`)
- [ ] Mock: list wallets, create address

### 3.2 Deposits
- [ ] Handle `BLOCKCHAIN_TRANSFER.UPDATE`: credit only the final status, ignore intermediate ones
- [ ] Risk hold: do not credit automatically, notify a human
- [ ] Never credit twice (credited flag in the deposits table)
- [ ] Drop dust (address-poisoning): minimum credited amount
- [ ] Deposit history (`deposits` table)

### 3.3 Infinity funding
- [ ] Internal transfer wallet → Infinity (`create-transfer-internal`, type `2 → 0`)
- [ ] Idempotency key derived from the step and the deposit (not random)
- [ ] Optional: fee transfer to the master (`create-transfer-external`, `2 → 2`)
- [ ] Optional: USD from the sub-merchant's Infinity to the master's Infinity (`0 → 0`)
- [ ] Do not lose a transfer on failure: `sweep_tasks` table + worker with retries
- [ ] Mock: transfers, Infinity balances (USD, `bigint`)
- [ ] Tests: a retry does not double the money; a failure between steps recovers

---

## Stage 4 — Cards

### 4.1 BIN and cardholder
- [ ] BIN list from the API (`getcardbins`), cached; no hard-coded constant
- [ ] Create a cardholder (`createcardholder`): look for an existing one for the BIN first, never create a second while one is `PENDING`
- [ ] ⚠️ Whether a `PASSED` KYB profile is required before the cardholder for Gateway (for MoR business use it is)
- [ ] `CARDHOLDER.CREATED/UPDATED` webhooks: `PENDING` / `ACTIVE` / `INACTIVE`

### 4.2 Prepaid cards
- [ ] Create a prepaid card (`createprepaidcard`), idempotent via `referenceId`
- [ ] Top up and withdraw (`cardtransferin` / `cardtransferout`) against Infinity
- [ ] Freeze / unfreeze
- [ ] `CARD.CREATED` webhook

### 4.3 Budget cards (where we differ from ToonPay)
- [ ] Create a budget (`budget`), cards under a budget (`createbudgetcard`)
- [ ] Increase and decrease a budget (`addbudget` / `subbudget`)
- [ ] Shared balance: debit under a row lock (`SELECT … FOR UPDATE`), no races
- [ ] Exhausted budget → all its cards stop (reflect it in state)
- [ ] Batch card creation

### 4.4 Limits
- [ ] Per-card velocity control (`setcardvelocitycontrol`)
- [ ] Tests: limits, races on concurrent budget debits

---

## Stage 5 — Card transactions

- [ ] `CARD_TRANSACTION.CREATED/UPDATED` webhooks: signature check, storage
- [ ] Idempotent handling: a replayed event does not create a duplicate
- [ ] Transaction statuses and decline reasons (insufficient funds, etc.)
- [ ] `GET /merchants/:id/cards/:cardId/transactions` with pagination and tenant isolation
- [ ] Daily reconciliation: transactions in `Pending` for over a day → ask Interlace, fix them or drop replaced authorisations
- [ ] Dry-run mode and a report for the reconciliation
- [ ] Amounts only as `bigint`

---

## Stage 6 — Security hardening and webhook reliability

Threat model: assets are API keys, Interlace credentials/tokens, money movements and KYC PII; actors are other tenants, forged or replayed webhooks, leaked credentials and our own failures (downtime, lost queue).

### 6.1 Webhook authenticity and trust
- [ ] Never trust a webhook for money: before crediting a deposit, re-read the transfer from Interlace (GET) and take amount and status from that response; the webhook is only a trigger
- [ ] Strictly map `accountId → merchant`; an unknown account goes to a quarantine table and an alert, not a 500
- [ ] Replay protection on our side: unique event id, **monotonic states** (a final state is never rolled back; compare status rank), idempotent handlers
- [ ] Webhook secret rotation: accept the current and the previous secret during a rotation window
- [ ] Endpoint hardening: body size limit, rate limit, constant-time compare, fast path (verify → persist → 200)
- [ ] ⚠️ IP allowlist, only if Interlace publishes its source addresses

### 6.2 Webhook loss and recovery
- [ ] Out-of-order tolerance: handlers compare status rank and never regress; deposits are credited only on the final status
- [ ] Reconciliation (pull) job per domain, each with a watermark/cursor:
  - [ ] KYB/KYC cases stuck in `SUBMITTED` longer than N minutes (exists; add cursor + rate limit)
  - [ ] Deposits: list Interlace transfers since the last seen cursor
  - [ ] Card transactions stuck in `Pending` for over a day
  - [ ] Cardholders stuck in `PENDING`
- [ ] Money is derived from the authoritative pull; the webhook only speeds it up
- [ ] Dead-letter table for events that failed after N attempts + a **replay tool** that re-runs events from the inbox (for fixing handler bugs)
- [ ] Redis loss: the queue is rebuilt from Postgres (reconcile re-enqueues work); verify with a test
- [ ] Silence detection: metrics and alerts for time since the last webhook, cases older than threshold, unmatched events, dead-letter size
- [ ] Retention policy for raw events (they may contain PII)
- ⚠️ Interlace's webhook retry policy and whether the signature carries a timestamp or sequence number

### 6.3 Credentials and secrets
- [ ] Encrypt Interlace access/refresh tokens at rest; client secret and webhook secret in a secret manager, never in logs
- [ ] API keys: rate limit and brute-force lockout, optional expiry, rotation flow, `last_used_at` surfaced to admins
- [ ] JWT: key-version (`kid`) check or shorter TTL so a revoked key stops working sooner; HS256 secret rotation through `kid`
- [ ] Audit log for key creation, revocation and role grants

### 6.4 Tenant isolation and money integrity
- [ ] Postgres Row-Level Security as defence in depth on tenant tables
- [ ] A cross-tenant test for **every** endpoint (automated from the route list)
- [ ] Double-entry ledger, `CHECK` constraints for non-negative balances, transfer state machine with the `sweep_tasks` table
- [ ] Reconcile local balances with Interlace balances and alert on drift
- [ ] Limits and dual approval for large transfers

### 6.5 PII and infrastructure
- [ ] Do not store KYC document images; keep only Interlace file ids
- [ ] Field-level AES-256-GCM encryption for sensitive fields (SSN, national id), key from a secret manager
- [ ] Retention and deletion policy (GDPR vs audit trail), access log for PII reads
- [ ] Log scrubbing for PII and credentials (extend pino redaction)
- [ ] The mock server must never be deployed outside dev/test
- [ ] CI: dependency audit, secret scanning, pinned base images
- ⚠️ Required compliance level (PCI, GDPR, local rules) — decides encryption and retention

---

## Stage 7 — Custom authentication for people (no third-party auth SaaS)

Machines keep API keys + JWT. People (merchant staff, optionally end users) get their own login. Both resolve to the same `Principal` (`distributorId`, `merchantId`, `role`), so RBAC and tenant isolation stay unchanged. Built as an `auth` module inside `apps/api` with its own tables and signing keys, so it can be extracted later.

Rule: no home-made cryptography — password hashing, WebAuthn, TOTP and JWT come from vetted libraries (`@node-rs/argon2`, `@simplewebauthn/server`, `otplib`, `jose`).

### 7.1 Schema and users
- [ ] Tables: `auth_users`, `credentials` (passkey / password), `totp_secrets` (encrypted), `recovery_codes` (hashed), `sessions`, `refresh_tokens` (hashed, `family_id`), `email_otp_challenges`, `email_tokens`, `identities` (social), `invitations`, `auth_events`
- [ ] A user belongs to a merchant and has a role; `distributor_admin` humans are distributor-scoped
- [ ] Email normalisation (trim, lowercase, unicode), unique per distributor

### 7.2 Tokens and sessions
- [ ] Access token: JWT signed with **EdDSA (Ed25519)**, `kid`, 5–15 min; public `/.well-known/jwks.json`; key rotation with an overlap window
- [ ] Refresh token: opaque random value, only its hash is stored, **rotated on every use**
- [ ] Reuse detection: a replayed old refresh token revokes the whole token family
- [ ] Per-device sessions: list and revoke; revocation takes effect immediately (session id checked)
- [ ] Transport: web = `httpOnly` + `Secure` + `SameSite=Strict` refresh cookie and in-memory access token; mobile = refresh token in secure storage with Bearer
- [ ] Machine API keys/JWT keep working; unify both into one `Principal` guard

### 7.3 Email one-time code (temporary code by email)
- [ ] `POST /auth/otp/request { email, purpose }` always answers `202` with the same body, whether or not the account exists (no account enumeration)
- [ ] `POST /auth/otp/verify { challengeId, code }` → session, or "MFA required" when the account has a stronger factor enabled
- [ ] Purposes: `login`, `verify_email`, `password_reset`; each challenge is bound to its purpose
- [ ] Code: 6 digits from a CSPRNG (`crypto.randomInt`), TTL 10 min, **single use**
- [ ] Storage: never the plain code. Store `HMAC-SHA256(pepper, challengeId || code)`; the pepper lives in a secret manager, not in the DB (a 6-digit code hashed with a plain hash is brute-forceable offline if the DB leaks)
- [ ] Compare in constant time; the code is bound to the `challengeId`, so a code cannot be tried against another challenge
- [ ] Attempt limit: 5 wrong tries invalidate the challenge
- [ ] Resend cooldown 60 s; at most N challenges per email and per IP per hour; a new challenge invalidates the previous one
- [ ] Email delivery through a provider-agnostic `Mailer` port (SMTP / SES / Postmark adapters); sending is a BullMQ job with retries so a provider outage does not fail the request or lose the email
- [ ] Email content: the code, validity period, "ignore this if you did not request it"; no account details, no clickable login links by default
- [ ] Dev/test: Mailpit service in docker-compose and an in-memory capture mailer for tests
- [ ] Policy: email code is a valid primary login and a fine factor for verification and reset, but **not** a step-up factor for high-risk actions (an email-account takeover would defeat it)
- [ ] Tests: expiry, single use, wrong-code lockout, resend cooldown, enumeration (identical responses and similar timing), purpose mismatch, replay, concurrent verify of the same code

### 7.4 Passkeys, passwords, TOTP
- [ ] Passkeys (WebAuthn): registration and assertion, challenge stored server-side, origin/RP-id checks, sign-counter checks
- [ ] Password fallback: Argon2id with tuned parameters, minimum length rather than complexity rules, optional breached-password check
- [ ] TOTP second factor with one-time recovery codes (hashed)
- [ ] Password reset through an emailed single-use token (hashed, short TTL) or an email code

### 7.5 Abuse protection and audit
- [ ] Rate limits and progressive lockout on login, OTP request/verify and reset, per IP **and** per account
- [ ] Step-up authentication (passkey or TOTP) before sensitive actions: create API key, change roles, large transfers, reveal card data
- [ ] `auth_events` audit log: logins, failures, factor changes, session revocations
- [ ] Negative security tests: forged and expired tokens, wrong `kid`/algorithm, refresh replay, brute force


### 7.6 Social login (Google, Apple; others later)

We act as an OpenID Connect **relying party** ourselves; Google/Apple are only identity providers, not an auth platform we depend on for sessions. Sessions, tokens, RBAC and tenancy stay ours (7.2).

- [ ] Library: `openid-client` + `jose` (vetted); no hand-written OIDC
- [ ] Flow: Authorization Code + **PKCE**, with `state` (CSRF) and `nonce`; state and PKCE verifier stored server-side, single use, TTL 10 min
- [ ] `GET /auth/social/:provider/start` → redirect; `GET|POST /auth/social/:provider/callback` → exchange code, then issue our own session
- [ ] ID token validation against the provider JWKS: signature, `iss`, `aud`, `exp`, `nonce`; require `email_verified = true` (Apple may send it as the string `"true"`)
- [ ] Redirect URIs: exact-match allowlist, no wildcards, no open redirects after login (validate `returnTo`)
- [ ] Google: standard OIDC; Apple: `response_mode=form_post`, the client secret is a short-lived **ES256 JWT signed with our `.p8` key** (generate and rotate automatically, well under the 6-month limit), the user's name arrives only on the first login (persist it then), email may be a private-relay address
- [ ] Native/mobile: `POST /auth/social/:provider/token` accepts an ID token from the native SDK and verifies it against the allowed native client ids (`aud`)
- [ ] Table `identities(provider, provider_sub, user_id, email_at_link, created_at)`; **identity key is `(provider, sub)`, never the email**
- [ ] **Account-linking policy (anti account-takeover):**
  - an existing `(provider, sub)` → log in
  - same email as an existing user → link automatically **only if** the provider asserts `email_verified` **and** the existing account's email is verified; otherwise require signing in to the existing account first and confirming the link
  - never link on an unverified or provider-controlled-only email
  - unlinking is refused if it would leave no login method
- [ ] **Tenant resolution:** a social login cannot tell us which merchant a person belongs to, so staff accounts are **invite-only** (`invitations` table: single-use token bound to merchant + role + email). No open self-registration into a tenant
- [ ] Social login counts as a primary factor only; step-up (passkey/TOTP) is still required for sensitive actions
- [ ] Provider outage or revoked access must never lock a user out: other login methods stay available
- [ ] Audit events for link, unlink, login; rate limit callbacks
- [ ] Tests (mock OIDC provider with a local JWKS): bad `state`, bad `nonce`, wrong `aud`, expired token, unverified email, existing-email takeover attempt, replayed code, unlink-last-method
- [ ] Later providers: GitHub (OAuth2 only; fetch the verified primary email from the API), Microsoft

---

---

## Security audit log

First audit pass over the code written so far. Automated checks: `pnpm audit --prod` (needs `--registry=https://registry.npmjs.org`; the default registry in this environment is plain `http` and answers 426) found no known vulnerabilities; a scan of tracked files found no hard-coded secrets (only the documented development placeholders).

### Fixed in pass 1 (done, with tests)
- [x] **KYB company/UBO were plaintext `jsonb`.** Now AES-256-GCM encrypted at rest, transparently through the schema layer (`encryptedJson`). The column name is authenticated as AAD, tampering and column swaps fail, key rotation is supported through `DATA_ENCRYPTION_KEYS_PREVIOUS` (migration `0001` changes the columns to `text`). The API and the worker need the same key. No backfill is included because nothing is deployed yet; **if rows already exist, a backfill job must encrypt them before this migration is applied** (reads fail closed on non-encrypted values)
- [x] **PII copied into `idempotency_keys.response_body`.** The idempotent KYB endpoints (`submit`, `reopen`) now return a summary without company/UBO
- [x] **No rate limiting.** Per-IP budget, per-principal budget, and lockout after repeated failed authentications (per IP and per API-key prefix), shared with `/auth/token`; `429` with `Retry-After`. A JWT can no longer mint another JWT
- [x] **Development secrets could reach production.** `NODE_ENV=production` now refuses placeholder `JWT_SECRET` / `DATA_ENCRYPTION_KEY` / `INTERLACE_ACCESS_TOKEN` and a localhost or mock `INTERLACE_BASE_URL` (API and worker). Escape hatch for demos: `ALLOW_INSECURE_DEV_SECRETS=true` (used by `docker-compose.yml`)
- [x] **Missing HTTP hardening.** `helmet` headers, CORS closed unless `CORS_ORIGINS` is set, 100 kB JSON body limit, `TRUST_PROXY` for correct client IPs behind a reverse proxy

### Not fixed yet (recorded, ordered by priority)
- [ ] **Rate limits are per instance.** With several replicas the effective limit is multiplied and a lockout is not shared. Add a Redis-backed `RateLimiter` (the interface is already async); needs an integration test against a real Redis (none was available when this was written)
- [ ] **JWT: HS256 shared secret and revocation lag.** A revoked API key keeps working until its JWT expires (`JWT_TTL_SECONDS`). Move to EdDSA with `kid` + JWKS and a session check (Stage 7.2)
- [ ] **Migrations run at API start (`RUN_MIGRATIONS`).** Several replicas starting together can race. Run migrations as a separate one-shot step/job and set `RUN_MIGRATIONS=false` for the API
- [ ] **The mock Interlace server must never run in production.** It has no real authentication model. Make the mock refuse to start when `NODE_ENV=production` (the Docker image sets that), or ship it as a separate dev-only image
- [ ] **Encryption key management.** The data key is an environment variable. Move it (and the Interlace credentials) to a secret manager / KMS, document and rehearse rotation, add a re-encryption job using `FieldCipher.needsRotation`
- [ ] **No backfill job** for existing plaintext KYB rows (only needed if data exists before this change is deployed)
- [ ] **Other stored PII**: wallet addresses and idempotent wallet/merchant responses are not secret, but review every new idempotent endpoint with the question "does this response contain PII or a secret?" (checklist item for PRs)
- [ ] **API-key lifecycle**: expiry, rotation, revocation endpoint and an audit trail for key creation (also in 6.3)
- [ ] **Request-ID propagation and structured audit events** for security-relevant actions (login failures, key creation, role grants)
- [ ] **Tenant-isolation tests for every route** generated from the route list (also in 6.4), plus Postgres Row-Level Security as defence in depth
- [ ] **CI security checks**: `gitleaks` (secrets), `semgrep` (Node/TS rules), dependency audit with an https registry, pinned base-image digests, SBOM
- [ ] **Docker/Kubernetes hardening**: read-only root filesystem, dropped capabilities, resource limits, network policies, no secrets in images or compose files
- [ ] **Logging review**: confirm no PII or credentials in logs end to end (pino redaction covers `authorization` and `x-api-key` only)
- [ ] **Independent human review** of every code path that moves money, before any real-money use. This audit is a first pass, not a certification; it did not cover Interlace's side, deployment infrastructure or real provider behaviour

---

## Cross-cutting requirements (apply to every stage)

- **Idempotency:** `Idempotency-Key` on every POST; towards Interlace, a deterministic key derived from the step (never generated per call)
- **Money:** `bigint` and minor units, rounding forbidden, strings in JSON
- **Webhooks:** signature, raw body, respond 200 only after safely persisting
- **Self-healing:** webhooks can be lost → bring the state machine in line with Interlace by polling
- **Tenant isolation:** a foreign resource is a 404
- **Audit:** every status transition goes to an append-only table
- **Interlace errors:** network and 5xx — retry with backoff; permanent 4xx — record the reason
- **Logging:** no PII (documents, SSN, ids), mask keys and tokens
- **Tests:** every feature ships with tests (Vitest + Testcontainers); the mock grows together with the SDK

---

## Open questions (need the sandbox or an answer from Interlace)

1. KYC or KYB for a Gateway sub-merchant, and the exact fields
2. How "master approves" works through the API
3. Real HTTP methods, request bodies and response formats (the docs give only links)
4. `registeraccount` fields and response
5. Whether each BIN needs its own cardholder; whether several cards can share one
6. Webhook format for KYB / budgets (ToonPay has only consumer ones)
7. Whether the sandbox provides the full set of webhooks for e2e
8. Whether MoR and Gateway can be mixed across sub-merchants
9. Interlace webhook retry policy (how many times, how long); does the signature include a timestamp or sequence number
10. Does Interlace publish webhook source IPs
11. Required compliance level (PCI / GDPR / local) — drives PII encryption and retention

Open questions for our own auth (decisions for the team, not for Interlace):

12. Who the "people" are: merchant staff only, or also end card-holders
13. Is MFA mandatory for everyone, or only for admins and sensitive actions
14. Email provider (SES / Postmark / own SMTP) and email language(s)
15. Client types: web dashboard with cookies, mobile app, or both
16. Which social providers at launch (Google, Apple, others); Apple needs a paid Apple Developer account
17. Signup policy: invite-only for staff (recommended) or open signup for end users
18. Linking policy when a social email matches an existing account (recommended: auto-link only if both emails are verified)

---

## Execution order

1. Stage 1 (token, sub-merchant registration, webhooks)
2. Stage 2 (extended KYB, master approval)
3. Stage 3 (wallets, deposits, Infinity)
4. Stage 4 (BIN, cardholder, prepaid → budget → limits)
5. Stage 5 (transactions, reconciliation)
6. Stage 6 (security hardening) — items 6.1 and 6.2 are built together with Stage 1.3 (inbox, dedup) and each reconciliation job as its domain appears; the rest comes before any real-money use
7. Stage 7 (custom authentication for people) — independent of Interlace, so it can run in parallel with Stages 1–3; email one-time codes (7.3) ship together with the `Mailer` port and the BullMQ send job

First, resolve open questions 1–4 in the sandbox, because the shape of the data in stages 1–2 depends on them.
