# Per-tenant data export (#1185)

A tenant can export everything the bridge holds that is keyed to its API key,
as one gzipped JSON file.

```
POST /api/v1/exports               → 202 { id, status: "pending" }, Location: /api/v1/exports/{id}
GET  /api/v1/exports/{id}          → { status, rowCounts, expiresAt, downloadUrl }
GET  /api/v1/exports/{id}/download → application/gzip  (X-Content-SHA256: sha256 of the JSON)
GET  /api/v1/exports               → the tenant's recent exports
```

All four need the tenant's API key with `transactions:read`. Errors:
`409 export_in_progress` (one export at a time per tenant), `409 export_not_ready`,
`410 export_expired`, and `404` for an id that is not the caller's.

## What is included

Each table has an explicit column list and a tenant filter. Nothing is
`SELECT *`, so a column added later is not exported until someone adds it here
(`EXPORT_TABLES` in `services/tenantExport.ts`).

| Table | Scoped by | Left out |
|---|---|---|
| `api_keys` | `id` = the key | `key_hash` |
| `api_key_audit_log` | `key_id` | |
| `transactions` | `api_key_id` | |
| `webhook_registrations` | `api_key_id` | `secret` |
| `webhook_delivery_log` | registration belongs to the tenant | |
| `webhook_dlq` | registration belongs to the tenant | |
| `event_outbox` | `api_key_id` | lease bookkeeping |

**Not exported:** `audit_log_entries` (one platform-wide integrity chain),
`provider_orders` (keyed by on-ramp user, not by key), `webhook_events` and
`analytics_metrics` (platform-level). The file's `omitted` list says so.

**Fails closed:** if a table's tenant column is missing in a given database,
that table is left out (and listed in `omitted`) rather than exported unfiltered.

The export is read in one `REPEATABLE READ READ ONLY` transaction, so it is a
consistent snapshot.

## The download link

- It expires `EXPORT_LINK_TTL_HOURS` (24) after the export is built. After that
  the API answers 410 and the expiry sweep deletes the stored bytes.
- It still needs the tenant's API key. A leaked URL alone downloads nothing, and
  no bearer token is ever put in a URL, where proxies and access logs would keep it.

## Audit

Every step is appended to the integrity audit log as `admin_operation` with an
`event` of `tenant_data_export.requested` / `.completed` / `.downloaded` /
`.failed` / `.expired`, the export id, the tenant, and for downloads the
client IP and the file's SHA-256. Export contents never go to the audit log or
application logs.

## Building

`TenantExportWorker` runs in every API process (`EXPORT_WORKER_ENABLED=false`
turns it off). It claims jobs with `FOR UPDATE SKIP LOCKED` and a lease, so
replicas never build the same export twice and a crashed worker's job is picked
up again. A job is retried up to 3 times, then marked `failed`.

| Variable | Default |
|---|---|
| `EXPORT_WORKER_ENABLED` | `true` |
| `EXPORT_LINK_TTL_HOURS` | `24` |
| `EXPORT_MAX_ROWS_PER_TABLE` | `100000` (the table is marked `truncated`) |
| `EXPORT_MAX_BYTES` | `52428800` (50 MiB, compressed) |

The finished file is stored in Postgres (`tenant_data_exports.content`) until
it expires, so any replica can serve the download.
