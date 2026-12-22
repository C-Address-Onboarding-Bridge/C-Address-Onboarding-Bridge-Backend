import { useCallback, useEffect, useRef, useState } from 'react';
import type { BridgeClientConfig, Quote, QuoteParams } from '@c-address-bridge/sdk';
import { useCAddressBridge } from './useCAddressBridge.js';

export interface UseQuoteOptions {
  /** When false, the quote is not fetched. Defaults to true. */
  enabled?: boolean;
  /**
   * Opt-in Suspense mode (#1223). When true, the hook throws the in-flight
   * request promise while loading (suspending the component) and throws the
   * fetch error so it reaches an error boundary. Off by default, so the
   * non-Suspense `data`/`error`/`loading` contract is unchanged.
   */
  suspense?: boolean;
}

export interface UseQuoteResult {
  /** The quote for the current `params`; reset to `undefined` when `params` change. */
  data: Quote | undefined;
  error: Error | undefined;
  loading: boolean;
  /** Re-runs the quote request, bypassing the SDK's quote cache. */
  refetch: () => void;
}

/**
 * Fetches a fee quote for the given params and keeps `data`/`error`/`loading`
 * in sync as `params` change.
 */
export function useQuote(
  config: BridgeClientConfig,
  params: QuoteParams | undefined,
  options: UseQuoteOptions = {},
): UseQuoteResult {
  const { enabled = true, suspense = false } = options;
  const client = useCAddressBridge(config);
  const [data, setData] = useState<Quote | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [refetchToken, setRefetchToken] = useState(0);

  const paramsKey = params ? JSON.stringify(params) : undefined;
  const paramsRef = useRef(params);
  paramsRef.current = params;

  // In Suspense mode the component render throws this promise until it settles.
  const suspensePromiseRef = useRef<Promise<Quote> | undefined>(undefined);

  // Drop the previous quote as soon as params change so it is never shown
  // against an amount/asset it was not calculated for.
  const [dataParamsKey, setDataParamsKey] = useState(paramsKey);
  if (dataParamsKey !== paramsKey) {
    setDataParamsKey(paramsKey);
    setData(undefined);
    setError(undefined);
  }

  useEffect(() => {
    if (!enabled || !params) {
      suspensePromiseRef.current = undefined;
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(undefined);

    const request = client.getQuote(params);
    suspensePromiseRef.current = request;

    request
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [client, paramsKey, enabled, refetchToken]);

  const refetch = useCallback(() => {
    if (paramsRef.current) client.invalidateQuoteCache(paramsRef.current);
    setRefetchToken((n) => n + 1);
  }, [client]);

  if (suspense) {
    if (error) throw error;
    if (!data && loading && suspensePromiseRef.current) throw suspensePromiseRef.current;
  }

  return { data, error, loading, refetch };
}
