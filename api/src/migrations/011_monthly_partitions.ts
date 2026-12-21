import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 011 — monthly range partitioning, expand step (#1196).
 *
 * `transactions` and `audit_log_entries` cannot be turned into partitioned
 * tables in place, and swapping them in one release would break the
 * blue/green color still serving traffic (docs/expand-contract-migrations.md).
 * So this migration only *adds*:
 *
 *   - `transactions_partitioned` and `audit_log_entries_partitioned`, with the
 *     same columns, partitioned by month on `created_at` (epoch ms), each with
 *     a DEFAULT partition so no insert can fail for want of a month;
 *   - triggers that mirror every write on the live tables into them.
 *
 * Partitions are created ahead of time by the `partition-maintenance` job,
 * which also moves historical rows out of the DEFAULT partition and copies
 * pre-existing rows across (services/partitions.ts). The swap — renaming the
 * partitioned tables into place — is a separate contract migration in a later
 * release, once the backfill reports done. See docs/database.md.
 *
 * Primary keys must include the partition key, so they become (id, created_at)
 * and (sequence, created_at). Uniqueness of `tx_hash`, `id` and `hash` alone
 * stays enforced by the live tables until the swap.
 */

export const PARTITIONED = {
  transactions: { parent: 'transactions_partitioned', key: ['id', 'created_at'] },
  audit_log_entries: { parent: 'audit_log_entries_partitioned', key: ['sequence', 'created_at'] },
} as const;

const tenantVisible = `
  COALESCE(current_setting('app.rls_enforce', true), '') <> 'on'
  OR current_setting('app.rls_bypass', true) = 'on'
  OR api_key_id = NULLIF(current_setting('app.tenant_id', true), '')
`;

export const migration011: Migration = {
  version: '011',
  name: 'monthly_partitions',

  async up(client: PoolClient) {
    await runDDLOnClient(
      `
      CREATE TABLE IF NOT EXISTS transactions_partitioned
        (LIKE transactions INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
        PARTITION BY RANGE (created_at);
      ALTER TABLE transactions_partitioned
        ADD CONSTRAINT transactions_partitioned_pkey PRIMARY KEY (id, created_at);
      CREATE TABLE IF NOT EXISTS transactions_partitioned_default
        PARTITION OF transactions_partitioned DEFAULT;
      CREATE INDEX IF NOT EXISTS idx_tx_part_hash ON transactions_partitioned (tx_hash);
      CREATE INDEX IF NOT EXISTS idx_tx_part_tenant_time ON transactions_partitioned (api_key_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tx_part_status_time ON transactions_partitioned (status, created_at);

      -- Same tenant isolation as the live table (#1198), so the copy is not a side door.
      ALTER TABLE transactions_partitioned ENABLE ROW LEVEL SECURITY;
      ALTER TABLE transactions_partitioned FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation ON transactions_partitioned
        USING (${tenantVisible}) WITH CHECK (${tenantVisible});

      CREATE TABLE IF NOT EXISTS audit_log_entries_partitioned
        (LIKE audit_log_entries INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
        PARTITION BY RANGE (created_at);
      ALTER TABLE audit_log_entries_partitioned
        ADD CONSTRAINT audit_log_entries_partitioned_pkey PRIMARY KEY (sequence, created_at);
      CREATE TABLE IF NOT EXISTS audit_log_entries_partitioned_default
        PARTITION OF audit_log_entries_partitioned DEFAULT;
      CREATE INDEX IF NOT EXISTS idx_audit_part_type_time ON audit_log_entries_partitioned (event_type, created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_part_actor_time ON audit_log_entries_partitioned (actor, created_at);

      -- Dual write: every change to a live table is mirrored. The copy runs in the
      -- writer's transaction, so the two can never disagree.
      CREATE OR REPLACE FUNCTION mirror_transactions_to_partitioned() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          DELETE FROM transactions_partitioned WHERE id = OLD.id AND created_at = OLD.created_at;
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          -- By column name, not position, so a column added to or dropped from
          -- the live table cannot break writes to it.
          INSERT INTO transactions_partitioned
            SELECT * FROM jsonb_populate_record(NULL::transactions_partitioned, to_jsonb(NEW));
          RETURN NEW;
        END IF;
        RETURN OLD;
      END $$;
      DROP TRIGGER IF EXISTS trg_mirror_transactions ON transactions;
      CREATE TRIGGER trg_mirror_transactions
        AFTER INSERT OR UPDATE OR DELETE ON transactions
        FOR EACH ROW EXECUTE FUNCTION mirror_transactions_to_partitioned();

      CREATE OR REPLACE FUNCTION mirror_audit_log_to_partitioned() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP IN ('UPDATE', 'DELETE') THEN
          DELETE FROM audit_log_entries_partitioned
            WHERE sequence = OLD.sequence AND created_at = OLD.created_at;
        END IF;
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
          INSERT INTO audit_log_entries_partitioned
            SELECT * FROM jsonb_populate_record(NULL::audit_log_entries_partitioned, to_jsonb(NEW));
          RETURN NEW;
        END IF;
        RETURN OLD;
      END $$;
      DROP TRIGGER IF EXISTS trg_mirror_audit_log ON audit_log_entries;
      CREATE TRIGGER trg_mirror_audit_log
        AFTER INSERT OR UPDATE OR DELETE ON audit_log_entries
        FOR EACH ROW EXECUTE FUNCTION mirror_audit_log_to_partitioned();
    `,
      client,
    );
  },

  async down(client: PoolClient) {
    await runDDLOnClient(
      `
      DROP TRIGGER IF EXISTS trg_mirror_audit_log ON audit_log_entries;
      DROP TRIGGER IF EXISTS trg_mirror_transactions ON transactions;
      DROP FUNCTION IF EXISTS mirror_audit_log_to_partitioned();
      DROP FUNCTION IF EXISTS mirror_transactions_to_partitioned();
      DROP TABLE IF EXISTS audit_log_entries_partitioned;
      DROP TABLE IF EXISTS transactions_partitioned;
    `,
      client,
    );
  },
};
