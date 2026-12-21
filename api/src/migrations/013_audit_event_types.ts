import { Migration, runDDLOnClient } from './runner';

/**
 * Migration 013: the audit_log_entries.event_type CHECK constraint covering
 * every AuditEventType, including `server_start`.
 *
 * Was `005_audit_event_types`, which shared its version with
 * `005_query_optimization_indexes` and was never registered (#1194). It must
 * run after 007_audit_log_event_types, which sets a narrower list (no
 * server_start), so it moves to the end rather than staying at 005.
 */

const EVENT_TYPES = [
  'transaction_submission',
  'transaction_submission_result',
  'transaction_prepared',
  'batch_transaction_submission_result',
  'timelocked_transaction_submission_result',
  'timelocked_claim_result',
  'direct_transaction_submission_result',
  'fee_withdrawal',
  'admin_operation',
  'webhook_delivery',
  'server_start',
] as const;

export const migration013: Migration = {
  version: '013',
  name: 'audit_event_types',

  async up(client) {
    const list = EVENT_TYPES.map((t) => `'${t}'`).join(',\n          ');
    const schema = `
      ALTER TABLE audit_log_entries
        DROP CONSTRAINT IF EXISTS audit_log_entries_event_type_check;

      ALTER TABLE audit_log_entries
        ADD CONSTRAINT audit_log_entries_event_type_check
        CHECK (event_type IN (
          ${list}
        ));
    `;
    await runDDLOnClient(schema, client);
  },

  async down(client) {
    // Back to the set 007_audit_log_event_types establishes.
    const rollback = `
      ALTER TABLE audit_log_entries
        DROP CONSTRAINT IF EXISTS audit_log_entries_event_type_check;

      ALTER TABLE audit_log_entries
        ADD CONSTRAINT audit_log_entries_event_type_check
        CHECK (event_type IN (
          'transaction_submission',
          'transaction_submission_result',
          'transaction_prepared',
          'batch_transaction_submission_result',
          'timelocked_transaction_submission_result',
          'timelocked_claim_result',
          'direct_transaction_submission_result',
          'fee_withdrawal',
          'admin_operation',
          'webhook_delivery'
        ));
    `;
    await runDDLOnClient(rollback, client);
  },
};
