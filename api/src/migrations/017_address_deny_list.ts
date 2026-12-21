import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/** Migration 017: admin address deny list (#1182). 010-016 are taken by open PRs. */
export const migration017: Migration = {
  version: '017',
  name: 'address_deny_list',
  async up(client: PoolClient) {
    await runDDLOnClient(
      `CREATE TABLE IF NOT EXISTS address_deny_list (
         address   TEXT PRIMARY KEY,
         reason    TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
         added_by  TEXT NOT NULL,
         added_at  TIMESTAMPTZ NOT NULL DEFAULT now()
       );`,
      client,
    );
  },
  async down(client: PoolClient) {
    await runDDLOnClient('DROP TABLE IF EXISTS address_deny_list;', client);
  },
};
