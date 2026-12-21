// Admin self-test (#1193): each dependency reported separately, admin scope only.
import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { StrKey, xdr } from '@stellar/stellar-sdk';
import { contractInstanceKey, runSelfTest, sanitizeError, wasmHashOf, type SelfTestDeps } from '../services/selfTest';
import { createSelfTestRouter } from '../routes/adminSelfTest';
import { requireScopes } from '../middleware/rbacAuth';

const healthy = (): SelfTestDeps => ({
  database: vi.fn(async () => {}),
  redis: vi.fn(async () => 'PONG'),
  rpcHealth: vi.fn(async () => ({ status: 'healthy', latestLedger: 123 })),
  contractInstance: vi.fn(async () => ({ found: true, wasmHash: 'ab'.repeat(32), lastModifiedLedger: 100 })),
  timeoutMs: 200,
});

describe('runSelfTest', () => {
  it('passes when every dependency answers, with per-dependency details', async () => {
    const r = await runSelfTest(healthy());
    expect(r.status).toBe('pass');
    expect(Object.fromEntries(Object.entries(r.checks).map(([k, v]) => [k, v.status]))).toEqual({
      database: 'pass', redis: 'pass', rpc: 'pass', contract: 'pass',
    });
    expect(r.checks.rpc.details).toEqual({ latestLedger: 123 });
    expect(r.checks.contract.details).toEqual({ wasmHash: 'ab'.repeat(32), lastModifiedLedger: 100 });
  });

  it('reports each failure separately and fails overall', async () => {
    const deps = healthy();
    deps.database = async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.3.7:5432'), { code: 'ECONNREFUSED' }); };
    deps.contractInstance = async () => ({ found: false, wasmHash: null, lastModifiedLedger: null });
    const r = await runSelfTest(deps);
    expect(r.status).toBe('fail');
    expect(r.checks.database).toMatchObject({ status: 'fail', message: 'connect ECONNREFUSED <address>' });
    expect(r.checks.contract).toMatchObject({ status: 'fail', message: 'contract instance not found on the configured network' });
    expect(r.checks.redis.status).toBe('pass');
    expect(r.checks.rpc.status).toBe('pass');
  });

  it('flags an unhealthy RPC and a wrong PING reply', async () => {
    const deps = healthy();
    deps.rpcHealth = async () => ({ status: 'unhealthy', latestLedger: 1 });
    deps.redis = async () => 'LOADING';
    const r = await runSelfTest(deps);
    expect(r.checks.rpc).toMatchObject({ status: 'fail', message: 'RPC reports status "unhealthy"' });
    expect(r.checks.redis.status).toBe('fail');
  });

  it('times out a hung dependency without holding up the others', async () => {
    const deps = healthy();
    deps.redis = () => new Promise(() => {});
    const started = Date.now();
    const r = await runSelfTest(deps);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.checks.redis).toMatchObject({ status: 'fail', message: 'timed out after 200 ms' });
    expect(r.checks.database.status).toBe('pass');
  });

  it('skips unconfigured optional dependencies without failing', async () => {
    const r = await runSelfTest({ ...healthy(), database: null, redis: null, contractInstance: null });
    expect(r.status).toBe('pass');
    expect(r.checks.database).toEqual({ status: 'skipped', latencyMs: 0, message: 'DATABASE_URL is not configured' });
    expect(r.checks.redis.status).toBe('skipped');
    expect(r.checks.contract).toMatchObject({ status: 'skipped', message: 'BRIDGE_CONTRACT_ID is not configured' });
  });
});

describe('sanitizeError', () => {
  it('strips connection targets and credentials', () => {
    const msg = sanitizeError(new Error('password authentication failed for postgres://bridge:s3cret@db.internal:5432/app via db.internal:5432 and user:pw@host'));
    expect(msg).not.toMatch(/s3cret|db\.internal|pw@host/);
    expect(sanitizeError(new Error('request to https://rpc.example.test/?key=abc failed'))).toBe('request to <url> failed');
  });
});

describe('contract instance helpers', () => {
  const id = StrKey.encodeContract(Buffer.alloc(32, 7));

  it('builds the persistent instance key for the contract', () => {
    const key = contractInstanceKey(id).contractData();
    expect(key.key().switch().name).toBe('scvLedgerKeyContractInstance');
    expect(key.durability().name).toBe('persistent');
    expect(StrKey.encodeContract(key.contract().contractId() as unknown as Buffer)).toBe(id);
  });

  it('reads the wasm hash from an instance entry', () => {
    const hash = Buffer.alloc(32, 0xab);
    const val = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new (xdr.ExtensionPoint as unknown as new (v: number) => xdr.ExtensionPoint)(0),
        contract: contractInstanceKey(id).contractData().contract(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(hash), storage: null }),
        ),
      }),
    );
    expect(wasmHashOf({ val } as never)).toBe('ab'.repeat(32));
    expect(wasmHashOf({ val: xdr.LedgerEntryData.contractData(undefined as never) } as never)).toBeNull();
  });
});

describe('route', () => {
  const build = (scopes: string[] | null, deps: SelfTestDeps) =>
    express()
      .use((req, _res, next) => {
        if (scopes) (req as unknown as { resolvedScopes: string[] }).resolvedScopes = scopes;
        next();
      })
      .use('/self-test', requireScopes('admin:keys'), createSelfTestRouter(() => deps));

  it('needs the admin scope', async () => {
    const deps = healthy();
    const res = await request(build(['fund:write', 'transactions:read'], deps)).post('/self-test');
    expect(res.status).toBe(403);
    expect(deps.rpcHealth).not.toHaveBeenCalled();
  });

  it('200 with the report when all pass, never cached', async () => {
    const res = await request(build(['admin:keys'], healthy())).post('/self-test');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.checks.database.status).toBe('pass');
  });

  it('503 when any dependency fails', async () => {
    const deps = { ...healthy(), redis: async () => { throw new Error('ECONNRESET'); } };
    const res = await request(build(['admin:keys'], deps)).post('/self-test');
    expect(res.status).toBe(503);
    expect(res.body.checks.redis.status).toBe('fail');
  });
});
