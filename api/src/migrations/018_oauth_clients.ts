import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/** Migration 018: OAuth2 client-credentials clients and tokens (#1183). Secrets and tokens are stored as SHA-256 only. */
export const migration018: Migration = {
  version: '018',
  name: 'oauth_clients',
  async up(client: PoolClient) {
    await runDDLOnClient(
      `CREATE TABLE IF NOT EXISTS oauth_clients (
         client_id      TEXT PRIMARY KEY,
         secret_hash    TEXT NOT NULL,
         name           TEXT NOT NULL,
         tenant_key_id  TEXT NOT NULL,
         scopes         TEXT[] NOT NULL,
         created_by     TEXT NOT NULL,
         created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
         revoked_at     TIMESTAMPTZ
       );
       CREATE INDEX IF NOT EXISTS idx_oauth_clients_tenant ON oauth_clients (tenant_key_id);
       CREATE TABLE IF NOT EXISTS oauth_tokens (
         token_hash     TEXT PRIMARY KEY,
         client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id),
         tenant_key_id  TEXT NOT NULL,
         scopes         TEXT[] NOT NULL,
         issued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
         expires_at     TIMESTAMPTZ NOT NULL,
         revoked_at     TIMESTAMPTZ
       );
       CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens (client_id);
       CREATE INDEX IF NOT EXISTS idx_oauth_tokens_tenant ON oauth_tokens (tenant_key_id);
       CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens (expires_at);`,
      client,
    );
  },
  async down(client: PoolClient) {
    await runDDLOnClient('DROP TABLE IF EXISTS oauth_tokens; DROP TABLE IF EXISTS oauth_clients;', client);
  },
};
