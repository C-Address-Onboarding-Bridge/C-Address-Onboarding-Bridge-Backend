import { Router } from 'express';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';

/**
 * GET /api/v1/version (#1190): which build this API is and which contract it
 * is pointed at, so operators and the SDK's compatibility check can tell.
 *
 * Unauthenticated and cacheable. Built once at startup from an allow-list of
 * public fields: nothing from the environment or the deployment record is
 * passed through wholesale, so RPC URLs (which can embed API keys), the
 * deployer and the init parameters never appear.
 */
export interface VersionInfo {
  /** APP_VERSION */
  apiVersion: string;
  /** Commit the image was built from (GIT_SHA build arg), or null. */
  gitSha: string | null;
  network: 'mainnet' | 'testnet' | 'futurenet' | 'standalone' | 'custom';
  networkPassphrase: string;
  /** The bridge contract this API calls (BRIDGE_CONTRACT_ID). */
  contractId: string | null;
  /** SHA-256 of the WASM the contract is expected to run. */
  wasmHash: string | null;
  wasmHashSource: 'deployment_record' | 'env' | null;
  /** The contract deployment this API's record describes, if any. */
  deployment: { deployedAt: string | null; deployTx: string | null; gitSha: string | null; gitTag: string | null } | null;
}

const NETWORKS: Record<string, VersionInfo['network']> = {
  'Public Global Stellar Network ; September 2015': 'mainnet',
  'Test SDF Network ; September 2015': 'testnet',
  'Test SDF Future Network ; October 2022': 'futurenet',
  'Standalone Network ; February 2017': 'standalone',
};

const HEX64 = /^[0-9a-f]{64}$/i;
const SHA = /^[0-9a-f]{7,40}$/i;
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export interface VersionSources {
  appVersion: string;
  gitSha?: string;
  networkPassphrase: string;
  contractId: string;
  expectedWasmHash?: string;
  /** Parsed deployments/deployment-<network>.json, or null when absent. */
  deploymentRecord: Record<string, unknown> | null;
}

/** Pure: everything the endpoint returns, from its inputs. */
export function buildVersionInfo(src: VersionSources): VersionInfo {
  const contractId = str(src.contractId);
  const rec = src.deploymentRecord;
  // A record for a different contract says nothing about this one.
  const recordApplies = !!rec && str(rec['contractId']) === contractId;
  const recordHash = recordApplies ? str(rec!['wasmHash']) : null;
  const envHash = str(src.expectedWasmHash);
  const wasmHash = recordHash && HEX64.test(recordHash) ? recordHash.toLowerCase() : envHash && HEX64.test(envHash) ? envHash.toLowerCase() : null;
  const gitSha = str(src.gitSha);
  const recSha = recordApplies ? str(rec!['gitSha']) : null;
  return {
    apiVersion: src.appVersion,
    gitSha: gitSha && SHA.test(gitSha) ? gitSha.toLowerCase() : null,
    network: NETWORKS[src.networkPassphrase] ?? 'custom',
    networkPassphrase: src.networkPassphrase,
    contractId,
    wasmHash,
    wasmHashSource: wasmHash === null ? null : wasmHash === recordHash?.toLowerCase() ? 'deployment_record' : 'env',
    deployment: recordApplies
      ? {
          deployedAt: str(rec!['deployedAt']),
          deployTx: str(rec!['deployTx']),
          gitSha: recSha && SHA.test(recSha) ? recSha.toLowerCase() : null,
          gitTag: str(rec!['gitTag']),
        }
      : null,
  };
}

/** deployments/deployment-<network>.json, written by scripts/deploy-contract.sh. */
export function readDeploymentRecord(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ file, err: (err as Error).message }, 'deployment record unreadable; /api/v1/version reports no WASM hash from it');
    }
    return null;
  }
}

export function defaultDeploymentRecordPath(passphrase: string): string {
  const network = NETWORKS[passphrase] ?? 'custom';
  return process.env.DEPLOYMENT_RECORD_PATH || path.resolve(process.cwd(), 'deployments', `deployment-${network}.json`);
}

export function createVersionRouter(info: VersionInfo, maxAgeSeconds = 300): Router {
  const body = JSON.stringify(info);
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
  const router = Router();
  router.get('/', (req, res) => {
    // The answer only changes with a deploy: let clients and CDNs cache it.
    res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}`);
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(body);
  });
  return router;
}

/** The router as mounted in index.ts, built once from config and the record. */
export function versionRouterFromConfig(): Router {
  const passphrase = config.soroban.networkPassphrase;
  return createVersionRouter(
    buildVersionInfo({
      appVersion: config.logging.version,
      gitSha: process.env.GIT_SHA,
      networkPassphrase: passphrase,
      contractId: config.soroban.bridgeContractId ?? '',
      expectedWasmHash: process.env.EXPECTED_WASM_HASH,
      deploymentRecord: readDeploymentRecord(defaultDeploymentRecordPath(passphrase)),
    }),
  );
}
