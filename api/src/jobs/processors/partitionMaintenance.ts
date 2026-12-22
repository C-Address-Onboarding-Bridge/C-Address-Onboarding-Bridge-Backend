import { config } from '../../config';
import { logger } from '../../logger';
import { getPool } from '../../services/db';
import {
  PARTITIONED_TABLES,
  dropExpiredPartitions,
  ensureMonthlyPartitions,
  type PartitionedTable,
} from '../../services/partitions';
import { withSystemAccess } from '../../services/tenantDb';
import type { Pool } from 'pg';

export interface PartitionMaintenanceOptions {
  now?: Date | number;
  monthsAhead?: number;
  /** Months to keep per parent table; a table with no entry is never pruned. */
  retentionMonths?: Partial<Record<string, number>>;
  tables?: readonly PartitionedTable[];
}

export interface PartitionMaintenanceReport {
  created: string[];
  dropped: string[];
  kept: string[];
}

/**
 * Daily partition maintenance (#1196): create the coming months' partitions,
 * carve historical rows out of DEFAULT, and apply retention where configured.
 * Each table runs in its own transaction so one failure does not block the other.
 */
export async function runPartitionMaintenance(
  pool: Pool,
  opts: PartitionMaintenanceOptions = {},
): Promise<PartitionMaintenanceReport> {
  const report: PartitionMaintenanceReport = { created: [], dropped: [], kept: [] };
  for (const table of opts.tables ?? PARTITIONED_TABLES) {
    await withSystemAccess(pool, async (client) => {
      report.created.push(...(await ensureMonthlyPartitions(client, table, opts)));
      const keep = opts.retentionMonths?.[table.parent];
      if (keep) {
        const r = await dropExpiredPartitions(client, table, { retentionMonths: keep, now: opts.now });
        report.dropped.push(...r.dropped);
        report.kept.push(...r.kept);
      }
    });
  }
  return report;
}

/** BullMQ processor for the `partition-maintenance` queue. */
export async function processPartitionMaintenance(): Promise<PartitionMaintenanceReport | null> {
  const pool = getPool();
  if (!pool) {
    logger.warn('partition maintenance skipped: no database configured');
    return null;
  }
  const report = await runPartitionMaintenance(pool, {
    monthsAhead: config.partitions.monthsAhead,
    retentionMonths: {
      transactions_partitioned: config.partitions.retentionMonthsTransactions,
      audit_log_entries_partitioned: config.partitions.retentionMonthsAudit,
    },
  });
  logger.info(report, 'partition maintenance done');
  if (report.kept.length) {
    logger.warn({ kept: report.kept }, 'expired audit partitions kept: not yet covered by a published checkpoint');
  }
  return report;
}
