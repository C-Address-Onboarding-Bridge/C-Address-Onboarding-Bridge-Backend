import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkWithdrawalWhitelist,
  unsupportedWhitelistChecker,
  whitelistCheckers,
} from './whitelist';
import type { CexConfig } from './withdrawal-router';

const config: CexConfig = {
  name: 'okx',
  apiBaseUrl: 'https://test.okx.invalid',
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  apiPassphrase: 'test-passphrase',
};

const ADDR_A = 'GBRXG5D4RQWJEB4UF5TZP2GK6SFCPYQBLKUZPLE3EQHKDNU7CP7JVQ65';
const ADDR_B = 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('unsupportedWhitelistChecker', () => {
  it('returns supported: false and does not throw', async () => {
    const checker = unsupportedWhitelistChecker('binance');
    const result = await checker([ADDR_A], config);

    expect(result.supported).toBe(false);
    expect(result.entries).toHaveLength(0);
    expect(result.error).toContain('binance');
    expect(result.checkedAt).toBeTruthy();
  });
});

describe('whitelistCheckers registry', () => {
  it('registers a checker for every built-in exchange', () => {
    for (const exchange of ['okx', 'bybit', 'binance', 'coinbase', 'kraken']) {
      expect(whitelistCheckers[exchange]).toBeDefined();
    }
  });

  it('marks non-OKX exchanges as unsupported', async () => {
    for (const exchange of ['bybit', 'binance', 'coinbase', 'kraken']) {
      const checker = whitelistCheckers[exchange];
      const result = await checker([ADDR_A], { ...config, name: exchange });
      expect(result.supported).toBe(false);
    }
  });
});

describe('checkWithdrawalWhitelist', () => {
  it('returns supported: false for an unknown exchange', async () => {
    const result = await checkWithdrawalWhitelist('unknown-exchange', [ADDR_A], config);
    expect(result.supported).toBe(false);
    expect(result.error).toContain('unknown-exchange');
  });

  it('is read-only — does not modify exchange state', async () => {
    // Stub fetch to simulate an unsupported exchange returning an error response.
    // The important assertion is that we never make a POST/PUT/DELETE call.
    const fetchCalls: { method: string }[] = [];
    (globalThis as { fetch: unknown }).fetch = async (_url: string, init?: RequestInit) => {
      fetchCalls.push({ method: (init?.method ?? 'GET').toUpperCase() });
      return new Response(JSON.stringify({ code: '0', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await checkWithdrawalWhitelist('okx', [ADDR_A], config);

    for (const call of fetchCalls) {
      expect(call.method).toBe('GET');
    }
  });

  it('gracefully handles fetch errors without throwing', async () => {
    (globalThis as { fetch: unknown }).fetch = async () => {
      throw new Error('network unreachable');
    };

    const result = await checkWithdrawalWhitelist('okx', [ADDR_A], config);
    expect(result.supported).toBe(true);
    expect(result.error).toBeTruthy();
    expect(result.entries).toHaveLength(0);
  });

  it('reports whitelisted and non-whitelisted addresses', async () => {
    (globalThis as { fetch: unknown }).fetch = async () =>
      new Response(
        JSON.stringify({
          code: '0',
          data: [{ addr: ADDR_A, ccy: 'XLM', chain: 'XLM-Stellar' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const result = await checkWithdrawalWhitelist('okx', [ADDR_A, ADDR_B], config);

    expect(result.supported).toBe(true);
    expect(result.entries).toHaveLength(2);

    const a = result.entries.find((e) => e.address === ADDR_A);
    const b = result.entries.find((e) => e.address === ADDR_B);
    expect(a?.whitelisted).toBe(true);
    expect(b?.whitelisted).toBe(false);
  });

  it('returns an error result when the exchange API returns a non-zero code', async () => {
    (globalThis as { fetch: unknown }).fetch = async () =>
      new Response(
        JSON.stringify({ code: '50011', msg: 'Unauthorized' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const result = await checkWithdrawalWhitelist('okx', [ADDR_A], config);

    expect(result.supported).toBe(true);
    expect(result.error).toBeTruthy();
  });

  it('includes a checkedAt timestamp in every result', async () => {
    const before = new Date().toISOString();
    const result = await checkWithdrawalWhitelist('binance', [ADDR_A], config);
    const after = new Date().toISOString();

    expect(result.checkedAt >= before).toBe(true);
    expect(result.checkedAt <= after).toBe(true);
  });
});
