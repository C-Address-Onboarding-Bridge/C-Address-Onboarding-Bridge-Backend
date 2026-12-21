import type { PoolClient } from 'pg';
import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 015: transactional outbox (#1187).
 *
 * Producers insert into event_outbox in the same database transaction as the
 * state change, so an event exists if and only if the change committed. The
 * relay worker leases rows (locked_until), delivers them and marks them
 * delivered; a crashed worker's lease simply expires.
 *
 * Numbered 015 because 010-014 are taken by open PRs (#1307, #1309).
 */
export const migration015: Migration = {
  version: '015',
  name: 'event_outbox',

  async up(client: PoolClient) {
    await runDDLOnClient(
      `
      CREATE TABLE IF NOT EXISTS event_outbox (
        id            BIGSERIAL PRIMARY KEY,
        api_key_id    TEXT        NOT NULL,
        event_type    TEXT        NOT NULL,
        payload       JSONB       NOT NULL,
        dedupe_key    TEXT,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        available_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        attempts      INTEGER     NOT NULL DEFAULT 0,
        locked_by     TEXT,
        locked_until  TIMESTAMPTZ,
        delivered_at  TIMESTAMPTZ,
        failed_at     TIMESTAMPTZ,
        last_error    TEXT
      );
      -- One event per business fact, even if the producer retries its transaction.
      CREATE UNIQUE INDEX IF NOT EXISTS uq_event_outbox_dedupe ON event_outbox (dedupe_key) WHERE dedupe_key IS NOT NULL;
      -- The relay's claim query: pending rows in id order.
      CREATE INDEX IF NOT EXISTS idx_event_outbox_pending ON event_outbox (available_at, id)
        WHERE delivered_at IS NULL AND failed_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_event_outbox_delivered_at ON event_outbox (delivered_at) WHERE delivered_at IS NOT NULL;
      `,
      client,
    );
  },

  async down(client: PoolClient) {
    await runDDLOnClient('DROP TABLE IF EXISTS event_outbox;', client);
  },
};
