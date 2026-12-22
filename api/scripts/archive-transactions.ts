#!/usr/bin/env tsx
/**
 * Transaction cold storage (#1201). See docs/transaction-archive.md.
 *
 *   npx tsx scripts/archive-transactions.ts archive [--dry-run]   archive rows past retention
 *   npx tsx scripts/archive-transactions.ts lookup <id-or-hash>   where is this transaction?
 *   npx tsx scripts/archive-transactions.ts show <id-or-hash>     print the archived row
 *   npx tsx scripts/archive-transactions.ts restore <object-key>  put an object's rows back
 *
 * Store: ARCHIVE_S3_BUCKET (+ ARCHIVE_S3_PREFIX, ARCHIVE_S3_REGION,
 * ARCHIVE_S3_ENDPOINT, ARCHIVE_S3_KMS_KEY_ID), or ARCHIVE_DIR for a local
 * directory. Retention: TRANSACTION_RETENTION_DAYS (default 365).
 */
import { closePool, getPool } from '../src/services/db';
import {
  archiveStoreFromEnv,
  archiveTransactions,
  fetchArchivedTransaction,
  findArchivedTransaction,
  restoreArchive,
} from '../src/services/transactionArchive';

const DAY_MS = 86_400_000;

async function main() {
  const [command, arg] = process.argv.slice(2);
  const pool = getPool();
  if (!pool) throw new Error('DATABASE_URL is not configured');

  switch (command) {
    case 'archive': {
      const days = parseInt(process.env.TRANSACTION_RETENTION_DAYS || '365', 10);
      if (!Number.isFinite(days) || days < 30) throw new Error('TRANSACTION_RETENTION_DAYS must be at least 30');
      const result = await archiveTransactions(pool, archiveStoreFromEnv(), {
        cutoffMs: Date.now() - days * DAY_MS,
        batchSize: parseInt(process.env.ARCHIVE_BATCH_SIZE || '5000', 10),
        maxBatches: parseInt(process.env.ARCHIVE_MAX_BATCHES || '100', 10),
        dryRun: process.argv.includes('--dry-run'),
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'lookup':
      if (!arg) throw new Error('usage: lookup <id-or-hash>');
      console.log(JSON.stringify(await findArchivedTransaction(pool, arg), null, 2));
      break;
    case 'show':
      if (!arg) throw new Error('usage: show <id-or-hash>');
      console.log(JSON.stringify(await fetchArchivedTransaction(pool, archiveStoreFromEnv(), arg), null, 2));
      break;
    case 'restore':
      if (!arg) throw new Error('usage: restore <object-key>');
      console.log(JSON.stringify(await restoreArchive(pool, archiveStoreFromEnv(), arg), null, 2));
      break;
    default:
      throw new Error('usage: archive [--dry-run] | lookup <id-or-hash> | show <id-or-hash> | restore <object-key>');
  }
}

main()
  .catch((err) => {
    console.error(`[archive] ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => closePool());
