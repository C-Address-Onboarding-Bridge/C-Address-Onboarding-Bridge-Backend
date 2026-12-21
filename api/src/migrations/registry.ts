import type { Migration } from './runner';
import { migration001 } from './001_initial_schema';
import { migration002 } from './002_api_keys_schema';
import { migration003 } from './003_analytics_schema';
import { migration004 } from './004_integrity_audit_log';
import { migration005 } from './005_query_optimization_indexes';
import { migration006 } from './006_provider_orders';
import { migration007 } from './007_audit_log_event_types';
import { migration008 } from './008_drop_redundant_indexes';
import { migration009 } from './009_transactions_api_key_id';
import { migration010 } from './010_tenant_rls';
import { migration011 } from './011_monthly_partitions';

/**
 * Every migration `npm run migrate` applies, in order. scripts/migrate.ts and
 * the upgrade test (#1200) both use this list, so the test always covers
 * exactly what production runs.
 */
export const MIGRATIONS: readonly Migration[] = [
  migration001,
  migration002,
  migration003,
  migration004,
  migration005,
  migration006,
  migration007,
  migration008,
  migration009,
  migration010,
  migration011,
];
