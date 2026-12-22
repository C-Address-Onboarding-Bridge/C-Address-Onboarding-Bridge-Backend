# Database Schema and Operations

This document describes the intended PostgreSQL schema, relationships, migration process, and operational strategy for the C-Address Onboarding Bridge backend.

Current state: the migrations in `api/src/migrations` document the schema and are tracked by the local migration runner. Some runtime services still use in-memory stores until full database persistence is wired in. Treat this document as the schema contract for that database integration.

## Entity Relationship Diagram

```mermaid
erDiagram
  SCHEMA_MIGRATIONS {
    text version PK
    text name
    bigint applied_at
  }

  TRANSACTIONS {
    text id PK
    text tx_hash UK
    text status
    text source_addr
    text target_addr
    text token_addr
    text amount
    integer fee_bps
    text explorer_url
    bigint created_at
    bigint updated_at
  }

  WEBHOOK_REGISTRATIONS {
    text id PK
    text api_key
    text url
    text secret_hash
    text events
    bigint created_at
  }

  WEBHOOK_DELIVERY_LOG {
    text id PK
    text registration_id FK
    text event
    integer attempt_number
    integer status_code
    text error
    bigint delivered_at
  }

  WEBHOOK_DLQ {
    text id PK
    text registration_id
    text event
    text payload
    bigint failed_at
  }

  API_KEYS {
    text id PK
    text key_hash UK
    text name
    text created_by
    bigint created_at
    bigint updated_at
    bigint last_used_at
    text scopes
    text ip_whitelist
    bigint expires_at
    text rate_limit
    integer revoked
  }

  API_KEY_AUDIT_LOG {
    text id PK
    text key_id FK
    text ip
    text path
    text method
    bigint ts
  }

  WEBHOOK_EVENTS {
    text id PK
    text source
    text event_type
    text payload
    bigint received_at
    text status
  }

  ANALYTICS_METRICS {
    text id PK
    text period
    text metric
    numeric value
    bigint computed_at
  }

  WEBHOOK_REGISTRATIONS ||--o{ WEBHOOK_DELIVERY_LOG : receives_attempts
  API_KEYS ||--o{ API_KEY_AUDIT_LOG : records_access
```

Note: `webhook_dlq.registration_id` is currently stored as text without an explicit foreign key in migration `001`. It should reference `webhook_registrations(id)` once delete behavior is settled.

## Table Definitions

### `schema_migrations`

Tracks applied database migrations.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `version` | `TEXT` | Primary key | Migration version, for example `001`. |
| `name` | `TEXT` | Not null | Human-readable migration name. |
| `applied_at` | `BIGINT` | Not null | Epoch millisecond application timestamp. |

### `transactions`

Stores submitted bridge transactions and status polling state.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Internal transaction ID. |
| `tx_hash` | `TEXT` | Unique, not null | Stellar/Soroban transaction hash. |
| `status` | `TEXT` | Not null, check in `pending`, `success`, `failed` | Transaction lifecycle status. |
| `source_addr` | `TEXT` | Not null | Funding source Stellar address. |
| `target_addr` | `TEXT` | Not null | Target C-address/Stellar address. |
| `token_addr` | `TEXT` | Not null | Token contract address. |
| `amount` | `TEXT` | Not null | Amount as a string to avoid precision loss. |
| `fee_bps` | `INTEGER` | Not null, default `30` | Fee charged in basis points. |
| `explorer_url` | `TEXT` | Nullable | Explorer link for successful or submitted transaction. |
| `created_at` | `BIGINT` | Not null | Epoch millisecond creation time. |
| `updated_at` | `BIGINT` | Not null | Epoch millisecond update time. |

Indexes:

| Index | Columns | Purpose |
| --- | --- | --- |
| `idx_transactions_status` | `status` | Filter status dashboards and status-specific worker scans. |
| `idx_transactions_hash` | `tx_hash` | Fast lookup by transaction hash for `/status/:txHash`. Duplicates the unique constraint but documents lookup intent. |
| `idx_transactions_source` | `source_addr` | Customer/source-address transaction history. |

### `webhook_registrations`

Stores webhook endpoints registered by API consumers.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Webhook registration ID. |
| `api_key` | `TEXT` | Not null | API key or key identifier owning the registration. |
| `url` | `TEXT` | Not null | Callback URL. |
| `secret_hash` | `TEXT` | Not null | Hash of webhook signing secret. |
| `events` | `TEXT` | Not null | Serialized list of subscribed event names. |
| `created_at` | `BIGINT` | Not null | Epoch millisecond creation time. |

### `webhook_delivery_log`

Records webhook delivery attempts.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Delivery attempt ID. |
| `registration_id` | `TEXT` | Not null, FK to `webhook_registrations(id)` | Destination registration. |
| `event` | `TEXT` | Not null | Event name. |
| `attempt_number` | `INTEGER` | Not null | Retry attempt number. |
| `status_code` | `INTEGER` | Nullable | HTTP response code if a response was received. |
| `error` | `TEXT` | Nullable | Delivery error text. |
| `delivered_at` | `BIGINT` | Not null | Epoch millisecond attempt timestamp. |

Relationship: one webhook registration has many delivery log rows.

### `webhook_dlq`

Stores failed webhook payloads requiring manual inspection or retry.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Dead-letter entry ID. |
| `registration_id` | `TEXT` | Not null | Destination registration ID. |
| `event` | `TEXT` | Not null | Event name. |
| `payload` | `TEXT` | Not null | Serialized event payload. |
| `failed_at` | `BIGINT` | Not null | Epoch millisecond failure timestamp. |

Relationship: logically many DLQ entries belong to one webhook registration; add an FK after choosing cascade or retain-on-delete semantics.

### `api_keys`

Stores API key metadata. Raw keys are never stored.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | API key ID. |
| `key_hash` | `TEXT` | Unique, not null | Hash of the raw API key. |
| `name` | `TEXT` | Not null | Human-readable key name. |
| `created_by` | `TEXT` | Not null | Creator key/user ID. |
| `created_at` | `BIGINT` | Not null | Epoch millisecond creation time. |
| `updated_at` | `BIGINT` | Not null | Epoch millisecond update time. |
| `last_used_at` | `BIGINT` | Nullable | Last successful auth timestamp. |
| `scopes` | `TEXT` | Not null | Serialized scopes array. |
| `ip_whitelist` | `TEXT` | Not null, default `[]` | Serialized CIDR/IP allowlist. |
| `expires_at` | `BIGINT` | Nullable | Expiration timestamp. |
| `rate_limit` | `TEXT` | Not null, default `standard` | Rate-limit tier. |
| `revoked` | `INTEGER` | Not null, default `0` | Boolean flag, `0` active and `1` revoked. |

Indexes:

| Index | Columns | Purpose |
| --- | --- | --- |
| `idx_api_keys_hash` | `key_hash` | Authenticate incoming requests by key hash. |
| `idx_api_keys_revoked` | `revoked` | List/filter active or revoked keys. |

### `api_key_audit_log`

Records API key use for security audit and anomaly analysis.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Audit event ID. |
| `key_id` | `TEXT` | Not null, FK to `api_keys(id)` | API key used. |
| `ip` | `TEXT` | Not null | Request IP address. |
| `path` | `TEXT` | Not null | Request path. |
| `method` | `TEXT` | Not null | HTTP method. |
| `ts` | `BIGINT` | Not null | Epoch millisecond timestamp. |

Indexes:

| Index | Columns | Purpose |
| --- | --- | --- |
| `idx_audit_key_id` | `key_id` | Fetch audit history for a key. |

Relationship: one API key has many audit log rows.

### `webhook_events`

Stores inbound provider webhook events for processing and analytics.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Event ID. |
| `source` | `TEXT` | Not null | Provider source, for example `moonpay` or `transak`. |
| `event_type` | `TEXT` | Not null | Provider event type. |
| `payload` | `TEXT` | Not null | Serialized webhook payload. |
| `received_at` | `BIGINT` | Not null | Epoch millisecond receipt timestamp. |
| `status` | `TEXT` | Not null, default `pending`, check in `pending`, `processed`, `failed` | Processing status. |

Indexes:

| Index | Columns | Purpose |
| --- | --- | --- |
| `idx_webhook_events_source` | `source` | Provider-specific inspection and replay. |
| `idx_webhook_events_status` | `status` | Worker scans for pending/failed events. |

### `analytics_metrics`

Stores precomputed operational metrics.

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | `TEXT` | Primary key | Metric record ID. |
| `period` | `TEXT` | Not null | Aggregation period, for example `2026-06-29T15:00Z` or `2026-06-29`. |
| `metric` | `TEXT` | Not null | Metric key. |
| `value` | `NUMERIC` | Not null | Numeric metric value. |
| `computed_at` | `BIGINT` | Not null | Epoch millisecond computation timestamp. |

Indexes:

| Index | Columns | Purpose |
| --- | --- | --- |
| `idx_analytics_period_metric` | `period`, `metric` | Fetch a named metric over a period. |

## Relationships

- `webhook_registrations` to `webhook_delivery_log`: one-to-many through `webhook_delivery_log.registration_id`.
- `api_keys` to `api_key_audit_log`: one-to-many through `api_key_audit_log.key_id`.
- `webhook_registrations` to `webhook_dlq`: logical one-to-many through `webhook_dlq.registration_id`; add an explicit foreign key before production persistence.
- `transactions` currently has no foreign keys. Addresses and token contract IDs are external Stellar/Soroban identifiers.
- `webhook_events` and `analytics_metrics` are standalone append/aggregate tables.

## Index Strategy and Query Patterns

Primary query patterns from current routes and services:

| Query pattern | Current route/service | Supporting index | Notes |
| --- | --- | --- | --- |
| Lookup transaction by hash | `/api/v1/status/:txHash`, `/api/v2/status/:txHash` | `transactions(tx_hash)` | Should be unique and used for status polling. |
| List transactions by status/date/amount | `/api/v1/transactions` | `transactions(status)` today | Add `(status, created_at DESC)` when persistence backs this route. |
| Cursor pagination by newest transaction | `listTransactions()` | Future `transactions(created_at DESC, id)` | Prefer cursor pagination over offset at scale. |
| Worker scans pending transactions | background status polling | `transactions(status)` | Add partial index `WHERE status = 'pending'` if pending rows are a small subset. |
| API key authentication | RBAC middleware | `api_keys(key_hash)` | Store and compare key hashes only. |
| Audit log by key | API key admin/audit views | `api_key_audit_log(key_id)` | Add `(key_id, ts DESC)` for time-ordered audit views. |
| Webhook delivery history by registration | webhook admin routes | FK column currently unindexed | Add `webhook_delivery_log(registration_id, delivered_at DESC)`. |
| Webhook replay/worker queue | webhook event workers | `webhook_events(status)` | Add `(status, received_at)` for pending scans. |
| Metric lookup by period/name | admin analytics | `analytics_metrics(period, metric)` | Consider unique `(period, metric)` if each metric is written once per period. |

Recommended next indexes before production DB traffic:

```sql
CREATE INDEX IF NOT EXISTS idx_transactions_status_created_at
  ON transactions (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_transactions_created_at_id
  ON transactions (created_at DESC, id);

CREATE INDEX IF NOT EXISTS idx_api_key_audit_key_ts
  ON api_key_audit_log (key_id, ts DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_registration_ts
  ON webhook_delivery_log (registration_id, delivered_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received
  ON webhook_events (status, received_at);
```

Avoid adding indexes for every filter in isolation. Each write to `transactions`, webhook logs, and audit logs must update every index, so indexes should correspond to proven route or worker query patterns.

## Query Optimization Guide

- Use keyset/cursor pagination for transaction history: `WHERE created_at < $cursor ORDER BY created_at DESC LIMIT $limit`.
- Keep `amount` in an exact numeric representation. The migration currently uses `TEXT`; when Postgres persistence is wired, prefer `NUMERIC(38,0)` for stroops or keep text only if values are always parsed at the application boundary.
- Select only needed columns for list endpoints; load full payloads such as webhook `payload` only on detail/replay requests.
- Use `EXPLAIN (ANALYZE, BUFFERS)` before adding new indexes to confirm sequential scans are actually a problem.
- Keep status values constrained. Invalid status values break worker scans and dashboard counts.
- For audit and webhook logs, design queries around time windows. Unbounded admin list endpoints should require pagination.
- Track slow queries in Postgres logs once a live database is attached.

## Migration History

| Version | Name | File | Purpose |
| --- | --- | --- | --- |
| `001` | `initial_schema` | `api/src/migrations/001_initial_schema.ts` | Base migration metadata, transactions, webhook registrations, webhook delivery log, webhook DLQ. |
| `002` | `api_keys_schema` | `api/src/migrations/002_api_keys_schema.ts` | API key metadata and API key audit log. |
| `003` | `analytics_schema` | `api/src/migrations/003_analytics_schema.ts` | Inbound webhook event storage and analytics metrics. |
| `004` | `integrity_audit_log` | `api/src/migrations/004_integrity_audit_log.ts` | Hash-chained audit log entries and published checkpoints. |
| `005` | `query_optimization_indexes` | `api/src/migrations/005_query_optimization_indexes.ts` | Query-pattern indexes. |
| `006` | `provider_orders` | `api/src/migrations/006_provider_orders.ts` | On-ramp provider order tracking. |
| `007` | `audit_log_event_types` | `api/src/migrations/007_audit_log_event_types.ts` | Widens the audit `event_type` CHECK (#907). |
| `008` | `drop_redundant_indexes` | `api/src/migrations/008_drop_redundant_indexes.ts` | Removes indexes covered by others. |
| `009` | `transactions_api_key_id` | `api/src/migrations/009_transactions_api_key_id.ts` | Tenant column on transactions. |
| `012` | `webhook_persistence` | `api/src/migrations/012_webhook_persistence.ts` | Columns the Postgres webhook repository uses. Was `007_webhook_persistence` (#1194). |
| `013` | `audit_event_types` | `api/src/migrations/013_audit_event_types.ts` | Audit `event_type` CHECK with every `AuditEventType`, incl. `server_start`. Was `005_audit_event_types` (#1194). |
| `014` | `transaction_archive` | `api/src/migrations/014_transaction_archive.ts` | Cold-storage manifest and lookup index (#1201). |

`010` and `011` are reserved for an open PR (tenant RLS, monthly partitions).

### Duplicate versions 005 and 007 (#1194)

`005` and `007` each had two migration files. Applied state is keyed by version, so only one
of each pair could ever be recorded, and `scripts/migrate.ts` registered only
`005_query_optimization_indexes` and `007_audit_log_event_types`. The other two never ran on
a database built with `npm run migrate`, so the webhook repository's `api_key_id` and
`webhook_url` columns and the `server_start` audit type were missing.

They are now `012_webhook_persistence` and `013_audit_event_types`, and every statement in
them is idempotent. Upgrading an existing database:

- **Built by `npm run migrate` (the usual case):** `005` and `007` keep their meaning, and
  the next migrate applies `012` and `013`. Nothing else changes.
- **One that recorded an orphan under its old version** (`schema_migrations` has `005` as
  `audit_event_types` or `007` as `webhook_persistence`): the runner moves that row to `013`
  or `012` before it decides what to run, so the migration that owns `005`/`007` then runs.
- **Any other name mismatch** for a registered version: the runner stops with an error
  naming the version, rather than skipping a migration it would wrongly believe applied.

`MigrationRunner.register()` now refuses a duplicate version, and
`migrations/__tests__/runner.test.ts` asserts that file prefixes are unique, that each file's
`version` matches its prefix, and that `scripts/migrate.ts` registers every file.

## Migration Management

Migration commands are exposed by the API workspace:

```bash
npm run migrate --workspace api
npm run migrate:status --workspace api
npm run migrate:rollback --workspace api
npm run migrate:seed --workspace api
```

The current `MigrationRunner` records state in `.migration-state.json` by default. Once a real database client is wired into migrations, `schema_migrations` should become the source of truth instead of the local state file.

Migration rules:

- Migrations are append-only after merge. Do not edit an applied migration; add a new one.
- Use zero-downtime patterns for production: add nullable columns first, backfill, deploy code that reads/writes both shapes, then enforce constraints in a later migration.
- Create indexes concurrently for large production tables when using PostgreSQL directly.
- Keep `down()` operations for development rollback, but treat production rollback as forward-fix unless data loss risk is fully understood.
- Run `migrate:status` before deploy and after deploy.

### Upgrade test

Migrations are also tested as an upgrade of a populated database
(`api/src/migrations/__tests__/upgrade.db.test.ts`, #1200). The test creates a
database at migration 001, loads `__tests__/fixtures/schema-001-seed.sql`, runs
every registered migration through the real runner, and compares every seeded
value before and after. It also checks the queries the app depends on, and
that a deliberately lossy migration is caught. When a migration changes the
shape of seeded data on purpose, update the fixture or the comparison in the
same pull request.

It runs in CI in the *Database integration (Postgres)* job. To run it locally
against any Postgres where you can create databases and roles:

```bash
cd api
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres \
  npx vitest run src/migrations/__tests__/upgrade.db.test.ts src/__tests__/db
```

Without `TEST_DATABASE_URL` these tests are skipped.

## Tenant Isolation (Row-Level Security)

Tenant leaks kept coming back as application bugs (#863, #1023, #1032), so
since migration 010 Postgres enforces isolation itself on `transactions`,
`webhook_registrations` and `transactions_partitioned` (#1198). Each table has
one policy, `tenant_isolation`, that compares `api_key_id` with settings the
connection layer sets per transaction:

| Setting | Set by | Effect |
| --- | --- | --- |
| `app.tenant_id` | `withTenant(pool, apiKeyId, fn)` | Only that tenant's rows are visible or writable. |
| `app.rls_bypass` | `withSystemAccess(pool, fn)`, the migration runner | Every tenant's rows (dispatch, retries, stats, admin, migrations). |
| `app.rls_enforce` | the operator, per role or database | Turns the policies on. |

Both helpers live in `api/src/services/tenantDb.ts`. They set the values with
`set_config(…, true)`, which lasts only for that transaction, so a pooled
connection never carries one tenant's setting into the next request. A
`withSystemAccess` call is an explicit, greppable opt-out. With enforcement on,
**a query that sets no tenant sees zero rows and cannot write.**

Rollout. Turning the policies on in the same deploy that ships the code would
break the old blue/green color, which sets no tenant. So enforcement is a
switch:

1. Deploy (migration 010 runs; enforcement is off; behaviour is unchanged).
2. When no instance older than this release is serving, turn it on for the role the API connects as. It applies to new connections:

   ```sql
   ALTER ROLE app SET app.rls_enforce = 'on';   -- or ALTER DATABASE … SET
   ```

3. To back out instantly: `ALTER ROLE app RESET app.rls_enforce;`

Requirements and limits:

- The API's role must not be a superuser or have `BYPASSRLS`; Postgres skips RLS for those. The policies use `FORCE`, so they also apply to the table owner.
- These policies catch forgotten `WHERE api_key_id = …` filters in application code. They do not stop someone who can already run arbitrary SQL: such a session can set the variables itself.
- Webhook registrations created before `api_key_id` existed have it `NULL`. They stay visible to system access only.
- Monthly partitions of `transactions_partitioned` deny direct access; read through the parent.

Policy tests: `api/src/__tests__/db/tenantRls.db.test.ts`, which connects as an ordinary role.

## Monthly Partitioning

`transactions` and `audit_log_entries` grow without bound, and retention
`DELETE`s and range scans on them get slower with volume. They are moving to
monthly range partitions on `created_at` (epoch ms, UTC months) (#1196). Old
data can then be dropped a month at a time, which is instant and leaves no
bloat, and time-range queries only read the months they need.

### Zero-downtime plan

An existing table cannot be partitioned in place, and swapping it in one
release breaks the color still serving traffic. So it is done in expand and
contract steps:

| Step | Release | What happens | Old code affected? |
| --- | --- | --- | --- |
| 1. Expand | this one (migration 011) | Create `transactions_partitioned` and `audit_log_entries_partitioned` with a DEFAULT partition each. Triggers mirror every insert, update and delete from the live tables into them, in the same transaction. | No: it only adds tables and triggers. |
| 2. Partitions | ongoing | The `partition-maintenance` job (daily, 03:00 UTC) creates this month and `PARTITION_MONTHS_AHEAD` (default 3) more, and moves rows parked in DEFAULT into their own months. | No |
| 3. Backfill | after deploy | `backfillBatch()` copies rows that predate the triggers in key order, in batches. It skips rows already mirrored and can be re-run. Run it until it reports `next: null`, then compare counts. | No |
| 4. Contract | a later release | One migration in a transaction renames `transactions` to `transactions_unpartitioned` and `transactions_partitioned` to `transactions` (same for the audit log), then drops the triggers. Requirements: the backfill is done and counts match; global `tx_hash` uniqueness is kept by a `transaction_hashes (tx_hash PRIMARY KEY)` table or a check in the write path (a partitioned table's unique keys must include `created_at`); `audit_log_checkpoints`' foreign key is pointed at `(sequence, created_at)`. | It is a `rename`, so it needs `// migration-phase: contract` and ships only once no older color is running. |
| 5. Clean up | the release after | Drop `*_unpartitioned`. | |

Primary keys on the partitioned tables are `(id, created_at)` and
`(sequence, created_at)`, because Postgres requires the partition key in every
unique constraint.

The triggers and the backfill map columns **by name**. A column added to a
live table before the swap is not copied until it is also added to its
partitioned table: add it to both in the same migration.

### Partition creation job

`api/src/jobs/processors/partitionMaintenance.ts` (logic in
`api/src/services/partitions.ts`) is idempotent and runs as a repeatable
BullMQ job when jobs are enabled. Partitions are named `<parent>_yYYYYmMM`.
Rows outside every partition land in DEFAULT, so no insert ever fails for want
of a month.

### Retention

Retention is off unless configured, and works by dropping whole months:

| Variable | Default | Effect |
| --- | --- | --- |
| `PARTITION_MONTHS_AHEAD` | 3 | Months created ahead of the clock. |
| `PARTITION_RETENTION_MONTHS_TRANSACTIONS` | unset (keep all) | Drop `transactions_partitioned` months that ended more than N months ago. |
| `PARTITION_RETENTION_MONTHS_AUDIT` | unset (keep all) | Same for the audit log, but a month is only dropped once its last `sequence` is covered by a published `audit_log_checkpoints` row. The hash chain can then still be verified from that checkpoint. Months held back are logged. |

Set these to match the retention table below (for example 84 months for
transactions' 7 years). Until the swap (step 4), retention only trims the
partitioned copy.

Tests: `api/src/__tests__/partitions.test.ts` (month arithmetic) and
`api/src/__tests__/db/partitions.db.test.ts` (triggers, creation, carving rows
out of DEFAULT, backfill, retention, the job).

## Development Seeding Strategy

`api/src/migrations/seed.ts` defines `DEV_SEED` for local/test data and refuses to run when `NODE_ENV=production`.

Seed contents:

- Two development API keys.
- Two transactions: one `success`, one `pending`.
- One webhook registration.

Run with:

```bash
npm run migrate:seed --workspace api
```

When database writes are implemented, seed inserts should be idempotent using stable IDs from `DEV_SEED` and should avoid real provider credentials or production-like user data.

## Data Retention Policies

Recommended baseline retention:

| Data | Retention | Rationale |
| --- | --- | --- |
| `transactions` | 1 year in Postgres (`TRANSACTION_RETENTION_DAYS`), then in cold storage for 7 years or the business/legal requirement; see [transaction-archive.md](transaction-archive.md) | Financial/audit traceability. |
| `api_keys` | Keep active and revoked metadata for 1 year after revocation | Security investigation and access history. |
| `api_key_audit_log` | 1 year hot storage, archive up to 7 years if required | Security audit and anomaly analysis. |
| `webhook_delivery_log` | 90 days hot storage | Operational debugging. |
| `webhook_dlq` | Until resolved, then 30 days | Manual recovery and incident review. |
| `webhook_events` | 180 days hot storage; archive raw payloads earlier if payloads contain PII | Provider reconciliation. |
| `analytics_metrics` | 2 years | Trend analysis without raw event retention. |

Implementation guidance:

- Add scheduled cleanup jobs for log-like tables.
- Archive before delete when compliance requires long-term retention.
- Avoid storing secrets or raw API keys in any table.
- Review webhook payload fields for PII before increasing retention.

## Backup and Restore

Backup script: `scripts/backup-db.sh`.

Capabilities:

- Full backups with `pg_dump -Fc`.
- Incremental-style table backup for high-change tables.
- Gzip compression.
- SHA-256 checksum generation.
- Upload to S3 under `s3://$BACKUP_S3_BUCKET/database/<type>/<timestamp>/`.
- Retention cleanup based on `--retention`.
- Slack and monitoring notifications when configured.

Typical full backup:

```bash
BACKUP_S3_BUCKET=bridge-backups \
DATABASE_HOST=prod-db.internal \
DATABASE_NAME=bridge \
DATABASE_USER=postgres \
PGPASSWORD=... \
bash scripts/backup-db.sh --type full --retention 30d
```

Restore test script: `scripts/test-restore.sh`.

Expected restore flow:

1. Locate latest or specified S3 backup.
2. Download dump and checksum.
3. Drop/recreate staging or test database.
4. Restore with `pg_restore --no-owner --no-acl`.
5. Validate connectivity, key table counts, schema version, and status constraints.
6. Run application tests against restored `DATABASE_URL`.

Run restore testing regularly, not only during incidents. A backup that has not been restored is not proven.

## Read Replicas and Sharding Considerations

### Read replica (#1197)

Set `DATABASE_REPLICA_URL` to a streaming replica of `DATABASE_URL`. Unset, nothing
changes: every query uses the primary.

| Query | Pool |
|---|---|
| `GET /transactions` list and export (`listTransactions`) | replica, with the rules below |
| transaction stats (`getTransactionStats`) | replica, with the rules below |
| everything else: writes, migrations, auth, audit log, webhooks | primary |

A read goes to the **primary** instead when:

1. **The replica is lagging.** Lag is measured on the replica every
   `DB_REPLICA_LAG_CHECK_INTERVAL_MS` (2 s), off the request path. Over
   `DB_REPLICA_MAX_LAG_MS` (5 s) → primary. A replica that has replayed all the WAL it
   received counts as 0 lag even when idle.
2. **The replica is down or the lag could not be measured** (including before the
   first measurement after start-up).
3. **Read-your-writes.** After a tenant's successful `POST`/`PUT`/`PATCH`/`DELETE`, that
   tenant's reads stay on the primary for `DB_REPLICA_READ_YOUR_WRITES_MS` (10 s), so a
   resource it just created shows up in its next list. Other tenants keep using the
   replica.

The read-your-writes marker is per process. Behind a load balancer, a follow-up read can
land on another instance that has not seen the write; there it is still bounded by the
lag limit. Make the window at least as long as the lag limit.

Metrics:

| Metric | Labels | Meaning |
|---|---|---|
| `db_pool_connections_total`, `_active`, `_idle`, `db_pool_waiting_requests` | `target` = `primary` / `replica` | per-pool connection gauges (the label is new; summing without it keeps the old meaning) |
| `db_read_routes_total` | `target`, `reason` (`replica`, `replica_lagging`, `replica_unavailable`, `read_your_writes`, `no_replica`) | where each routed read went and why |
| `db_replica_lag_seconds` | | last measured lag; `-1` when it could not be measured |

A rising `db_read_routes_total{reason="replica_lagging"}` means the replica is not
keeping up and the primary is taking the read load again.

Partitioning/sharding:

- Prefer PostgreSQL partitioning before application-level sharding. `transactions` and `audit_log_entries` are being partitioned by month; see Monthly Partitioning.
- Other candidates: time-based partitions for `api_key_audit_log`, `webhook_delivery_log`, `webhook_events`, and possibly `transactions`.
- Hash sharding by tenant/API key only if traffic becomes tenant-isolated and single-table partitioning is insufficient.
- Keep transaction hash globally unique regardless of partitioning strategy.

## Integration tests with real Postgres and Redis (#1199)

`npm run test:containers -w api` starts `postgres:16-alpine` and `redis:7-alpine` with
[testcontainers](https://node.testcontainers.org/), runs every `*.db.test.ts` and
`*.container.test.ts` against them, and removes the containers afterwards. If the run is
killed first, testcontainers' reaper (Ryuk) removes them when the test process
disconnects. It needs Docker (Docker Desktop, Colima, Podman with the Docker socket, …).

| File | Covers |
|---|---|
| `src/__tests__/containers/repositories.container.test.ts` | the transactions repository on a schema built by the real migrations 001 + 009: tenant scoping, filters, cursor paging, row mapping, stats |
| `src/__tests__/containers/queue.container.test.ts` | the app's BullMQ queues and Redis connections with a real worker: delivery, queue options, delays, retries, idempotent recurring jobs |
| `src/__tests__/db/readReplica.db.test.ts` | replica routing and per-target pool metrics |

Already running Postgres or Redis? Set `TEST_DATABASE_URL` and/or `TEST_REDIS_URL` and
that container is skipped. Each test file creates and drops its own database, so a shared
server is safe; the queue tests empty the app's queues, so give them a throwaway Redis
(or a spare db, e.g. `redis://localhost:6379/15`). The plain `npm test` run skips these
files when neither variable is set.

CI runs the suite in the `integration-containers` job, which also fails if any test
container is left behind.

## Open Gaps Before Production Persistence

- Wire migrations to a real `pg` client and persist migration state in `schema_migrations`.
- Add explicit foreign key for `webhook_dlq.registration_id` or document why DLQ rows must survive registration deletion.
- Align backup incremental table list with actual schema; the script currently references `idempotency_keys`, which is not present in current migrations.
- Convert serialized JSON `TEXT` fields to `JSONB` where queryability is needed, especially `api_keys.scopes`, `api_keys.ip_whitelist`, webhook events, DLQ payloads, and audit log payloads.
- Decide whether `transactions.amount` remains `TEXT` or becomes exact `NUMERIC`.
