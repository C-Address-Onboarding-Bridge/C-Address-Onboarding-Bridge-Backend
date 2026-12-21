import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 016: per-tenant data exports (#1185).
 *
 * The finished export (gzipped JSON) is kept in `content` until expires_at,
 * then the expiry sweep deletes the bytes and marks the row expired. Storing
 * it in Postgres means any replica can serve the download.
 */
export const migration016: Migration = {
  version: '016',
  name: 'tenant_data_exports',

  async up(client: PoolClient) {
    await runDDLOnClient(
      `
      CREATE TABLE IF NOT EXISTS tenant_data_exports (
        id            TEXT PRIMARY KEY,
        api_key_id    TEXT        NOT NULL,
        status        TEXT        NOT NULL CHECK (status IN ('pending','running','ready','failed','expired')),
        requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        started_at    TIMESTAMPTZ,
        completed_at  TIMESTAMPTZ,
        expires_at    TIMESTAMPTZ,
        locked_until  TIMESTAMPTZ,
        attempts      INTEGER     NOT NULL DEFAULT 0,
        error         TEXT,
        size_bytes    INTEGER,
        sha256        TEXT,
        summary       JSONB,
        content       BYTEA
      );
      -- One export in flight per tenant.
      CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_data_exports_active
        ON tenant_data_exports (api_key_id) WHERE status IN ('pending','running');
      CREATE INDEX IF NOT EXISTS idx_tenant_data_exports_tenant ON tenant_data_exports (api_key_id, requested_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tenant_data_exports_expires ON tenant_data_exports (expires_at) WHERE status = 'ready';
      `,
      client,
    );
  },

  async down(client: PoolClient) {
    await runDDLOnClient('DROP TABLE IF EXISTS tenant_data_exports;', client);
  },
};
