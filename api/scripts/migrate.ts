#!/usr/bin/env tsx
// Usage:
//   npx tsx scripts/migrate.ts             — apply all pending migrations
//   npx tsx scripts/migrate.ts rollback    — revert the last migration
//   npx tsx scripts/migrate.ts rollback 3  — revert the last 3 migrations
//   npx tsx scripts/migrate.ts status      — show applied / pending migrations
//   npx tsx scripts/migrate.ts seed        — insert dev seed data (non-production only)

import { migrationRunner } from '../src/migrations/runner';
import { migration001 } from '../src/migrations/001_initial_schema';
import { migration002 } from '../src/migrations/002_api_keys_schema';
import { migration003 } from '../src/migrations/003_analytics_schema';
import { migration004 } from '../src/migrations/004_integrity_audit_log';
import { migration005 } from '../src/migrations/005_query_optimization_indexes';
import { migration006 } from '../src/migrations/006_provider_orders';
import { migration007 } from '../src/migrations/007_audit_log_event_types';
import { migration008 } from '../src/migrations/008_drop_redundant_indexes';
import { migration009 } from '../src/migrations/009_transactions_api_key_id';
import { migration012 } from '../src/migrations/012_webhook_persistence';
import { migration013 } from '../src/migrations/013_audit_event_types';
import { migration014 } from '../src/migrations/014_transaction_archive';

migrationRunner
  .register(migration001)
  .register(migration002)
  .register(migration003)
  .register(migration004)
  .register(migration005)
  .register(migration006)
  .register(migration007)
  .register(migration008)
  .register(migration009)
  // 010 and 011 are taken by an open PR (#1307); 012/013 are the renumbered
  // duplicates of 007 and 005 (#1194).
  .register(migration012)
  .register(migration013)
  .register(migration014);

const [command = 'migrate', arg] = process.argv.slice(2);

async function main() {
  switch (command) {
    case 'migrate': {
      const { applied, skipped } = await migrationRunner.migrate();
      if (applied.length === 0) {
        console.log('[migrate] already up to date');
      } else {
        console.log(`[migrate] applied: ${applied.join(', ')}`);
      }
      if (skipped.length) {
        console.log(`[migrate] skipped (already applied): ${skipped.join(', ')}`);
      }
      break;
    }

    case 'rollback': {
      const steps = parseInt(arg || '1', 10);
      const reverted = await migrationRunner.rollback(steps);
      if (reverted.length === 0) {
        console.log('[migrate] nothing to roll back');
      } else {
        console.log(`[migrate] rolled back: ${reverted.join(', ')}`);
      }
      break;
    }

    case 'status': {
      const rows = await migrationRunner.status();
      console.log('\nMigration Status:');
      console.log('─'.repeat(50));
      for (const row of rows) {
        const marker = row.status === 'applied' ? '✓' : '○';
        console.log(`${marker}  [${row.version}] ${row.name}  (${row.status})`);
      }
      console.log('─'.repeat(50) + '\n');
      break;
    }

    case 'seed': {
      const { runSeed } = await import('../src/migrations/seed');
      if (typeof runSeed === 'function') await runSeed();
      break;
    }

    default:
      console.error(`[migrate] unknown command: ${command}`);
      console.error('usage: migrate [migrate|rollback|status|seed] [steps]');
      process.exit(1);
  }
}

main().catch((err) => {
  console.error('[migrate] fatal:', err);
  process.exit(1);
});
