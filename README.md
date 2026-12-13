# card-issuing-hub

A multi-tenant hub for integrating with the [Interlace Distributor API](https://developer.interlace.money/docs/distributor-api-integration).
**Stage 1** delivers: tenancy (distributor → master merchant → sub-merchant), RBAC with API keys + JWT,
KYB onboarding as a state machine, CryptoConnect wallet creation (against a mock Interlace server) and
`Idempotency-Key` on every state-changing `POST`.

## Contents

- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Domain model and tenancy](#domain-model-and-tenancy)
- [Authentication and RBAC](#authentication-and-rbac)
- [KYB state machine](#kyb-state-machine)
- [Idempotency](#idempotency)
- [Money](#money)
- [Wallet creation flow](#wallet-creation-flow)
- [Interlace integration notes](#interlace-integration-notes)
- [Testing](#testing)
- [Design decisions and known limitations](#design-decisions-and-known-limitations)
- [Roadmap](#roadmap)

## Architecture

```mermaid
flowchart LR
  client([Client / back-office]) -->|x-api-key or Bearer JWT<br/>Idempotency-Key| api

  subgraph hub [card-issuing-hub]
    api["apps/api<br/>NestJS · RBAC · idempotency"]
    worker["apps/worker<br/>BullMQ · KYB sync"]
    core["packages/core<br/>Drizzle schema · KYB state machine · queue contracts"]
    sdk["packages/interlace-sdk<br/>typed client · Zod · money"]
  end

  pg[(PostgreSQL)]
  redis[(Redis)]
  mock["apps/interlace-mock<br/>Fastify"]
  interlace[(Interlace<br/>sandbox / prod)]

  api --> pg
  worker --> pg
  api -- enqueue sync-case --> redis
  redis --> worker
  api -- create wallet --> sdk
  worker -- submit/poll KYB --> sdk
  sdk -.dev/test.-> mock
  sdk -.real.-> interlace
  api --- core
  worker --- core
```

**Responsibilities**

| Component | Does | Does not |
|---|---|---|
| `apps/api` | Authn/authz, tenant isolation, KYB draft/submit, wallet creation, idempotency | Talk to Interlace for KYB (the worker does) |
| `apps/worker` | Sends SUBMITTED KYB cases to Interlace, polls decisions, applies them via the state machine | Serve HTTP |
| `apps/interlace-mock` | Deterministic stand-in for Interlace (KYB, wallets, token endpoint) | Persist anything (in-memory) |
| `packages/interlace-sdk` | Typed Interlace client, Zod contracts, error taxonomy, decimal ⇄ bigint conversion | Know about our database or tenants |
| `packages/core` | Drizzle schema + migrations, KYB state machine and its single write path, queue contracts | Contain HTTP or Nest code |

`packages/core` is not in the original brief; it exists because the API and the worker must share the
schema and, above all, the **one** function that is allowed to change a KYB status. Duplicating it would
be a bug waiting to happen.

### Why the worker owns KYB sync

`POST /merchants/:id/kyb/submit` only performs `DRAFT → SUBMITTED` in a single DB transaction (and
best-effort enqueues a job). It never calls Interlace inline. A repeatable `reconcile` job in the worker
scans for `SUBMITTED` cases every few seconds and enqueues `sync-case` jobs (deduplicated by job id).
Consequences:

- Interlace being slow or down never fails the user's request and never leaves a half-applied state.
- If Redis is unavailable at submit time, nothing is lost; reconcile still finds the case.
- `syncKybCase` is idempotent: submit if no `profileId` yet, otherwise read the decision. A `409` on
  submit (our earlier attempt may have succeeded with an unknown outcome) falls through to reading the
  result. Retryable errors (network/5xx/429) are re-thrown so BullMQ retries with exponential backoff;
  permanent 4xx errors reject the case with the reason recorded.

## Repository layout

```
apps/
  api/              NestJS HTTP API              (tsup → dist/main.cjs)
  worker/           BullMQ consumer              (tsup → dist/main.cjs)
  interlace-mock/   Fastify mock of Interlace    (tsup → dist/main.cjs)
packages/
  interlace-sdk/    typed client, Zod schemas, money helpers
  core/             Drizzle schema + migrations (./drizzle), KYB state machine, queue contracts
```

Workspace packages are consumed as TypeScript source ("just-in-time" packages) and bundled into each app
by tsup, so there is no separate build step per package.

## Quick start

Requirements: Node 22 (`.nvmrc`), pnpm 10, Docker.

```bash
pnpm install
cp .env.example .env            # optional; compose has working defaults
docker compose up --build       # postgres, redis, mock, api (migrates on boot), worker
```

Create the first distributor and its admin key (there is deliberately no public endpoint for this: the
root of trust is whoever can reach the database):

```bash
DATABASE_URL=postgres://hub:hub@localhost:5432/hub pnpm bootstrap "Acme Distribution"
# → { "distributorId": "...", "apiKey": "chk_<prefix>_<secret>" }   (shown once)
```

Walk the whole flow:

```bash
KEY=chk_...
api() { curl -s -H "x-api-key: $KEY" -H 'content-type: application/json' "$@"; }

# 1. tenants
MASTER=$(api -H "Idempotency-Key: $(uuidgen)" -d '{"name":"Acme Master"}' localhost:3000/master-merchants | jq -r .id)
SUB=$(api -H "Idempotency-Key: $(uuidgen)" -d '{"name":"Acme Sub"}' localhost:3000/master-merchants/$MASTER/sub-merchants | jq -r .id)

# 2. KYB (company names containing "reject"/"request" make the mock decline)
api -X PUT -d '{
  "company": {"companyName":"Acme Ltd","industry":"522320","registrationCountry":"GB","registrationNumber":"12345678","website":"https://acme.example"},
  "ubo": {"uboFirstName":"Ada","uboLastName":"Lovelace","uboGender":"F","uboCountryCode":"GB","uboIdType":"PASSPORT","uboIdNumber":"X123","uboDob":"1990-01-01"}
}' localhost:3000/merchants/$SUB/kyb
api -X POST -H "Idempotency-Key: $(uuidgen)" localhost:3000/merchants/$SUB/kyb/submit   # → SUBMITTED
sleep 10; api localhost:3000/merchants/$SUB/kyb                                        # → PASSED (worker)

# 3. wallet
api -X POST -H "Idempotency-Key: $(uuidgen)" -d '{"nickname":"treasury"}' localhost:3000/merchants/$SUB/wallets
```

OpenAPI 3.1: `GET /openapi.json` (generated from the same Zod schemas that validate requests).

Local development without containers for the apps: `pnpm dev:infra` (Postgres + Redis only), then
`pnpm --filter @hub/api dev`, `... @hub/worker dev`, `... @hub/interlace-mock dev` with the variables from
`.env.example`.

## Domain model and tenancy

```
distributor ─┬─ master merchant ─┬─ sub-merchant
             │                   └─ sub-merchant
             └─ master merchant ─── sub-merchant
```

- Every row hangs off a `distributor_id`; all lookups are scoped by it.
- `merchants.kind` is `master` or `sub`; subs point at their master via `parent_id` (depth is exactly 2).
- Each merchant gets an `interlace_account_id` (UUID) used as the Interlace `accountId`.
- **Isolation rule** (`canAccessMerchant`): a distributor-scoped principal sees its whole distributor, a
  master-scoped one sees that master and its subs, a sub-scoped one sees only itself. Anything outside
  the subtree is answered with **404, not 403**, so identifiers of other tenants cannot be probed.

## Authentication and RBAC

Two credentials, one principal `{ keyId, distributorId, merchantId | null, role }`:

| Credential | How | Notes |
|---|---|---|
| API key | `x-api-key: chk_<12 hex prefix>_<secret>` | Only the SHA-256 of the secret is stored; compared in constant time; revocable (`revoked_at`) |
| JWT | `POST /auth/token` with an API key → `Authorization: Bearer …` | HS256, 15 min default. Stateless: revoking a key stops *new* tokens at once, existing ones live until expiry |

The guard is **fail-closed**: a route must either be `@Public()` or declare `@RequirePermissions(...)`; a
route that declares nothing is rejected.

| Role | Scope | Permissions |
|---|---|---|
| `distributor_admin` | distributor | everything, incl. `master:create` |
| `master_admin` | master merchant | `sub:create`, `apikey:manage`, KYB and wallet read/write, `merchant:read` |
| `merchant_operator` | master or sub | `merchant:read`, `kyb:submit`, `kyb:read`, `wallet:create`, `wallet:read` |
| `viewer` | any | `merchant:read`, `kyb:read`, `wallet:read` |

Keys cannot mint a role stronger than the caller's own, `distributor_admin` keys are only created by the
bootstrap script, and `master_admin` is only grantable on a master merchant.

## KYB state machine

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> SUBMITTED: submit
  SUBMITTED --> PASSED: approve
  SUBMITTED --> REJECTED: reject
  REJECTED --> DRAFT: reopen
  PASSED --> [*]
```

- Defined in `packages/core/src/kyb/state-machine.ts` as a pure transition table; illegal events throw
  `InvalidKybTransitionError` (HTTP 409 `KYB_INVALID_STATE`).
- `transitionKybCase` is the **only** write path: it takes a row lock (`SELECT … FOR UPDATE`), validates
  the transition, updates the case and appends a row to the append-only `kyb_events` audit table, all in
  one transaction. API and worker both use it.
- `reopen` (`REJECTED → DRAFT`) is an addition to the brief's `DRAFT → SUBMITTED → PASSED/REJECTED`:
  Interlace requires (re)submission after a negative result, so `REJECTED` must not be a dead end.
- Interlace → hub mapping: `PASSED → approve`; `CANCELED` and `REQUEST → reject` (with the reason);
  `PENDING →` no transition.
- Data is editable only in `DRAFT`. Wallet creation requires the merchant's case to be `PASSED`.

## Idempotency

Every state-changing `POST` (`/master-merchants`, `/…/sub-merchants`, `/…/api-keys`, `/…/kyb/submit`,
`/…/kyb/reopen`, `/…/wallets`) requires an `Idempotency-Key` header (1–255 printable ASCII chars).
Scope is `(distributor, key)`; the request fingerprint is `SHA-256(method, path, principal merchant scope, body)`.

| Situation | Result |
|---|---|
| First request | Executes; response is stored |
| Same key, same request | Stored response replayed, header `Idempotent-Replayed: true` |
| Same key, different request | `422 IDEMPOTENCY_KEY_REUSED` |
| Same key while the first is still running | `409 IDEMPOTENCY_IN_PROGRESS` (an abandoned lock is taken over after 60 s) |
| First request failed | Nothing is stored; retrying with the same key runs it again |
| Response carries a one-time secret (new API key) | The body is **never stored**; a replay answers `409 IDEMPOTENT_RESPONSE_UNAVAILABLE` |

Idempotency is enforced by a unique constraint plus an atomic `INSERT … ON CONFLICT DO NOTHING`, so
concurrent duplicates cannot both execute. `PUT /merchants/:id/kyb` is naturally idempotent and does not
need the header.

## Money

- **All amounts are `bigint` minor units** in code and `bigint` columns in Postgres
  (`wallet_balances.available_minor | frozen_minor | pending_minor`; Drizzle `mode: 'bigint'`).
- Interlace sends decimal **strings**; the SDK converts them at the boundary
  (`parseDecimalToMinor`) and **refuses to round** — a value with more fractional digits than the
  currency supports is an error, never a silent truncation.
- HTTP responses expose minor units as **decimal strings** (`"availableMinor": "1250000"`), because JSON
  numbers cannot carry a bigint safely.
- Precision per currency is a hub storage decision (`USD 2, USDT/USDC/WUSD 6, BTC 8, ETH 18`), kept in
  one table in `packages/interlace-sdk/src/money.ts`.
- No `number` or `float` touches a monetary value anywhere.

## Wallet creation flow

`POST /merchants/:id/wallets { nickname }`:

1. Authorise and check tenant scope; require KYB `PASSED` (`409 KYB_NOT_PASSED` otherwise).
2. `referenceId = uuid(sha256(distributor, merchant, client Idempotency-Key))` — deterministic.
3. Insert the local wallet row `PENDING` (`ON CONFLICT DO NOTHING` on `reference_id`).
4. Call Interlace `POST /open-api/v3/cryptoconnect/wallets` with the same `referenceId` and an
   `Idempotency-Key` equal to it.
5. In one transaction: row → `ACTIVE`, store addresses, insert balances (bigint).

If step 4 times out the row becomes `FAILED` (`504 INTERLACE_UNAVAILABLE`). Because the client's retry
derives the **same** `referenceId`, it resumes the same row and Interlace dedupes the call, so no
orphaned or duplicate wallets are created. Interlace rejections map to `502 INTERLACE_ERROR`.

## Interlace integration notes

Built from the public docs (distributor guide, *Generate an access token*, *Submit account KYB*,
*Create a wallet*). What is implemented against the real contract:

- `x-access-token` API-key header; response envelope `{ code, message, data }` with success code `"000000"`.
- `POST /open-api/v3/accounts/{accountId}/kyb` (`lite_kyb`, company + UBO fields and enums as documented).
- `POST /open-api/v3/cryptoconnect/wallets` with `referenceId`, `accountId`, `nickname`, `Idempotency-Key`.
- `POST /open-api/v3/oauth/access-token` request signing (`X-Timestamp`, Base64 HMAC-SHA256 of
  `clientId=…&code=…`) — implemented in the SDK (`requestAccessToken`); stage 1 itself uses a static key.

**Assumptions to verify against the sandbox before production** (marked in code):

1. **Reading a KYB result**: the exact path of *Get KYB verification result* was not confirmed; the SDK
   and mock use `GET /open-api/v3/accounts/{accountId}/kyb`. One method to change: `getAccountKyb`.
2. **Account registration**: the hub assigns `accountId` itself in stage 1. The real flow registers
   accounts via *Register an Account* (`parentAccountId`) — not implemented yet.
3. Whether a failed KYB response carries a reason field (the mock returns `reason`).
4. Currency precision for crypto assets (see [Money](#money)).

**Mock behaviour** (`apps/interlace-mock`): KYB stays `PENDING` for `MOCK_KYB_DELAY_MS` and then resolves by
company name — contains `reject` → `CANCELED`, contains `request` → `REQUEST`, otherwise `PASSED`. It also
enforces unique `registrationNumber` (409), refuses wallets for accounts without a `PASSED` KYB (403),
and dedupes wallet creation by `Idempotency-Key` and `referenceId`. A contract test runs the real SDK
against it.

## Testing

```bash
pnpm typecheck
pnpm test          # Vitest; integration tests start Postgres via Testcontainers (needs Docker)
```

| Suite | What it proves |
|---|---|
| `interlace-sdk` | decimal ⇄ bigint conversion, no silent rounding |
| `interlace-mock` | SDK ⇄ mock contract: auth, KYB lifecycle, duplicate registration, wallet idempotency, token signing, network errors |
| `core` | the exact set of legal KYB transitions; field encryption (round trip, tamper, rotation); dev-secret detection |
| `worker` (Postgres) | submit/poll/approve/reject, pending → resolved, idempotent repeats, retryable errors leave the case untouched, audit trail |
| `api` (Postgres + mock) | authn, tenant isolation, RBAC and privilege escalation, idempotency (replay, mismatch, failure retry, concurrent race), KYB lifecycle, wallet creation incl. timeout-then-resume, bigint storage, error shape; PII encrypted at rest and absent from idempotency records, one-time key not persisted, rate limits and auth lockout, security headers/CORS/body limit, production config guard |

`TEST_DATABASE_URL=postgres://…` makes the DB-backed suites use an existing disposable database instead
of starting a container (the pool is capped at 1 connection in that mode).

CI (`.github/workflows/ci.yml`): typecheck → build → test; a check that committed Drizzle migrations match
the schema; and Docker builds of all three images.

## Security notes

- **PII at rest:** KYB `company` and `ubo` are AES-256-GCM encrypted per value (`packages/core/src/crypto`), with a key id in each ciphertext so keys can be rotated. Set `DATA_ENCRYPTION_KEY` (`openssl rand -base64 32`) for **both** the API and the worker; put retired keys in `DATA_ENCRYPTION_KEYS_PREVIOUS`.
- **Responses stored for idempotency never contain PII or secrets:** KYB `submit`/`reopen` return a summary, and the endpoint that creates an API key is stored with its body redacted (a replay returns `409`).
- **Throttling:** per-IP and per-principal budgets, plus lockout after repeated failed authentications (per IP and per API-key prefix). Limits are **per instance** today; use a shared store before running several replicas behind a load balancer (see `tasks.md`). Set `TRUST_PROXY` to the number of proxies in front of the API so the client IP is correct.
- **HTTP:** `helmet` headers, CORS closed unless `CORS_ORIGINS` is set, 100 kB body limit.
- **Production guard:** with `NODE_ENV=production` the API and worker refuse placeholder secrets and a localhost/mock Interlace URL. `docker-compose.yml` sets `ALLOW_INSECURE_DEV_SECRETS=true` because it is a local demo stack; never do that in a real deployment.
- The audit log of what was checked, fixed and still open is in [tasks.md](tasks.md#security-audit-log).

## Design decisions and known limitations

- **Sync KYB via polling**, not webhooks: Interlace's webhook format was not part of the documentation
  reviewed. When it is, add an endpoint that calls the same `transitionKybCase`; reconcile stays as a safety net.
- **JWT revocation lag** up to the token TTL (stateless by design, documented above).
- **Idempotency responses are stored in Postgres** (`idempotency_keys`); there is no TTL cleanup job yet.
- **Wallet balances are a snapshot** taken at creation; keeping them current (webhooks/polling and a
  ledger) is stage 2.
- **Idempotency scope** is the distributor; two API keys of one distributor sharing a key value with an
  identical request would share the replay (identical path, body and merchant scope required).
- Not yet verified here: the Docker image build and `docker compose up` (the `pnpm deploy` step used by
  the Dockerfile was verified locally; CI builds the images).

## Roadmap

1. Interlace webhooks (KYB, deposits) feeding the same state machine.
2. Account registration through Interlace; Infinity account + transfers.
3. Ledger for wallet balances (double-entry, bigint), reconciliation against Interlace.
4. Cardholders and card issuing (requires KYB `PASSED`).
5. Idempotency record TTL job, key rotation, per-key rate limits, request-id propagation to Interlace.

## Interlace tokens and webhooks

- **Tokens.** Interlace invalidates every previous access token whenever any process refreshes, so the API and the worker share one token row (`interlace_tokens`, encrypted) and refresh under a Postgres advisory lock. Set `INTERLACE_CLIENT_ID` + `INTERLACE_CLIENT_SECRET` to enable it; `INTERLACE_ACCESS_TOKEN` remains a static shortcut for the mock. A `401003` response triggers one re-read/refresh and one retry.
- **Webhooks.** `POST /webhooks/interlace` verifies `Signature` (Base64 HMAC-SHA256 of the `resource` string with `INTERLACE_WEBHOOK_SECRET`), stores the event in `webhook_events` (deduplicated, encrypted) and only then answers 200. Without a configured secret it answers 503 instead of accepting unauthenticated events. Processing from the inbox is the next step (see `tasks.md`, 1.3).
