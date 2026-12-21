import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Pool } from 'pg';

/**
 * Cold storage for old transactions (#1201).
 *
 * Rows older than the retention window are written to object storage as
 * gzipped NDJSON, read back and verified, and only then deleted from
 * Postgres, in the same database transaction that records where they went.
 * A row is never deleted unless the object holding it has been read back and
 * matched: same row count, same ids, same SHA-256.
 *
 * Archived rows stay findable through `transaction_archive_index` (id, hash,
 * tenant -> object) and can be put back with `restoreArchive`.
 */

// ── Object storage ────────────────────────────────────────────────────────────

export interface ArchiveObjectMeta {
  sha256: string;
  rowCount: number;
}

export interface ArchiveStore {
  /** Human-readable location for logs and the manifest, e.g. s3://bucket/prefix. */
  readonly location: string;
  put(key: string, body: Buffer, meta: ArchiveObjectMeta): Promise<void>;
  /** The object, or null when it does not exist. */
  get(key: string): Promise<Buffer | null>;
}

/** S3 (or any S3-compatible store). The SDK is loaded only when this is used. */
export class S3ArchiveStore implements ArchiveStore {
  readonly location: string;
  private clientPromise: Promise<{
    send: (cmd: unknown) => Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>;
    PutObjectCommand: new (input: Record<string, unknown>) => unknown;
    GetObjectCommand: new (input: Record<string, unknown>) => unknown;
  }> | null = null;

  constructor(
    private readonly opts: { bucket: string; prefix?: string; region?: string; endpoint?: string; kmsKeyId?: string },
    /** For tests: a client with `send`. */
    private readonly injected?: { send: (cmd: unknown) => Promise<unknown> },
  ) {
    this.location = `s3://${opts.bucket}/${opts.prefix ?? ''}`;
  }

  private key(key: string): string {
    return `${this.opts.prefix ?? ''}${key}`;
  }

  private client() {
    if (!this.clientPromise) {
      this.clientPromise = import('@aws-sdk/client-s3').then((sdk) => ({
        send: (this.injected?.send ??
          ((cmd: unknown) =>
            new sdk.S3Client({
              region: this.opts.region,
              endpoint: this.opts.endpoint,
              forcePathStyle: !!this.opts.endpoint,
            }).send(cmd as never))) as never,
        PutObjectCommand: sdk.PutObjectCommand as never,
        GetObjectCommand: sdk.GetObjectCommand as never,
      }));
    }
    return this.clientPromise;
  }

  async put(key: string, body: Buffer, meta: ArchiveObjectMeta): Promise<void> {
    const c = await this.client();
    await c.send(
      new c.PutObjectCommand({
        Bucket: this.opts.bucket,
        Key: this.key(key),
        Body: body,
        ContentType: 'application/x-ndjson',
        ContentEncoding: 'gzip',
        // S3 verifies this on upload: a corrupted transfer is rejected.
        ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
        Metadata: { 'content-sha256': meta.sha256, 'row-count': String(meta.rowCount) },
        ...(this.opts.kmsKeyId
          ? { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: this.opts.kmsKeyId }
          : { ServerSideEncryption: 'AES256' }),
      }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    const c = await this.client();
    try {
      const res = await c.send(new c.GetObjectCommand({ Bucket: this.opts.bucket, Key: this.key(key) }));
      return res.Body ? Buffer.from(await res.Body.transformToByteArray()) : null;
    } catch (err) {
      if ((err as { name?: string }).name === 'NoSuchKey') return null;
      throw err;
    }
  }
}

/** A local directory: development, tests, and on-prem NFS. */
export class FileArchiveStore implements ArchiveStore {
  readonly location: string;
  constructor(private readonly dir: string) {
    this.location = `file://${path.resolve(dir)}`;
  }
  private file(key: string): string {
    const resolved = path.resolve(this.dir, key);
    if (!resolved.startsWith(path.resolve(this.dir) + path.sep)) throw new Error('archive key escapes the archive directory');
    return resolved;
  }
  async put(key: string, body: Buffer): Promise<void> {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, body);
    await rename(`${file}.tmp`, file);
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.file(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}

// ── Encoding ──────────────────────────────────────────────────────────────────

export type ArchivedRow = Record<string, unknown> & { id: string };

/** NDJSON, one row per line, gzipped. The hash covers the uncompressed text. */
export function encodeArchive(rows: ArchivedRow[]): { body: Buffer; sha256: string } {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  return { body: gzipSync(Buffer.from(text, 'utf8')), sha256: createHash('sha256').update(text, 'utf8').digest('hex') };
}

export function decodeArchive(body: Buffer): { rows: ArchivedRow[]; sha256: string } {
  const text = gunzipSync(body).toString('utf8');
  const rows = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as ArchivedRow);
  return { rows, sha256: createHash('sha256').update(text, 'utf8').digest('hex') };
}

export class ArchiveVerificationError extends Error {
  constructor(key: string, reason: string) {
    super(`archive ${key} failed verification: ${reason}`);
    this.name = 'ArchiveVerificationError';
  }
}

/** Read an object back and check it holds exactly `ids` with hash `sha256`. */
export async function verifyArchive(store: ArchiveStore, key: string, sha256: string, ids: string[]): Promise<void> {
  const body = await store.get(key);
  if (!body) throw new ArchiveVerificationError(key, 'object not found after upload');
  let decoded;
  try {
    decoded = decodeArchive(body);
  } catch (err) {
    throw new ArchiveVerificationError(key, `unreadable (${(err as Error).message})`);
  }
  if (decoded.sha256 !== sha256) throw new ArchiveVerificationError(key, 'SHA-256 mismatch');
  if (decoded.rows.length !== ids.length) {
    throw new ArchiveVerificationError(key, `expected ${ids.length} rows, found ${decoded.rows.length}`);
  }
  const want = new Set(ids);
  for (const r of decoded.rows) {
    if (!want.delete(r.id)) throw new ArchiveVerificationError(key, `unexpected row ${r.id}`);
  }
}

// ── Archiving ─────────────────────────────────────────────────────────────────

export interface ArchiveOptions {
  /** Rows with created_at (epoch ms) strictly before this are archived. */
  cutoffMs: number;
  /** Rows per object. */
  batchSize: number;
  /** Stop after this many objects (keeps one run bounded). */
  maxBatches: number;
  /** Count what would be archived; write and delete nothing. */
  dryRun?: boolean;
  now?: () => number;
}

export interface ArchiveRunResult {
  dryRun: boolean;
  objects: Array<{ key: string; rowCount: number; sha256: string }>;
  rowsArchived: number;
  /** Rows older than the cutoff still in the table (dry run: all of them). */
  remaining: number;
}

const BATCH_SQL = `
  SELECT row_to_json(t)::jsonb AS row
  FROM transactions t
  WHERE created_at < $1
  ORDER BY created_at, id
  LIMIT $2`;

function objectKey(rows: ArchivedRow[]): string {
  const first = Number(rows[0]!['created_at']);
  const d = new Date(first);
  const month = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const ids = createHash('sha256').update(rows.map((r) => r.id).join(',')).digest('hex').slice(0, 16);
  return `transactions/${month}/${first}-${ids}.ndjson.gz`;
}

export async function archiveTransactions(pool: Pool, store: ArchiveStore, opts: ArchiveOptions): Promise<ArchiveRunResult> {
  const now = opts.now ?? Date.now;
  const countOld = async () =>
    Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM transactions WHERE created_at < $1', [opts.cutoffMs])).rows[0]!.n);

  if (opts.dryRun) {
    return { dryRun: true, objects: [], rowsArchived: 0, remaining: await countOld() };
  }

  const objects: ArchiveRunResult['objects'] = [];
  let rowsArchived = 0;
  for (let i = 0; i < opts.maxBatches; i++) {
    const { rows } = await pool.query<{ row: ArchivedRow }>(BATCH_SQL, [opts.cutoffMs, opts.batchSize]);
    if (rows.length === 0) break;
    const batch = rows.map((r) => r.row);
    const ids = batch.map((r) => r.id);
    const { body, sha256 } = encodeArchive(batch);
    const key = objectKey(batch);

    // 1. Upload. 2. Read back and verify. Only then touch the table.
    await store.put(key, body, { sha256, rowCount: batch.length });
    await verifyArchive(store, key, sha256, ids);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const createdAt = batch.map((r) => Number(r['created_at']));
      await client.query(
        `INSERT INTO transaction_archive_manifest
           (object_key, store_location, sha256, row_count, min_created_at, max_created_at, archived_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [key, store.location, sha256, batch.length, Math.min(...createdAt), Math.max(...createdAt), now()],
      );
      await client.query(
        `INSERT INTO transaction_archive_index (id, tx_hash, api_key_id, created_at, object_key)
         SELECT r->>'id', r->>'tx_hash', r->>'api_key_id', (r->>'created_at')::bigint, $2
         FROM jsonb_array_elements($1::jsonb) AS r`,
        [JSON.stringify(batch), key],
      );
      // Delete a row only if it is still exactly what was archived.
      const deleted = await client.query(
        `DELETE FROM transactions t
         USING jsonb_array_elements($1::jsonb) AS r
         WHERE t.id = r->>'id' AND row_to_json(t)::jsonb = r`,
        [JSON.stringify(batch)],
      );
      // A row changed or vanished between read and delete: keep everything.
      if (deleted.rowCount !== ids.length) {
        throw new Error(`expected to delete ${ids.length} rows from ${key}, deleted ${deleted.rowCount}; rolled back`);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    objects.push({ key, rowCount: batch.length, sha256 });
    rowsArchived += batch.length;
  }
  return { dryRun: false, objects, rowsArchived, remaining: await countOld() };
}

// ── Lookup ────────────────────────────────────────────────────────────────────

export interface ArchivedTransactionRef {
  id: string;
  txHash: string | null;
  apiKeyId: string | null;
  objectKey: string;
  archivedAt: number;
}

/**
 * Lookup stub: is this transaction (by id or hash) in cold storage, and where?
 * Pass `apiKeyId` to restrict to one tenant's rows.
 */
export async function findArchivedTransaction(
  pool: Pool,
  idOrHash: string,
  apiKeyId?: string,
): Promise<ArchivedTransactionRef | null> {
  const { rows } = await pool.query<{ id: string; tx_hash: string | null; api_key_id: string | null; object_key: string; archived_at: string }>(
    `SELECT i.id, i.tx_hash, i.api_key_id, i.object_key, m.archived_at
     FROM transaction_archive_index i JOIN transaction_archive_manifest m USING (object_key)
     WHERE (i.id = $1 OR i.tx_hash = $1) AND ($2::text IS NULL OR i.api_key_id = $2)
     LIMIT 1`,
    [idOrHash, apiKeyId ?? null],
  );
  const r = rows[0];
  return r ? { id: r.id, txHash: r.tx_hash, apiKeyId: r.api_key_id, objectKey: r.object_key, archivedAt: Number(r.archived_at) } : null;
}

/** The archived row itself, read from object storage. */
export async function fetchArchivedTransaction(pool: Pool, store: ArchiveStore, idOrHash: string, apiKeyId?: string): Promise<ArchivedRow | null> {
  const ref = await findArchivedTransaction(pool, idOrHash, apiKeyId);
  if (!ref) return null;
  const body = await store.get(ref.objectKey);
  if (!body) throw new Error(`archive object ${ref.objectKey} is missing`);
  return decodeArchive(body).rows.find((r) => r.id === ref.id) ?? null;
}

// ── Restore ───────────────────────────────────────────────────────────────────

/**
 * Put an archived object's rows back into `transactions`. The object is
 * checked against the manifest's SHA-256 first. Rows already present are left
 * alone (ON CONFLICT DO NOTHING), so a restore can be re-run safely.
 */
export async function restoreArchive(pool: Pool, store: ArchiveStore, key: string): Promise<{ restored: number; alreadyPresent: number }> {
  const manifest = await pool.query<{ sha256: string; row_count: number; restored_at: string | null }>(
    'SELECT sha256, row_count, restored_at FROM transaction_archive_manifest WHERE object_key = $1',
    [key],
  );
  const m = manifest.rows[0];
  if (!m) throw new Error(`no archive manifest for ${key}`);
  const body = await store.get(key);
  if (!body) throw new Error(`archive object ${key} is missing`);
  const { rows, sha256 } = decodeArchive(body);
  if (sha256 !== m.sha256 || rows.length !== Number(m.row_count)) {
    throw new ArchiveVerificationError(key, 'does not match its manifest; not restoring');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO transactions
       SELECT * FROM jsonb_populate_recordset(NULL::transactions, $1::jsonb)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(rows)],
    );
    await client.query('DELETE FROM transaction_archive_index WHERE object_key = $1', [key]);
    await client.query('UPDATE transaction_archive_manifest SET restored_at = $2 WHERE object_key = $1', [key, Date.now()]);
    await client.query('COMMIT');
    return { restored: ins.rowCount ?? 0, alreadyPresent: rows.length - (ins.rowCount ?? 0) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── Configuration ─────────────────────────────────────────────────────────────

/** The store named by the environment: S3 when ARCHIVE_S3_BUCKET is set, else ARCHIVE_DIR. */
export function archiveStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ArchiveStore {
  if (env.ARCHIVE_S3_BUCKET) {
    return new S3ArchiveStore({
      bucket: env.ARCHIVE_S3_BUCKET,
      prefix: env.ARCHIVE_S3_PREFIX ?? 'bridge-archive/',
      region: env.ARCHIVE_S3_REGION || env.AWS_REGION,
      endpoint: env.ARCHIVE_S3_ENDPOINT || undefined,
      kmsKeyId: env.ARCHIVE_S3_KMS_KEY_ID || undefined,
    });
  }
  if (env.ARCHIVE_DIR) return new FileArchiveStore(env.ARCHIVE_DIR);
  throw new Error('set ARCHIVE_S3_BUCKET (or ARCHIVE_DIR for a local directory) to archive transactions');
}
