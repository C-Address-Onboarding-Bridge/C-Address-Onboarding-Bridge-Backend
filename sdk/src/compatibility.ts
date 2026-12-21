/**
 * SDK ↔ API compatibility check (#1190), driven by GET /api/v1/version.
 *
 * `evaluateCompatibility` is pure so integrators (and tests) can apply it to
 * a version document they already have; `BridgeClient.checkCompatibility()`
 * fetches the document and calls it.
 */
export interface ApiVersionInfo {
  apiVersion: string;
  gitSha: string | null;
  network: 'mainnet' | 'testnet' | 'futurenet' | 'standalone' | 'custom';
  networkPassphrase: string;
  contractId: string | null;
  wasmHash: string | null;
  wasmHashSource: 'deployment_record' | 'env' | null;
  deployment: { deployedAt: string | null; deployTx: string | null; gitSha: string | null; gitTag: string | null } | null;
}

export interface CompatibilityExpectations {
  /** The bridge contract you integrated against. */
  contractId?: string;
  /** SHA-256 of the contract WASM you audited or tested against. */
  wasmHash?: string;
  network?: ApiVersionInfo['network'];
  /** Oldest API version this code needs, e.g. "0.3.0". */
  minApiVersion?: string;
}

export type CompatibilityProblemCode =
  | 'api_version_incompatible'
  | 'api_version_too_old'
  | 'contract_mismatch'
  | 'wasm_mismatch'
  | 'wasm_unknown'
  | 'network_mismatch';

export interface CompatibilityProblem {
  code: CompatibilityProblemCode;
  /** 'error' makes the result incompatible; 'warning' does not. */
  severity: 'error' | 'warning';
  message: string;
}

export interface CompatibilityResult {
  compatible: boolean;
  problems: CompatibilityProblem[];
  server: ApiVersionInfo;
  sdkVersion: string;
}

function parseSemver(v: string): [number, number, number] | null {
  const m = v.trim().replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * Same API line as the SDK: equal major version, and for 0.x (where minor
 * releases may break) equal minor version too.
 */
export function sameApiLine(apiVersion: string, sdkVersion: string): boolean {
  const a = parseSemver(apiVersion);
  const s = parseSemver(sdkVersion);
  if (!a || !s) return false;
  return a[0] === s[0] && (s[0] !== 0 || a[1] === s[1]);
}

export function evaluateCompatibility(
  server: ApiVersionInfo,
  expect: CompatibilityExpectations,
  sdkVersion: string,
): CompatibilityResult {
  const problems: CompatibilityProblem[] = [];
  const add = (code: CompatibilityProblemCode, severity: 'error' | 'warning', message: string) =>
    problems.push({ code, severity, message });

  if (!sameApiLine(server.apiVersion, sdkVersion)) {
    add('api_version_incompatible', 'error', `API ${server.apiVersion} is not on the same release line as SDK ${sdkVersion}`);
  }
  if (expect.minApiVersion) {
    const have = parseSemver(server.apiVersion);
    const need = parseSemver(expect.minApiVersion);
    if (!have || !need || compare(have, need) < 0) {
      add('api_version_too_old', 'error', `API ${server.apiVersion} is older than the required ${expect.minApiVersion}`);
    }
  }
  if (expect.network && expect.network !== server.network) {
    add('network_mismatch', 'error', `API is on ${server.network}, expected ${expect.network}`);
  }
  if (expect.contractId && expect.contractId !== server.contractId) {
    add('contract_mismatch', 'error', `API calls contract ${server.contractId ?? '(none)'}, expected ${expect.contractId}`);
  }
  if (expect.wasmHash) {
    if (!server.wasmHash) {
      add('wasm_unknown', 'warning', 'API does not report a WASM hash, so the contract code cannot be checked');
    } else if (expect.wasmHash.toLowerCase() !== server.wasmHash) {
      add('wasm_mismatch', 'error', `contract WASM ${server.wasmHash} differs from the expected ${expect.wasmHash.toLowerCase()}`);
    }
  }
  return { compatible: !problems.some((p) => p.severity === 'error'), problems, server, sdkVersion };
}
