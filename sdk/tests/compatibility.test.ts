// SDK compatibility check against GET /api/v1/version (#1190).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeClient, SDK_VERSION, evaluateCompatibility, sameApiLine, type ApiVersionInfo } from '../src/index';

const CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const WASM = 'a'.repeat(64);
const server = (over: Partial<ApiVersionInfo> = {}): ApiVersionInfo => ({
  apiVersion: SDK_VERSION,
  gitSha: '3f2a9c1',
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  contractId: CONTRACT,
  wasmHash: WASM,
  wasmHashSource: 'deployment_record',
  deployment: null,
  ...over,
});
const codes = (r: ReturnType<typeof evaluateCompatibility>) => r.problems.map((p) => p.code);

describe('evaluateCompatibility', () => {
  it('matching server and expectations is compatible', () => {
    const r = evaluateCompatibility(server(), { contractId: CONTRACT, wasmHash: WASM.toUpperCase(), network: 'testnet', minApiVersion: '0.1.0' }, '0.1.0');
    expect(r).toMatchObject({ compatible: true, problems: [] });
  });

  it('flags each mismatch', () => {
    const r = evaluateCompatibility(
      server({ apiVersion: '0.1.2', contractId: 'COTHER', wasmHash: 'b'.repeat(64), network: 'mainnet' }),
      { contractId: CONTRACT, wasmHash: WASM, network: 'testnet', minApiVersion: '0.1.3' },
      '0.1.0',
    );
    expect(r.compatible).toBe(false);
    expect(codes(r)).toEqual(['api_version_too_old', 'network_mismatch', 'contract_mismatch', 'wasm_mismatch']);
  });

  it('an unknown server WASM hash is only a warning', () => {
    const r = evaluateCompatibility(server({ wasmHash: null }), { wasmHash: WASM }, '0.1.0');
    expect(r.compatible).toBe(true);
    expect(r.problems).toEqual([expect.objectContaining({ code: 'wasm_unknown', severity: 'warning' })]);
  });

  it('API release line: same major, and same minor while on 0.x', () => {
    expect(sameApiLine('0.1.9', '0.1.0')).toBe(true);
    expect(sameApiLine('0.2.0', '0.1.0')).toBe(false);
    expect(sameApiLine('1.7.0', '1.2.0')).toBe(true);
    expect(sameApiLine('2.0.0', '1.2.0')).toBe(false);
    expect(sameApiLine('garbage', '1.2.0')).toBe(false);
    expect(codes(evaluateCompatibility(server({ apiVersion: '0.2.0' }), {}, '0.1.0'))).toEqual(['api_version_incompatible']);
  });
});

describe('BridgeClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('getVersion calls the public endpoint without credentials being required', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(server()) }));
    const client = new BridgeClient({ baseUrl: 'http://localhost:3001' });
    expect(await client.getVersion()).toEqual(server());
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('http://localhost:3001/api/v1/version');
  });

  it('checkCompatibility uses the endpoint and the SDK version', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(server({ contractId: 'COTHER' })) }));
    const r = await new BridgeClient({ baseUrl: 'http://localhost:3001' }).checkCompatibility({ contractId: CONTRACT });
    expect(r.sdkVersion).toBe(SDK_VERSION);
    expect(r.compatible).toBe(false);
    expect(r.problems[0]!.code).toBe('contract_mismatch');
  });
});
