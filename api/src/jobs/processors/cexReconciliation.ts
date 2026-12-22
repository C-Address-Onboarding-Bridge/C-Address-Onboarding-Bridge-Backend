import { cexWithdrawalReconciliation } from '../../services/cexReconciliation';
import { logger } from '../../logger';

/**
 * #1234: reconciles withdrawals left in an ambiguous (`unknown`) state by an
 * exchange timeout. Safe to run repeatedly: every withdrawal transitions out
 * of `unknown` at most once, and resolved outcomes are audited exactly once.
 */
export async function processCexReconciliation(): Promise<{
  resolved: number;
  unresolved: number;
  alerted: number;
}> {
  const summary = await cexWithdrawalReconciliation.runOnce();
  if (summary.resolved > 0 || summary.alerted > 0) {
    logger.info(summary, 'cex reconciliation pass finished');
  }
  return summary;
}
