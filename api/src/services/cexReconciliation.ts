import crypto from 'crypto';
import { config } from '../config';
import { logger } from '../logger';
import { integrityAuditLog } from './auditLog';
import { sendAbuseAlert } from './abuseAlert';
import { getCircuitBreaker } from '../circuit-breaker';

/** Input used to track a withdrawal whose exchange outcome is ambiguous (#1234). */
export interface AmbiguousWithdrawalInput {
  withdrawalId: string;
  exchange: string;
  clientOrderId?: string;
  targetCAddress: string;
  sourceAsset: string;
  amount: string;
  targetNetwork?: string;
}

interface TrackedWithdrawal extends AmbiguousWithdrawalInput {
  status: 'unknown' | 'resolved-executed' | 'resolved-not-executed' | 'alerted';
  attempts: number;
  firstSeenAt: number;
  lastCheckedAt?: number;
}

interface ExchangeWithdrawalRecord {
  state?: string;
  status?: number;
  txId?: string;
  txid?: string;
  orderId?: string;
  wdId?: string;
}

function mapRecordStatus(record: ExchangeWithdrawalRecord): 'completed' | 'failed' | 'pending' {
  if (typeof record.status === 'number') {
    // Bybit withdrawal record statuses.
    if (record.status === 6 || record.status === 21) return 'completed';
    if (record.status === 5 || record.status === 8) return 'failed';
    return 'pending';
  }
  const state = (record.state ?? '').toLowerCase();
  if (state.includes('complete') || state.includes('success')) return 'completed';
  if (state.includes('cancel') || state.includes('reject') || state.includes('fail')) return 'failed';
  return 'pending';
}

/**
 * Periodic reconciliation of withdrawals left in `status: 'unknown'` by an
 * exchange timeout (#1234). The tracker is process-local: withdrawals are
 * recorded when the routing route observes an ambiguous result, and the
 * BullMQ `cex-reconcile` job drains them.
 */
class CexWithdrawalReconciliationService {
  private readonly tracked = new Map<string, TrackedWithdrawal>();

  /** Tracks an ambiguous withdrawal. Idempotent on the withdrawal id. */
  record(input: AmbiguousWithdrawalInput): void {
    if (this.tracked.has(input.withdrawalId)) return;
    this.tracked.set(input.withdrawalId, {
      ...input,
      status: 'unknown',
      attempts: 0,
      firstSeenAt: Date.now(),
    });
    logger.warn({ withdrawalId: input.withdrawalId, exchange: input.exchange }, 'tracking ambiguous cex withdrawal for reconciliation');
  }

  /** Number of currently tracked withdrawals (metrics/tests). */
  size(): number {
    return this.tracked.size;
  }

  /** All tracked withdrawals (metrics/tests). */
  list(): TrackedWithdrawal[] {
    return [...this.tracked.values()];
  }

  /** Performs one reconciliation pass over every still-ambiguous withdrawal. */
  async runOnce(): Promise<{ resolved: number; unresolved: number; alerted: number }> {
    const summary = { resolved: 0, unresolved: 0, alerted: 0 };

    for (const withdrawal of this.list()) {
      if (withdrawal.status !== 'unknown') continue;

      const record = await this.queryExchange(withdrawal);
      withdrawal.attempts += 1;
      withdrawal.lastCheckedAt = Date.now();

      if (record === null) {
        summary.unresolved += 1;
        if (withdrawal.attempts >= config.jobs.cexReconciliationAlertAttempts) {
          withdrawal.status = 'alerted';
          summary.alerted += 1;
          await this.alert(withdrawal);
        }
        continue;
      }

      withdrawal.status = record === 'failed' ? 'resolved-not-executed' : 'resolved-executed';
      summary.resolved += 1;
      await this.audit(withdrawal, record);
    }

    return summary;
  }

  /**
   * Queries the exchange for a conclusive record of the withdrawal.
   * Returns `'failed'` / `'completed'` when resolved, `null` when still
   * ambiguous (no record, unreachable exchange, or unsupported exchange).
   */
  private async queryExchange(
    withdrawal: TrackedWithdrawal,
  ): Promise<'completed' | 'failed' | null> {
    try {
      const breaker = getCircuitBreaker(`cex-${withdrawal.exchange}`);
      if (withdrawal.exchange === 'okx') {
        const requestPath = `/api/v5/asset/withdrawal-history?clientId=${encodeURIComponent(withdrawal.clientOrderId ?? withdrawal.withdrawalId)}`;
        const res = await breaker.execute(async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          try {
            return await fetch(`${config.cex.okx.baseUrl}${requestPath}`, {
              method: 'GET',
              headers: this.okxHeaders(requestPath),
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
        });
        if (!res.ok) return null;
        const data = (await res.json()) as { code?: string; data?: ExchangeWithdrawalRecord[] };
        if (data.code !== '0' || !data.data?.length) return null;
        return mapRecordStatus(data.data[0]);
      }

      if (withdrawal.exchange === 'bybit') {
        const query = 'coin=&limit=50';
        const res = await breaker.execute(async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          try {
            return await fetch(`${config.cex.bybit.baseUrl}/v5/asset/draw-record/list?${query}`, {
              method: 'GET',
              headers: this.bybitHeaders(query),
              signal: controller.signal,
            });
          } finally {
            clearTimeout(timer);
          }
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          retCode?: number;
          result?: { list?: ExchangeWithdrawalRecord[] };
        };
        if (data.retCode !== 0) return null;
        const list = data.result?.list ?? [];
        if (!list.length) return null;
        return mapRecordStatus(list[0]);
      }
    } catch (err) {
      logger.warn({ err, withdrawalId: withdrawal.withdrawalId }, 'cex reconciliation lookup failed');
      return null;
    }
    return null;
  }

  private okxHeaders(requestPath: string): Record<string, string> {
    const timestamp = new Date().toISOString();
    const signature = crypto
      .createHmac('sha256', config.cex.okx.apiSecret)
      .update(`${timestamp}GET${requestPath}`)
      .digest('base64');
    return {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': config.cex.okx.apiKey,
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': config.cex.okx.passphrase,
    };
  }

  private bybitHeaders(query: string): Record<string, string> {
    const timestamp = String(Date.now());
    const recvWindow = '5000';
    const signature = crypto
      .createHmac('sha256', config.cex.bybit.apiSecret)
      .update(`${timestamp}${config.cex.bybit.apiKey}${recvWindow}${query}`)
      .digest('hex');
    return {
      'Content-Type': 'application/json',
      'X-BAPI-API-KEY': config.cex.bybit.apiKey,
      'X-BAPI-SIGN': signature,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': recvWindow,
      'X-BAPI-SIGN-TYPE': '0',
    };
  }

  /** Audits a resolved outcome exactly once per withdrawal. */
  private async audit(withdrawal: TrackedWithdrawal, outcome: 'completed' | 'failed'): Promise<void> {
    try {
      await integrityAuditLog.append('cex_withdrawal_reconciled', {
        withdrawalId: withdrawal.withdrawalId,
        exchange: withdrawal.exchange,
        clientOrderId: withdrawal.clientOrderId ?? '',
        targetCAddress: withdrawal.targetCAddress,
        asset: withdrawal.sourceAsset,
        amount: withdrawal.amount,
        outcome,
        attempts: withdrawal.attempts,
        resolvedAt: new Date().toISOString(),
      }, 'cex-reconciliation-job');
    } catch (err) {
      logger.error({ err }, 'failed to audit reconciled cex withdrawal');
    }
  }

  /** Raises the unresolved alert exactly once per withdrawal. */
  private async alert(withdrawal: TrackedWithdrawal): Promise<void> {
    logger.error(
      { withdrawalId: withdrawal.withdrawalId, exchange: withdrawal.exchange, attempts: withdrawal.attempts },
      'cex withdrawal still unresolved after reconciliation threshold',
    );
    try {
      await integrityAuditLog.append('cex_withdrawal_unresolved', {
        withdrawalId: withdrawal.withdrawalId,
        exchange: withdrawal.exchange,
        clientOrderId: withdrawal.clientOrderId ?? '',
        attempts: withdrawal.attempts,
        firstSeenAt: new Date(withdrawal.firstSeenAt).toISOString(),
      }, 'cex-reconciliation-job');
    } catch (err) {
      logger.error({ err }, 'failed to audit unresolved cex withdrawal');
    }
    await sendAbuseAlert({
      type: 'cex_withdrawal_unresolved',
      ip: 'system',
      pattern: 'ambiguous-withdrawal-reconciliation',
      details: {
        withdrawalId: withdrawal.withdrawalId,
        exchange: withdrawal.exchange,
        attempts: withdrawal.attempts,
      },
    });
  }
}

export const cexWithdrawalReconciliation = new CexWithdrawalReconciliationService();
