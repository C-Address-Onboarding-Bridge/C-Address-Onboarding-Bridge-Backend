/**
 * Transaction cold storage on real Postgres (#1201): verified before
 * deletion, findable, restorable. Skipped unless TEST_DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ArchiveVerificationError,
  FileArchiveStore,
  archiveTransactions,
  decodeArchive,
  fetchArchivedTransaction,
  findArchivedTransaction,
  restoreArchive,
  type ArchiveStore,
} from '../../services/transactionArchive';
import { migration014 } from '../../migrations/014_transaction_archive';

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DB = `archive_${process.pid}_${Date.now()}`;
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-01T00:00:00Z');

/** Same columns as migrations 001 + 009. */
const TRANSACTIONS = `
  CREATE TABLE transactions (
    id TEXT PRIMARY KEY, tx_hash TEXT UNIQUE NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','success','failed')),
    source_addr TEXT NOT NULL, target_addr TEXT NOT NULL, token_addr TEXT NOT NULL, amount TEXT NOT NULL,
    fee_bps INTEGER NOT NULL DEFAULT 30, explorer_url TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
    api_key_id TEXT NOT NULL DEFAULT 'legacy')`;

describe.skipIf(!ADMIN_URL)('transaction archive (real Postgres)', () => {
  let pool: Pool;
  let dir: string;
  let store: FileArchiveStore;

  async function seed() {
    await pool.query('TRUNCATE transaction_archive_index, transaction_archive_manifest, transactions');
    // 5 rows 400 days old (two tenants), 2 rows 10 days old.
    const rows: Array<[string, number, string]> = [
      ['old-1', NOW - 400 * DAY, 'tenant-a'], ['old-2', NOW - 401 * DAY, 'tenant-a'], ['old-3', NOW - 402 * DAY, 'tenant-b'],
      ['old-4', NOW - 403 * DAY, 'tenant-b'], ['old-5', NOW - 404 * DAY, 'tenant-a'],
      ['new-1', NOW - 10 * DAY, 'tenant-a'], ['new-2', NOW - 11 * DAY, 'tenant-b'],
    ];
    for (const [id, ts, tenant] of rows) {
      await pool.query(
        `INSERT INTO transactions (id, tx_hash, status, source_addr, target_addr, token_addr, amount, explorer_url, created_at, updated_at, api_key_id)
         VALUES ($1, $2, 'success', 'GSRC', 'CDST', 'native', '1000', NULL, $3, $3, $4)`,
        [id, `hash-${id}`, ts, tenant],
      );
    }
  }
  const ids = async () => (await pool.query<{ id: string }>('SELECT id FROM transactions ORDER BY id')).rows.map((r) => r.id);
  const opts = { cutoffMs: NOW - 365 * DAY, batchSize: 2, maxBatches: 10, now: () => NOW };

  beforeAll(async () => {
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB} ENCODING 'UTF8' TEMPLATE template0`);
    await admin.end();
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${DB}`;
    pool = new Pool({ connectionString: u.toString() });
    await pool.query(TRANSACTIONS);
    const c = await pool.connect();
    try {
      await migration014.up(c);
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'tx-archive-'));
    store = new FileArchiveStore(dir);
    await seed();
  });

  it('dry run counts and changes nothing', async () => {
    const r = await archiveTransactions(pool, store, { ...opts, dryRun: true });
    expect(r).toEqual({ dryRun: true, objects: [], rowsArchived: 0, remaining: 5 });
    expect(await ids()).toHaveLength(7);
  });

  it('archives only rows past retention, in verified objects, and records where they went', async () => {
    const r = await archiveTransactions(pool, store, opts);
    expect(r.rowsArchived).toBe(5);
    expect(r.remaining).toBe(0);
    expect(r.objects.map((o) => o.rowCount)).toEqual([2, 2, 1]);
    expect(await ids()).toEqual(['new-1', 'new-2']);

    // Every object holds exactly what the manifest says.
    for (const o of r.objects) {
      const decoded = decodeArchive((await store.get(o.key))!);
      expect(decoded.sha256).toBe(o.sha256);
      expect(decoded.rows).toHaveLength(o.rowCount);
    }
    const manifest = await pool.query('SELECT count(*)::int AS n, sum(row_count)::int AS rows FROM transaction_archive_manifest');
    expect(manifest.rows[0]).toEqual({ n: 3, rows: 5 });
    expect(r.objects[0]!.key).toMatch(/^transactions\/2025\/\d\d\/\d+-[0-9a-f]{16}\.ndjson\.gz$/);
  });

  it('never deletes when the uploaded object does not verify', async () => {
    const corrupting: ArchiveStore = {
      location: 'mem://corrupt',
      put: async (key, body, meta) => store.put(key, Buffer.concat([body.subarray(0, body.length - 4), Buffer.from('xxxx')]), meta),
      get: (key) => store.get(key),
    };
    await expect(archiveTransactions(pool, corrupting, opts)).rejects.toBeInstanceOf(ArchiveVerificationError);
    expect(await ids()).toHaveLength(7);
    expect((await pool.query('SELECT count(*)::int AS n FROM transaction_archive_manifest')).rows[0].n).toBe(0);

    const losing: ArchiveStore = { location: 'mem://void', put: async () => {}, get: async () => null };
    await expect(archiveTransactions(pool, losing, opts)).rejects.toThrow(/object not found after upload/);
    expect(await ids()).toHaveLength(7);
  });

  it('keeps a row that changed between export and delete', async () => {
    const racing: ArchiveStore = {
      location: store.location,
      put: (k, b, m) => store.put(k, b, m),
      get: async (k) => {
        // Someone updates an exported row after the upload, before the delete.
        await pool.query(`UPDATE transactions SET status = 'failed' WHERE id = 'old-5'`);
        return store.get(k);
      },
    };
    await expect(archiveTransactions(pool, racing, { ...opts, maxBatches: 1 })).rejects.toThrow(/rolled back/);
    expect(await ids()).toContain('old-5');
    expect((await pool.query('SELECT count(*)::int AS n FROM transaction_archive_index')).rows[0].n).toBe(0);
  });

  it('looks archived transactions up by id or hash, optionally per tenant, and reads them back', async () => {
    await archiveTransactions(pool, store, opts);
    const ref = await findArchivedTransaction(pool, 'hash-old-3');
    expect(ref).toMatchObject({ id: 'old-3', txHash: 'hash-old-3', apiKeyId: 'tenant-b', archivedAt: NOW });
    expect(await findArchivedTransaction(pool, 'old-3', 'tenant-a')).toBeNull();
    expect(await findArchivedTransaction(pool, 'new-1')).toBeNull();
    const row = await fetchArchivedTransaction(pool, store, 'old-3');
    expect(row).toMatchObject({ id: 'old-3', tx_hash: 'hash-old-3', amount: '1000', explorer_url: null, api_key_id: 'tenant-b' });
  });

  it('restores an object exactly, and a second restore is harmless', async () => {
    const before = (await pool.query(`SELECT row_to_json(t)::jsonb AS r FROM transactions t WHERE id LIKE 'old-%' ORDER BY id`)).rows;
    const { objects } = await archiveTransactions(pool, store, opts);
    for (const o of objects) await restoreArchive(pool, store, o.key);
    const after = (await pool.query(`SELECT row_to_json(t)::jsonb AS r FROM transactions t WHERE id LIKE 'old-%' ORDER BY id`)).rows;
    expect(after).toEqual(before);
    expect(await findArchivedTransaction(pool, 'old-1')).toBeNull();
    expect(await restoreArchive(pool, store, objects[0]!.key)).toEqual({ restored: 0, alreadyPresent: 2 });
  });

  it('refuses to restore an object that no longer matches its manifest', async () => {
    const { objects } = await archiveTransactions(pool, store, opts);
    const key = objects[0]!.key;
    const tampered = (await store.get(key))!;
    const other = (await store.get(objects[1]!.key))!;
    await store.put(key, other, { sha256: 'x', rowCount: 2 });
    await expect(restoreArchive(pool, store, key)).rejects.toThrow(/does not match its manifest/);
    expect(tampered.equals(other)).toBe(false);
  });

  it('the file store will not write outside its directory', async () => {
    await expect(store.put('../escape.gz', Buffer.from('x'), { sha256: 'x', rowCount: 1 })).rejects.toThrow(/escapes/);
  });
});
