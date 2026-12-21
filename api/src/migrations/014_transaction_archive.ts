import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 014: bookkeeping for transaction cold storage (#1201).
 *
 * - transaction_archive_manifest: one row per archive object, with the
 *   SHA-256 that a restore re-checks.
 * - transaction_archive_index: one row per archived transaction, so lookups
 *   by id or hash (optionally per tenant) need no object storage access.
 */
export const migration014: Migration = {
  version: '014',
  name: 'transaction_archive',

  async up(client) {
    await runDDLOnClient(`
      CREATE TABLE IF NOT EXISTS transaction_archive_manifest (
        object_key      TEXT    PRIMARY KEY,
        store_location  TEXT    NOT NULL,
        sha256          TEXT    NOT NULL,
        row_count       INTEGER NOT NULL CHECK (row_count > 0),
        min_created_at  BIGINT  NOT NULL,
        max_created_at  BIGINT  NOT NULL,
        archived_at     BIGINT  NOT NULL,
        restored_at     BIGINT
      );

      CREATE TABLE IF NOT EXISTS transaction_archive_index (
        id          TEXT   PRIMARY KEY,
        tx_hash     TEXT,
        api_key_id  TEXT,
        created_at  BIGINT NOT NULL,
        object_key  TEXT   NOT NULL REFERENCES transaction_archive_manifest (object_key)
      );

      CREATE INDEX IF NOT EXISTS idx_transaction_archive_index_hash
        ON transaction_archive_index (tx_hash);
      CREATE INDEX IF NOT EXISTS idx_transaction_archive_index_object
        ON transaction_archive_index (object_key);
      CREATE INDEX IF NOT EXISTS idx_transactions_created_at
        ON transactions (created_at);
    `, client);
  },

  async down(client) {
    await runDDLOnClient(`
      DROP INDEX IF EXISTS idx_transactions_created_at;
      DROP TABLE IF EXISTS transaction_archive_index;
      DROP TABLE IF EXISTS transaction_archive_manifest;
    `, client);
  },
};
