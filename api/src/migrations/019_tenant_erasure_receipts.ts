import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/** Migration 019: erasure receipts for tenant offboarding (#1186). Receipts hold counts and ids, never erased data. */
export const migration019: Migration = {
  version: '019',
  name: 'tenant_erasure_receipts',
  async up(client: PoolClient) {
    await runDDLOnClient(
      `CREATE TABLE IF NOT EXISTS tenant_erasure_receipts (
         receipt_id     TEXT PRIMARY KEY,
         tenant_key_id  TEXT NOT NULL,
         pseudonym      TEXT NOT NULL,
         requested_by   TEXT NOT NULL,
         reason         TEXT NOT NULL,
         receipt        JSONB NOT NULL,
         sha256         TEXT NOT NULL,
         created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
       );
       CREATE INDEX IF NOT EXISTS idx_tenant_erasure_receipts_tenant ON tenant_erasure_receipts (tenant_key_id);`,
      client,
    );
  },
  async down(client: PoolClient) {
    await runDDLOnClient('DROP TABLE IF EXISTS tenant_erasure_receipts;', client);
  },
};
