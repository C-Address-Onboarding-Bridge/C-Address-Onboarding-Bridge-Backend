import { useEffect, useRef, useState } from 'react';
import type { BridgeClientConfig, TransactionStatus } from '@c-address-bridge/sdk';
import { useCAddressBridge } from './useCAddressBridge.js';

export interface UseTransactionStatusOptions {
  /** When false, the status is not fetched. Defaults to true. */
  enabled?: boolean;
  /**
   * Opt-in Suspense mode (#1223). When true, the hook throws the in-flight
   * request promise while loading (suspending the component) and throws the
   * fetch error so it reaches an error boundary. Off by default, so the
   * non-Suspense `data`/`error`/`loading` contract is unchanged.
   */
  /**
   * When set, polls at this interval (ms) until the status is `success` or
   * `failed`. Failed requests are retried with exponential backoff (capped at
   * 30s) rather than ending the polling.
   */
  pollIntervalMs?: number;
}

export interface UseTransactionStatusResult {
  data: TransactionStatus | undefined;
  error: Error | undefined;
  loading: boolean;
}

const TERMINAL_STATUSES = new Set(['success', 'failed', 'expired']);
const MAX_ERROR_BACKOFF_MS = 30_000;

/**
 * Fetches (and optionally polls) the status of a submitted transaction by hash.
 */
export function useTransactionStatus(
  config: BridgeClientConfig,
  txHash: string | undefined,
  options: UseTransactionStatusOptions = {},
): UseTransactionStatusResult {
  const { enabled = true, pollIntervalMs, suspense = false } = options;
  const client = useCAddressBridge(config);
  const [data, setData] = useState<TransactionStatus | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(false);

  // In Suspense mode the component render throws this promise until it settles.
  const suspensePromiseRef = useRef<Promise<TransactionStatus> | undefined>(undefined);

  // Drop the previous transaction's status/error as soon as txHash changes.
  const [dataTxHash, setDataTxHash] = useState(txHash);
  if (dataTxHash !== txHash) {
    setDataTxHash(txHash);
    setData(undefined);
    setError(undefined);
  }

  useEffect(() => {
    if (!enabled || !txHash) {
      suspensePromiseRef.current = undefined;
      setLoading(false);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;

    const fetchStatus = () => {
      setLoading(true);
      const request = client.getStatus(txHash);
      suspensePromiseRef.current = request;
      request
        .then((result) => {
          if (cancelled) return;
          consecutiveErrors = 0;
          setData(result);
          setError(undefined);
          if (pollIntervalMs && !TERMINAL_STATUSES.has(result.status)) {
            timer = setTimeout(fetchStatus, pollIntervalMs);
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setError(err instanceof Error ? err : new Error(String(err)));
          if (pollIntervalMs) {
            consecutiveErrors += 1;
            const backoff = Math.max(pollIntervalMs, Math.min(pollIntervalMs * 2 ** consecutiveErrors, MAX_ERROR_BACKOFF_MS));
            timer = setTimeout(fetchStatus, backoff);
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };

    fetchStatus();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [client, txHash, enabled, pollIntervalMs]);

  if (suspense) {
    if (error) throw error;
    if (!data && loading && suspensePromiseRef.current) throw suspensePromiseRef.current;
  }

  return { data, error, loading };
}
