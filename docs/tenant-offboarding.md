# Tenant offboarding and data erasure (#1186)

```
POST /api/v1/admin/tenants/{apiKeyId}/offboard   { "reason": "…", "dryRun": false }
GET  /api/v1/admin/tenants/erasure-receipts/{receiptId}
```

Scope `admin:keys`. **Dry run is the default**: without `"dryRun": false` the
request runs every statement inside a transaction, reports the row counts, and
rolls back. A real run returns `201` with the erasure receipt.

## Per-table behaviour

Applied in one transaction, in this order:

| Table | Action | Why |
|---|---|---|
| `webhook_delivery_log` | delete | delivery history of the tenant's endpoints |
| `webhook_dlq` | delete | undelivered event payloads |
| `webhook_registrations` | delete | endpoint URLs and signing secrets |
| `api_key_audit_log` | delete | request log with client IPs |
| `event_outbox` (if present) | delete | events |
| `tenant_data_exports` (if present) | delete | export files |
| `oauth_tokens` | delete | access tokens |
| `oauth_clients` | delete | OAuth client credentials |
| `transactions` | **anonymise**: `api_key_id` → pseudonym | financial records kept for the retention period; addresses and hashes are public on-chain data |
| `api_keys` | **anonymise**: name, creator, IP allowlist, last use cleared; `revoked = 1`; `key_hash` replaced so it can never match | the id stays so audit entries naming it still resolve |
| `audit_log_entries`, `audit_log_checkpoints` | **retain, unmodified** | append-only hash chain; any rewrite would break verification. Entries reference the tenant only by its opaque key id |

The pseudonym is `erased_` plus 24 hex characters of SHA-256 over the key id: stable,
so a tenant's anonymised transactions stay grouped, and not reversible without
the key id.

If a table's tenant column is missing in a database, the step is reported as
`skipped` with a reason, never run unscoped.

After commit, the key is revoked in the in-process key store and any OAuth
clients/tokens in the fallback store. mTLS bindings live in configuration, so the
receipt lists any binding to the key under `manualSteps`.

## Receipt

```json
{
  "receiptId": "erasure_…", "tenantKeyId": "key_…", "pseudonym": "erased_…",
  "dryRun": false, "requestedBy": "key_admin…", "reason": "…",
  "startedAt": "…", "completedAt": "…",
  "tables": [{ "table": "webhook_registrations", "action": "delete", "rows": 1 }, …],
  "retained": [{ "table": "audit_log_entries", "why": "…" }],
  "manualSteps": [],
  "sha256": "…"
}
```

It holds table names and counts, never erased data. `sha256` is computed over the
canonical JSON of everything else. The receipt is stored in
`tenant_erasure_receipts`, and `GET …/erasure-receipts/{id}` returns it with
`verified`. The offboarding is appended to the integrity audit log
(`tenant.offboarded`, with receipt id and hash; dry runs as
`tenant.offboard_dry_run`), so the chain itself records that the erasure
happened and which receipt describes it.
