import type { WithdrawalResult } from './withdrawal-router';

/** A withdrawal whose exchange outcome is not yet known (#1234). */
export interface AmbiguousWithdrawal {
  /** Identifier returned by the adapter (exchanges may not have issued one). */
  withdrawalId: string;
  exchange: string;
  /** Deterministic client order id, used to query the exchange's records. */
  clientOrderId?: string;
  destinationAddress: string;
  asset: string;
  /** Amount in stroops, as submitted to the adapter. */
  amount: string;
  network?: string;
  status: 'unknown' | 'resolved-executed' | 'resolved-not-executed' | 'alerted';
  /** Reconciliation attempts that returned no conclusive record. */
  attempts: number;
  firstSeenAt: number;
  lastCheckedAt?: number;
  resolvedAt?: number;
  resolvedResult?: WithdrawalResult;
}

export interface ReconcilerOptions {
  /** Consecutive inconclusive lookups before the withdrawal is alerted. */
  alertThreshold: number;
  /** Looks a withdrawal up at the exchange. `null` = still ambiguous. */
  resolveStatus: (withdrawal: AmbiguousWithdrawal) => Promise<WithdrawalResult | null>;
  /** Called exactly once per withdrawal when the outcome becomes known. */
  onResolved?: (withdrawal: AmbiguousWithdrawal) => Promise<void> | void;
  /** Called exactly once per withdrawal when the alert threshold is crossed. */
  onAlert?: (withdrawal: AmbiguousWithdrawal) => Promise<void> | void;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface ReconcileSummary {
  resolved: number;
  unresolved: number;
  alerted: number;
}

/**
 * Reconciliation engine for withdrawals left in an ambiguous state by an
 * exchange timeout (#1234).
 *
 * Idempotency: `record` never resets the state of an already-tracked
 * withdrawal, a withdrawal transitions out of `unknown` at most once (so
 * `onResolved` / `onAlert` fire exactly once per withdrawal), and re-running
 * `reconcileDue` over already-resolved records is a no-op.
 */
export class WithdrawalReconciler {
  private readonly records = new Map<string, AmbiguousWithdrawal>();

  constructor(private readonly options: ReconcilerOptions) {}

  /** Tracks an ambiguous withdrawal. Safe to call repeatedly. */
  record(input: Omit<AmbiguousWithdrawal, 'status' | 'attempts' | 'firstSeenAt'> & { firstSeenAt?: number }): AmbiguousWithdrawal {
    const existing = this.records.get(input.withdrawalId);
    if (existing) return existing;

    const withdrawal: AmbiguousWithdrawal = {
      ...input,
      status: 'unknown',
      attempts: 0,
      firstSeenAt: input.firstSeenAt ?? (this.options.now?.() ?? Date.now()),
    };
    this.records.set(withdrawal.withdrawalId, withdrawal);
    return withdrawal;
  }

  /** Returns every tracked withdrawal, resolved or not. */
  list(): AmbiguousWithdrawal[] {
    return [...this.records.values()];
  }

  /** Returns the tracked withdrawal for an id, if any. */
  get(withdrawalId: string): AmbiguousWithdrawal | undefined {
    return this.records.get(withdrawalId);
  }

  /**
   * Queries the exchange for every still-ambiguous withdrawal.
   * Resolved outcomes are audited via `onResolved`; withdrawals that stay
   * unresolved after `alertThreshold` attempts raise `onAlert` once.
   */
  async reconcileDue(): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { resolved: 0, unresolved: 0, alerted: 0 };

    for (const withdrawal of this.list()) {
      if (withdrawal.status !== 'unknown') continue;

      const result = await this.options.resolveStatus(withdrawal);
      withdrawal.attempts += 1;
      withdrawal.lastCheckedAt = this.options.now?.() ?? Date.now();

      if (result === null) {
        summary.unresolved += 1;
        if (withdrawal.attempts >= this.options.alertThreshold) {
          withdrawal.status = 'alerted';
          summary.alerted += 1;
          await this.options.onAlert?.(withdrawal);
        }
        continue;
      }

      withdrawal.status =
        result.status === 'failed' ? 'resolved-not-executed' : 'resolved-executed';
      withdrawal.resolvedAt = withdrawal.lastCheckedAt;
      withdrawal.resolvedResult = result;
      summary.resolved += 1;
      await this.options.onResolved?.(withdrawal);
    }

    return summary;
  }
}
