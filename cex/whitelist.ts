/**
 * Withdrawal-address whitelist inspection (#1232).
 *
 * Exchanges require pre-whitelisted withdrawal addresses before funds can
 * leave. This module provides a read-only interface that checks and lists
 * whitelist status per exchange where the exchange API exposes that
 * information. Exchanges with no programmatic whitelist API return
 * `supported: false` so callers can fall back to manual documentation.
 *
 * All operations are read-only — no mutations are performed on exchange state.
 */

import type { CexConfig } from './withdrawal-router';
import { getFromExchange } from './http';

/** Status of a single withdrawal address on an exchange. */
export interface WhitelistEntry {
  address: string;
  asset?: string;
  network?: string;
  /** Whether the address appears in the exchange's whitelist. */
  whitelisted: boolean;
  /** Exchange-provided label or note for the address, if available. */
  label?: string;
}

/** Result of a whitelist inspection for one exchange. */
export interface WhitelistCheckResult {
  exchange: string;
  /**
   * `true` when the exchange exposes an API for whitelist inspection.
   * `false` means the exchange does not support programmatic checks; the
   * operator must verify via the exchange's web UI or documentation.
   */
  supported: boolean;
  entries: WhitelistEntry[];
  /** ISO timestamp of the check. */
  checkedAt: string;
  error?: string;
}

/**
 * Pluggable whitelist checker. Returns `null` when the exchange has no
 * whitelist API (`supported: false` is signalled in `WhitelistCheckResult`).
 */
export type WhitelistChecker = (
  addresses: string[],
  config: CexConfig,
) => Promise<WhitelistCheckResult>;

// ---------------------------------------------------------------------------
// OKX whitelist checker
// ---------------------------------------------------------------------------

/**
 * OKX exposes `GET /api/v5/asset/withdrawal-address` which lists pre-approved
 * addresses per currency. We check whether each requested address appears.
 */
export const okxWhitelistChecker: WhitelistChecker = async (addresses, config) => {
  const checkedAt = new Date().toISOString();
  const exchange = 'okx';

  try {
    // OKX returns all whitelisted addresses for the account; filter locally.
    const requestPath = '/api/v5/asset/withdrawal-address?ccy=';
    const url = `${config.apiBaseUrl}${requestPath}`;

    // We need authenticated headers; re-use the OKX signing pattern inline to
    // avoid a circular import with okx.ts.
    const { createOkxApiSignature } = await import('./okx.js');
    const timestamp = new Date().toISOString();
    const signature = createOkxApiSignature(timestamp, 'GET', requestPath, '', config.apiSecret ?? '');

    const res = await getFromExchange(url, {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': config.apiKey ?? '',
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': config.apiPassphrase ?? '',
    });

    if (!res.ok) {
      return { exchange, supported: true, entries: [], checkedAt, error: `HTTP ${res.status}` };
    }

    const data = (await res.json()) as {
      code?: string;
      data?: Array<{ addr?: string; ccy?: string; chain?: string; memo?: string }>;
    };

    if (data.code !== '0') {
      return { exchange, supported: true, entries: [], checkedAt, error: data.code };
    }

    const whitelistedAddresses = new Set((data.data ?? []).map((r) => r.addr?.toLowerCase()));

    const entries: WhitelistEntry[] = addresses.map((address) => ({
      address,
      whitelisted: whitelistedAddresses.has(address.toLowerCase()),
    }));

    return { exchange, supported: true, entries, checkedAt };
  } catch (err) {
    return { exchange, supported: true, entries: [], checkedAt, error: String(err) };
  }
};

// ---------------------------------------------------------------------------
// Exchanges without a whitelist API
// ---------------------------------------------------------------------------

/**
 * Bybit, Binance, Coinbase, and Kraken do not expose a programmatic API for
 * listing or checking whitelisted addresses. The check gracefully reports
 * `supported: false` without throwing.
 */
export function unsupportedWhitelistChecker(exchange: string): WhitelistChecker {
  return async (_addresses, _config) => ({
    exchange,
    supported: false,
    entries: [],
    checkedAt: new Date().toISOString(),
    error: `${exchange} does not expose a whitelist inspection API. Verify addresses via the exchange web UI.`,
  });
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Map of exchange name → whitelist checker, covering all built-in adapters. */
export const whitelistCheckers: Record<string, WhitelistChecker> = {
  okx: okxWhitelistChecker,
  bybit: unsupportedWhitelistChecker('bybit'),
  binance: unsupportedWhitelistChecker('binance'),
  coinbase: unsupportedWhitelistChecker('coinbase'),
  kraken: unsupportedWhitelistChecker('kraken'),
};

/**
 * Checks whitelist status for one or more addresses on a given exchange.
 * Returns a `WhitelistCheckResult` regardless of whether the exchange
 * supports programmatic checks (use `result.supported` to discriminate).
 *
 * @param exchange - Exchange identifier (case-insensitive).
 * @param addresses - Addresses to check.
 * @param config - Exchange API credentials.
 */
export async function checkWithdrawalWhitelist(
  exchange: string,
  addresses: string[],
  config: CexConfig,
): Promise<WhitelistCheckResult> {
  const checker = whitelistCheckers[exchange.toLowerCase()];
  if (!checker) {
    return {
      exchange,
      supported: false,
      entries: [],
      checkedAt: new Date().toISOString(),
      error: `No whitelist checker registered for exchange "${exchange}".`,
    };
  }
  return checker(addresses, config);
}
