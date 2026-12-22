import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubFetchWithFixtures } from './test-utils';
import { adapterStatusHandlers, adapterWithdrawalHandlers } from './adapters';
import { defaultCexHandlers } from './withdrawal-router';
import type { CexConfig, WithdrawalRequest } from './withdrawal-router';

const config: CexConfig = {
  name: 'test',
  apiBaseUrl: 'https://recorded.test',
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  apiPassphrase: 'test-passphrase',
};

const request: WithdrawalRequest = {
  destinationAddress: 'GBRXG5D4RQWJEB4UF5TZP2GK6SFCPYQBLKUZPLE3EQHKDNU7CP7JVQ65',
  asset: 'XLM',
  amount: '10000000',
  network: 'stellar',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('okx adapter (recorded fixtures)', () => {
  it('returns pending with a client order id on success', async () => {
    const { requests } = stubFetchWithFixtures([{ exchange: 'okx', name: 'withdrawal.success' }]);

    const result = await adapterWithdrawalHandlers.okx(request, config);

    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.withdrawalId).toBe('okx-1234567');
    expect(result.clientOrderId).toMatch(/^bridge-/);
    // Idempotency: the deterministic client order id is sent to the exchange.
    const body = JSON.parse(String(requests[0]?.init.body)) as { clientId?: string };
    expect(body.clientId).toBe(result.clientOrderId);
  });

  it('reports a definitive failure when OKX rejects the withdrawal', async () => {
    stubFetchWithFixtures([{ exchange: 'okx', name: 'withdrawal.rejected' }]);

    const result = await adapterWithdrawalHandlers.okx(request, config);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
  });

  it('resolves an unknown withdrawal to completed from the recorded history', async () => {
    stubFetchWithFixtures([{ exchange: 'okx', name: 'history.executed' }]);

    const status = await adapterStatusHandlers.okx('bridge-abc', config);

    expect(status?.status).toBe('completed');
    expect(status?.txHash).toBe('6d7d8f9e0a1b2c3d4e5f60718293a4b5c6d7e8f9');
  });

  it('leaves the withdrawal ambiguous when OKX has no record yet', async () => {
    stubFetchWithFixtures([{ exchange: 'okx', name: 'history.empty' }]);

    const status = await adapterStatusHandlers.okx('bridge-abc', config);

    expect(status).toBeNull();
  });
});

describe('bybit adapter (recorded fixtures)', () => {
  it('returns pending on success', async () => {
    stubFetchWithFixtures([{ exchange: 'bybit', name: 'withdrawal.success' }]);

    const result = await adapterWithdrawalHandlers.bybit(request, config);

    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.withdrawalId).toBe('byt-8b8d9e0f-1a2b-3c4d-5e6f-7a8b9c0d1e2f');
    expect(result.clientOrderId).toMatch(/^bridge-/);
  });

  it('reports a definitive failure when Bybit rejects the withdrawal', async () => {
    stubFetchWithFixtures([{ exchange: 'bybit', name: 'withdrawal.rejected' }]);

    const result = await adapterWithdrawalHandlers.bybit(request, config);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
  });

  it('resolves an unknown withdrawal to completed from the recorded draw records', async () => {
    stubFetchWithFixtures([{ exchange: 'bybit', name: 'draw-record.executed' }]);

    const status = await adapterStatusHandlers.bybit(
      'bridge-abc',
      config,
      { asset: 'XLM', amount: '10000000' },
    );

    expect(status?.status).toBe('completed');
    expect(status?.txHash).toBe('0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c');
  });

  it('leaves the withdrawal ambiguous when Bybit has no record yet', async () => {
    stubFetchWithFixtures([{ exchange: 'bybit', name: 'draw-record.empty' }]);

    const status = await adapterStatusHandlers.bybit('bridge-abc', config);

    expect(status).toBeNull();
  });
});

describe('binance adapter (recorded fixtures)', () => {
  it('returns pending with a tx hash on success', async () => {
    const { requests } = stubFetchWithFixtures([{ exchange: 'binance', name: 'withdrawal.success' }]);

    const result = await defaultCexHandlers.binance(request, config);

    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.withdrawalId).toContain('bin-bnb-withdraw-7f8a9b0c');
    expect(result.txHash).toBe('a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890');
    expect(result.clientOrderId).toMatch(/^bridge-/);
    // Confirm the idempotency key was sent on the wire.
    const url = requests[0]?.url ?? '';
    expect(url).toContain('withdrawOrderId=bridge-');
  });

  it('reports a definitive failure when Binance rejects the withdrawal', async () => {
    stubFetchWithFixtures([{ exchange: 'binance', name: 'withdrawal.rejected' }]);

    const result = await defaultCexHandlers.binance(request, config);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
  });
});

describe('coinbase adapter (recorded fixtures)', () => {
  it('returns pending with an order id on success', async () => {
    stubFetchWithFixtures([{ exchange: 'coinbase', name: 'withdrawal.success' }]);

    const result = await defaultCexHandlers.coinbase(request, config);

    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.withdrawalId).toContain('cb-cb-withdraw-3d4e5f6a');
    expect(result.clientOrderId).toMatch(/^bridge-/);
  });

  it('reports a definitive failure when Coinbase rejects the withdrawal', async () => {
    stubFetchWithFixtures([{ exchange: 'coinbase', name: 'withdrawal.rejected' }]);

    const result = await defaultCexHandlers.coinbase(request, config);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
  });
});

describe('kraken adapter (recorded fixtures)', () => {
  it('returns pending with a refid on success', async () => {
    const krakenConfig: CexConfig = {
      ...config,
      withdrawKey: 'my-stellar-key',
    };
    stubFetchWithFixtures([{ exchange: 'kraken', name: 'withdrawal.success' }]);

    const result = await defaultCexHandlers.kraken(request, krakenConfig);

    expect(result.success).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.withdrawalId).toBe('kr-ref-1a2b3c4d5e6f');
  });

  it('reports a definitive failure when Kraken rejects the withdrawal', async () => {
    const krakenConfig: CexConfig = {
      ...config,
      withdrawKey: 'my-stellar-key',
    };
    stubFetchWithFixtures([{ exchange: 'kraken', name: 'withdrawal.rejected' }]);

    const result = await defaultCexHandlers.kraken(request, krakenConfig);

    expect(result.success).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('EFunding:Below minimum');
  });
});
