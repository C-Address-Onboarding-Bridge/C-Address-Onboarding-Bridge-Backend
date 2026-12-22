import { describe, expect, it, vi } from 'vitest';
import { WithdrawalReconciler } from './reconciliation';
import type { WithdrawalResult } from './withdrawal-router';

const executed: WithdrawalResult = {
  success: true,
  withdrawalId: 'okx-1234567',
  status: 'completed',
};

function makeReconciler(
  resolveStatus: (lookupCount: () => number) => Promise<WithdrawalResult | null> = () => Promise.resolve(executed),
) {
  let lookups = 0;
  const reconciler = new WithdrawalReconciler({
    alertThreshold: 2,
    resolveStatus: () => resolveStatus(() => ++lookups),
    onResolved: vi.fn(),
    onAlert: vi.fn(),
  });
  return { reconciler, lookups: () => lookups };
}

function recordAmbiguous(reconciler: WithdrawalReconciler) {
  return reconciler.record({
    withdrawalId: 'okx-bridge-abc',
    exchange: 'okx',
    clientOrderId: 'bridge-abc',
    destinationAddress: 'GBRX',
    asset: 'XLM',
    amount: '10000000',
    network: 'stellar',
  });
}

describe('WithdrawalReconciler (#1234)', () => {
  it('records the same ambiguous withdrawal only once', () => {
    const { reconciler } = makeReconciler();

    const first = recordAmbiguous(reconciler);
    const second = recordAmbiguous(reconciler);

    expect(second).toBe(first);
    expect(reconciler.list()).toHaveLength(1);
  });

  it('audits a resolved withdrawal exactly once across repeated runs', async () => {
    const { reconciler } = makeReconciler();
    const withdrawal = recordAmbiguous(reconciler);

    await reconciler.reconcileDue();
    await reconciler.reconcileDue();

    expect(withdrawal.status).toBe('resolved-executed');
    expect(withdrawal.resolvedResult).toEqual(executed);
  });

  it('marks a definitively rejected lookup as not executed', async () => {
    const { reconciler } = makeReconciler(() =>
      Promise.resolve({ success: false, withdrawalId: 'okx-bridge-abc', status: 'failed' }),
    );
    const withdrawal = recordAmbiguous(reconciler);

    await reconciler.reconcileDue();

    expect(withdrawal.status).toBe('resolved-not-executed');
  });

  it('alerts once an unresolved withdrawal crosses the attempt threshold', async () => {
    const onAlert = vi.fn();
    let lookups = 0;
    const reconciler = new WithdrawalReconciler({
      alertThreshold: 2,
      resolveStatus: () => {
        lookups += 1;
        return Promise.resolve(null);
      },
      onAlert,
    });
    const withdrawal = recordAmbiguous(reconciler);

    const firstRun = await reconciler.reconcileDue();
    expect(firstRun).toEqual({ resolved: 0, unresolved: 1, alerted: 0 });

    const secondRun = await reconciler.reconcileDue();
    expect(secondRun).toEqual({ resolved: 0, unresolved: 0, alerted: 1 });
    expect(withdrawal.status).toBe('alerted');
    expect(lookups).toBe(2);

    // Further runs neither re-query nor re-alert the already-alerted withdrawal.
    const thirdRun = await reconciler.reconcileDue();
    expect(thirdRun.alerted).toBe(0);
    expect(onAlert).toHaveBeenCalledTimes(1);
    expect(lookups).toBe(2);
  });
});
