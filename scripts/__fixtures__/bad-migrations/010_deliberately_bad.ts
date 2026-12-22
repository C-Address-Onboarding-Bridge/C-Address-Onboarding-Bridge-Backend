// A deliberately bad migration: the migration linter (#1195) must reject it.
// It is a fixture for scripts/check-expand-only-migrations.test.mjs, not a real migration.
import { Migration, runDDLOnClient } from '../../../api/src/migrations/runner';

export const migration010: Migration = {
  version: '010',
  name: 'deliberately_bad',
  async up(client) {
    await runDDLOnClient(`
      ALTER TABLE transactions DROP COLUMN explorer_url;
      ALTER TABLE transactions RENAME COLUMN amount TO amount_stroops;
      ALTER TABLE transactions ALTER COLUMN fee_bps SET NOT NULL;
      ALTER TABLE transactions ADD COLUMN memo TEXT NOT NULL;
      CREATE INDEX idx_transactions_target ON transactions (target_addr);
    `, client);
  },
  async down() {},
};
