// GET /api/v1/version (#1190): build, contract and WASM hash; public, cacheable, no secrets.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildVersionInfo, createVersionRouter, readDeploymentRecord } from '../routes/version';

const CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const WASM = 'ab'.repeat(32);
const TESTNET = 'Test SDF Network ; September 2015';
// Shaped exactly like scripts/deploy-contract.sh's artifact, secrets-adjacent fields included.
const RECORD = {
  network: 'testnet',
  contractId: CONTRACT,
  deployTx: 'f00d'.repeat(16),
  wasmHash: WASM,
  wasmSize: 41234,
  deployedAt: '2026-12-01T10:00:00Z',
  deployedBy: 'GDEPLOYERADDRESS',
  gitSha: '3F2A9C1DEADBEEF',
  gitTag: 'v1.4.0',
  rpcUrl: 'https://rpc.example.test/?apikey=super-secret-rpc-key',
  initParams: { admins: ['GADMIN1'], threshold: 1, feeBps: 30 },
};

const base = { appVersion: '1.4.0', gitSha: 'abc1234', networkPassphrase: TESTNET, contractId: CONTRACT, deploymentRecord: RECORD };

describe('buildVersionInfo', () => {
  it('reports version, SHA, network, contract and the expected WASM hash from the deployment record', () => {
    expect(buildVersionInfo(base)).toEqual({
      apiVersion: '1.4.0',
      gitSha: 'abc1234',
      network: 'testnet',
      networkPassphrase: TESTNET,
      contractId: CONTRACT,
      wasmHash: WASM,
      wasmHashSource: 'deployment_record',
      deployment: { deployedAt: '2026-12-01T10:00:00Z', deployTx: 'f00d'.repeat(16), gitSha: '3f2a9c1deadbeef', gitTag: 'v1.4.0' },
    });
  });

  it('never exposes the RPC URL, deployer or init parameters', () => {
    const body = JSON.stringify(buildVersionInfo(base));
    for (const leak of ['super-secret-rpc-key', 'rpc.example.test', 'GDEPLOYERADDRESS', 'GADMIN1', 'initParams', 'deployedBy']) {
      expect(body).not.toContain(leak);
    }
  });

  it('ignores a record for a different contract, falling back to EXPECTED_WASM_HASH', () => {
    const info = buildVersionInfo({ ...base, deploymentRecord: { ...RECORD, contractId: 'COTHER' }, expectedWasmHash: 'CD'.repeat(32) });
    expect(info.deployment).toBeNull();
    expect(info.wasmHash).toBe('cd'.repeat(32));
    expect(info.wasmHashSource).toBe('env');
  });

  it('reports null rather than something malformed', () => {
    const info = buildVersionInfo({ ...base, gitSha: 'not a sha; rm -rf', deploymentRecord: null, expectedWasmHash: 'short', contractId: '' });
    expect(info).toMatchObject({ gitSha: null, wasmHash: null, wasmHashSource: null, contractId: null, deployment: null });
  });

  it('names the network from its passphrase', () => {
    expect(buildVersionInfo({ ...base, networkPassphrase: 'Public Global Stellar Network ; September 2015' }).network).toBe('mainnet');
    expect(buildVersionInfo({ ...base, networkPassphrase: 'My private net' }).network).toBe('custom');
  });

  it('reads the record file, and treats a missing one as none', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'deploy-'));
    const file = path.join(dir, 'deployment-testnet.json');
    writeFileSync(file, JSON.stringify(RECORD));
    expect(readDeploymentRecord(file)).toEqual(RECORD);
    expect(readDeploymentRecord(path.join(dir, 'missing.json'))).toBeNull();
    writeFileSync(file, '{not json');
    expect(readDeploymentRecord(file)).toBeNull();
  });
});

describe('the route', () => {
  // Mounted bare: in index.ts it sits before rbacAuth and is exempt from request signing.
  const app = express().use('/api/v1/version', createVersionRouter(buildVersionInfo(base)));

  it('answers without any credentials, as cacheable JSON', async () => {
    const res = await request(app).get('/api/v1/version');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(res.body.contractId).toBe(CONTRACT);
  });

  it('honours If-None-Match with 304', async () => {
    const first = await request(app).get('/api/v1/version');
    const again = await request(app).get('/api/v1/version').set('If-None-Match', first.headers.etag);
    expect(again.status).toBe(304);
  });
});

describe('wiring', () => {
  it('is exempt from request signing', async () => {
    const src = (await import('node:fs')).readFileSync(path.join(__dirname, '..', 'middleware', 'requestSigning.ts'), 'utf8');
    expect(src).toMatch(/SIGNING_EXEMPT_PREFIXES = \[[^\]]*'\/api\/v1\/version'/);
  });
});
