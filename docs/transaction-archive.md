# Transaction cold storage (#1201)

Transactions older than the retention window move from Postgres to object storage (S3 or
any S3-compatible store). They stay findable by id or hash and can be put back.

## Retention

| Data | Where | For how long | Controlled by |
|---|---|---|---|
| `transactions` rows | Postgres | `TRANSACTION_RETENTION_DAYS` after `created_at` (default **365**, minimum 30) | archive job |
| Archived transactions | object storage, `transactions/YYYY/MM/*.ndjson.gz` | **7 years** from archiving, or the business/legal requirement | bucket lifecycle rule (below) |
| `transaction_archive_manifest` | Postgres | as long as the objects it describes | delete with the objects |
| `transaction_archive_index` | Postgres | until the transaction is restored or its object expires | restore / delete with the objects |

The API never deletes archive objects. Expiry belongs to a bucket lifecycle rule, so deleting
archived data is a decision recorded in infrastructure, not a side effect of a job. For
example (S3, 7 years, Glacier after 90 days):

```json
{
  "Rules": [{
    "ID": "bridge-transaction-archive",
    "Filter": { "Prefix": "bridge-archive/transactions/" },
    "Status": "Enabled",
    "Transitions": [{ "Days": 90, "StorageClass": "GLACIER_IR" }],
    "Expiration": { "Days": 2557 }
  }]
}
```

Use Glacier Instant Retrieval (or Standard-IA) rather than Flexible Retrieval or Deep Archive,
because lookups and restores read objects directly. Turn on versioning and Object Lock in
compliance mode if regulators require tamper evidence.

## How archiving works

`npx tsx scripts/archive-transactions.ts archive` (run it daily from a scheduler, e.g. a
Kubernetes CronJob or ECS scheduled task, with the API's environment):

1. Take up to `ARCHIVE_BATCH_SIZE` (5000) of the oldest rows past the cutoff.
2. Write them as gzipped NDJSON, one complete row per line (`row_to_json`, every column).
   Records the SHA-256 of the uncompressed content. On S3 the upload also carries a
   `ChecksumSHA256` that S3 checks, and is encrypted (SSE-KMS with `ARCHIVE_S3_KMS_KEY_ID`,
   otherwise SSE-S3).
3. **Read the object back and verify it:** it must exist, decompress, hash to the same
   SHA-256, and contain exactly the same row ids. If anything differs, the run stops with
   `ArchiveVerificationError` and **nothing is deleted**.
4. In one database transaction: record the object in `transaction_archive_manifest`, index
   each row in `transaction_archive_index`, and delete the rows, each only if it is still
   identical to what was archived. If any row changed or vanished since step 1, the whole
   batch rolls back and stays in Postgres. (The object is then an orphan; re-running archives
   the rows again under a new key.)
5. Repeat, at most `ARCHIVE_MAX_BATCHES` (100) times per run.

`archive --dry-run` reports how many rows are past the cutoff and changes nothing.

## Finding an archived transaction

- **API (lookup stub):** `GET /api/v1/admin/archive/transactions/:idOrHash` (admin scope
  `admin:keys`) returns `{ archived: true, id, txHash, apiKeyId, objectKey, archivedAt }`, or
  404 `not_archived`. It reads only the index; it does not touch object storage.
- **CLI:** `archive-transactions.ts lookup <id-or-hash>` for the same, and
  `show <id-or-hash>` to print the archived row itself.

Tenant-facing endpoints (`GET /transactions`) list only rows still in Postgres. A tenant who
needs an older record asks support, who use the lookup above.

## Restoring

`npx tsx scripts/archive-transactions.ts restore <objectKey>`:

- re-reads the object and checks it against the manifest's SHA-256 and row count, and refuses
  if it does not match;
- inserts its rows back exactly as they were (`jsonb_populate_recordset`), skipping any that
  are already present, so a restore can be re-run;
- removes the rows from the lookup index and stamps the manifest's `restored_at`.

The object is kept. A restored row past retention is archived again on the next run unless
`TRANSACTION_RETENTION_DAYS` is raised first.

## Configuration

| Variable | Default | |
|---|---|---|
| `ARCHIVE_S3_BUCKET` | unset | bucket to archive to; credentials from the usual AWS chain (IAM role, env) |
| `ARCHIVE_S3_PREFIX` | `bridge-archive/` | key prefix |
| `ARCHIVE_S3_REGION` | `AWS_REGION` | |
| `ARCHIVE_S3_ENDPOINT` | unset | for S3-compatible stores (MinIO, R2); enables path-style addressing |
| `ARCHIVE_S3_KMS_KEY_ID` | unset | SSE-KMS key; SSE-S3 when unset |
| `ARCHIVE_DIR` | unset | a local directory instead of S3 (development, tests, NFS) |
| `TRANSACTION_RETENTION_DAYS` | `365` | rows older than this are archived; minimum 30 |
| `ARCHIVE_BATCH_SIZE` | `5000` | rows per object |
| `ARCHIVE_MAX_BATCHES` | `100` | objects per run |

The job's IAM role needs `s3:PutObject` and `s3:GetObject` on the prefix, and
`kms:GenerateDataKey` / `kms:Decrypt` on the key if one is set. It needs no delete permission.
