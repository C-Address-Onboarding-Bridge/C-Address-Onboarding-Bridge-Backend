import { useEffect, useState } from 'react';
import type { BridgeClientConfig } from '@c-address-bridge/sdk';
import { useCAddressBridge } from './useCAddressBridge.js';

export interface UseBridgeHealthOptions {
  /** When false, no health checks run. Defaults to true. */
  enabled?: boolean;
  /** How often (ms) to poll `/health`. Defaults to 30000. */
  pollIntervalMs?: number;
}

export interface UseBridgeHealthResult {
  /** Last successful `/health` response body. */
  data: { status: string } | undefined;
  /**
   * `true` when the last check reported `status: 'ok'`, `false` when the API
   * is degraded or unreachable, `undefined` before the first check completes.
   */
  healthy: boolean | undefined;
  error: Error | undefined;
  loading: boolean;
  /** Wall-clock time (`Date.now()`) of the last completed check, success or failure. */
  lastCheckedAt: number | undefined;
}

const MAX_ERROR_BACKOFF_MS = 60_000;

/**
 * Polls the bridge API's `/health` endpoint so a UI can show a maintenance
 * banner while the API is degraded. Failed requests do not stop the polling;
 * the interval backs off exponentially (capped at 60 s) until a check succeeds.
 */
export function useBridgeHealth(
  config: BridgeClientConfig,
  options: UseBridgeHealthOptions = {},
): UseBridgeHealthResult {
  const { enabled = true, pollIntervalMs = 30_000 } = options;
  const client = useCAddressBridge(config);
  const [data, setData] = useState<{ status: string } | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;

    const check = () => {
      setLoading(true);
      client
        .health()
        .then((result) => {
          if (cancelled) return;
          consecutiveErrors = 0;
          setData(result);
          setLastCheckedAt(Date.now());
          setError(undefined);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          consecutiveErrors += 1;
          setError(err instanceof Error ? err : new Error(String(err)));
          setLastCheckedAt(Date.now());
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
          if (!cancelled) {
            // Back off after failures so a down API is not hammered; the
            // polling itself continues so the banner clears on recovery.
            const backoff = consecutiveErrors
              ? Math.min(pollIntervalMs * 2 ** consecutiveErrors, MAX_ERROR_BACKOFF_MS)
              : pollIntervalMs;
            timer = setTimeout(check, backoff);
          }
        });
    };

    check();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [client, enabled, pollIntervalMs]);

  return {
    data,
    healthy: error ? false : data ? data.status === 'ok' : undefined,
    error,
    loading,
    lastCheckedAt,
  };
}
