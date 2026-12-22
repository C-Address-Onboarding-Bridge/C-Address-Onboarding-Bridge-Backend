import { Address, xdr, rpc } from '@stellar/stellar-sdk';

/**
 * Admin self-test (#1193): checks each dependency the API needs, separately,
 * and reports what failed without leaking connection details.
 *
 * Unlike /health (cached, cheap, safe for load balancers), every call runs
 * every check live, so it is for operators after a deploy or during an
 * incident, behind the admin scope.
 */
export type CheckStatus = 'pass' | 'fail' | 'skipped';

export interface CheckResult {
  status: CheckStatus;
  latencyMs: number;
  /** Why it failed or was skipped. Sanitised: no URLs, hosts or credentials. */
  message?: string;
  details?: Record<string, string | number | boolean | null>;
}

export interface SelfTestReport {
  status: 'pass' | 'fail';
  startedAt: string;
  durationMs: number;
  checks: {
    database: CheckResult;
    redis: CheckResult;
    rpc: CheckResult;
    contract: CheckResult;
  };
}

/** What a check needs to touch; injected so the checks are testable. */
export interface SelfTestDeps {
  /** `SELECT 1` on the primary; null when DATABASE_URL is not set. */
  database: (() => Promise<void>) | null;
  /** PING; null when Redis is not configured. */
  redis: (() => Promise<string>) | null;
  /** RPC getHealth + latest ledger. */
  rpcHealth: () => Promise<{ status: string; latestLedger: number }>;
  /** The contract instance entry; null when BRIDGE_CONTRACT_ID is not set. */
  contractInstance: (() => Promise<{ found: boolean; wasmHash: string | null; lastModifiedLedger: number | null }>) | null;
  timeoutMs: number;
}

class CheckTimeout extends Error {
  constructor(ms: number) {
    super(`timed out after ${ms} ms`);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CheckTimeout(ms)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * An error as an operator-safe message: the error's code or class and its
 * message with anything address-like removed (URLs, user:pass@host, IPs,
 * host:port), since driver errors often embed the connection target.
 */
export function sanitizeError(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e?.code === 'string' ? e.code : undefined;
  const raw = typeof e?.message === 'string' ? e.message : String(err);
  const cleaned = raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\S+:\S+@\S+/g, '<credentials>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<address>')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{2,5}\b/gi, '<address>')
    .slice(0, 300);
  return code && !cleaned.includes(code) ? `${code}: ${cleaned}` : cleaned;
}

async function run(
  fn: (() => Promise<CheckResult['details'] | void>) | null,
  skippedBecause: string,
  timeoutMs: number,
): Promise<CheckResult> {
  if (!fn) return { status: 'skipped', latencyMs: 0, message: skippedBecause };
  const start = Date.now();
  try {
    const details = await withTimeout(fn(), timeoutMs);
    return { status: 'pass', latencyMs: Date.now() - start, ...(details ? { details } : {}) };
  } catch (err) {
    return { status: 'fail', latencyMs: Date.now() - start, message: sanitizeError(err) };
  }
}

export async function runSelfTest(deps: SelfTestDeps): Promise<SelfTestReport> {
  const startedAt = new Date();
  const t = deps.timeoutMs;
  const [database, redis, rpcCheck, contract] = await Promise.all([
    run(deps.database && (async () => { await deps.database!(); }), 'DATABASE_URL is not configured', t),
    run(
      deps.redis &&
        (async () => {
          const reply = await deps.redis!();
          if (reply !== 'PONG') throw new Error(`unexpected PING reply`);
        }),
      'Redis is not configured',
      t,
    ),
    run(
      async () => {
        const h = await deps.rpcHealth();
        if (h.status !== 'healthy') throw new Error(`RPC reports status "${h.status}"`);
        return { latestLedger: h.latestLedger };
      },
      '',
      t,
    ),
    run(
      deps.contractInstance &&
        (async () => {
          const c = await deps.contractInstance!();
          if (!c.found) throw new Error('contract instance not found on the configured network');
          return { wasmHash: c.wasmHash, lastModifiedLedger: c.lastModifiedLedger };
        }),
      'BRIDGE_CONTRACT_ID is not configured',
      t,
    ),
  ]);
  const checks = { database, redis, rpc: rpcCheck, contract };
  return {
    // Skipped checks are not failures: an unconfigured optional dependency is fine.
    status: Object.values(checks).some((c) => c.status === 'fail') ? 'fail' : 'pass',
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    checks,
  };
}

/** The contract's instance ledger key. */
export function contractInstanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

/** Wasm hash of a contract instance entry, or null for a non-WASM (e.g. SAC) contract. */
export function wasmHashOf(entry: rpc.Api.LedgerEntryResult): string | null {
  try {
    const exec = entry.val.contractData().val().instance().executable();
    return exec.switch().name === 'contractExecutableWasm' ? exec.wasmHash().toString('hex') : null;
  } catch {
    return null;
  }
}
