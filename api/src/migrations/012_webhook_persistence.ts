import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 012: columns the Postgres webhook repository reads and writes.
 *
 * Was `007_webhook_persistence`, which shared its version with
 * `007_audit_log_event_types` and was never registered in scripts/migrate.ts,
 * so databases built by `npm run migrate` never got these columns (#1194).
 * Every statement is IF NOT EXISTS, so it is safe on a database that got them
 * some other way.
 */
export const migration012: Migration = {
  version: '012',
  name: 'webhook_persistence',

  async up(client) {
    await runDDLOnClient(`
      ALTER TABLE webhook_registrations
        ADD COLUMN IF NOT EXISTS api_key_id TEXT,
        ADD COLUMN IF NOT EXISTS secret TEXT;

      CREATE INDEX IF NOT EXISTS idx_webhook_registrations_api_key_id
        ON webhook_registrations (api_key_id);

      ALTER TABLE webhook_delivery_log
        ADD COLUMN IF NOT EXISTS webhook_url TEXT NOT NULL DEFAULT '';

      ALTER TABLE webhook_dlq
        ADD COLUMN IF NOT EXISTS attempts JSONB NOT NULL DEFAULT '[]'::jsonb;
    `, client);
  },

  async down(client) {
    await runDDLOnClient(`
      ALTER TABLE webhook_dlq DROP COLUMN IF EXISTS attempts;
      ALTER TABLE webhook_delivery_log DROP COLUMN IF EXISTS webhook_url;
      DROP INDEX IF EXISTS idx_webhook_registrations_api_key_id;
      ALTER TABLE webhook_registrations DROP COLUMN IF EXISTS secret;
      ALTER TABLE webhook_registrations DROP COLUMN IF EXISTS api_key_id;
    `, client);
  },
};
