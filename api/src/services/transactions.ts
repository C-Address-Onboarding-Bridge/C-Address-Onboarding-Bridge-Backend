import { config } from '../config';
import { logger } from '../logger';
import { getReadPool } from './db';

/**
 * Maximum fee in basis points enforced by the Soroban bridge contract
 * (`max_fee_bps` constant). Fee updates beyond this value are rejected
 * both here and on-chain.
 */
export const CONTRACT_MAX_FEE_BPS = 1000;

export type TransactionStatus = 'pending' | 'success' | 'failed';

export interface TransactionRecord {
  id: string;
  txHash: string;
  sourceAddr: string;
  targetAddr: string;
  status: TransactionStatus;
  amount: string;
  fee: string;
  createdAt: string;
  currency: string;
  /** Id of the API key that created this transaction; used for tenant scoping. */
  apiKeyId: string;
}

export interface TransactionQueryParams {
  status?: TransactionStatus;
  fromDate?: string;
  toDate?: string;
  minAmount?: string;
  maxAmount?: string;
  limit?: number;
  offset?: number;
  cursor?: string;
  format?: 'json' | 'csv';
  /**
   * Restricts results to transactions created by this API key. Required
   * unless the caller holds `transactions:read:all`.
   */
  apiKeyId?: string;
  /** Run across all tenants (operator wide-read scope). Otherwise rows are limited to `apiKeyId` by row-level security (#1198). */
  allTenants?: boolean;
}

export interface FeeConfigState {
  feeBps: number;
  updatedAt: number;
  pendingFeeBps: number | null;
  timelockUntil: number | null;
}

export interface AdminAuditEntry {
  ts: number;
  action: string;
  actor: string;
  details: Record<string, unknown>;
}

export interface TransactionStats {
  total: number;
  byStatus: Record<TransactionStatus, number>;
  totalVolume: string;
  totalFees: string;
  averageAmount: string;
}

let feeConfigState: FeeConfigState = {
  feeBps: config.soroban.feeBps,
  updatedAt: Date.now(),
  pendingFeeBps: null,
  timelockUntil: null,
};
const adminAuditLog: AdminAuditEntry[] = [];

// #638 — helpers for DB-backed pagination

/**
 * Map a DB row (snake_case) to our TransactionRecord interface.
 */
function rowToRecord(row: Record<string, unknown>): TransactionRecord {
  return {
    id: String(row['id']),
    txHash: String(row['tx_hash']),
    sourceAddr: String(row['source_addr']),
    targetAddr: String(row['target_addr']),
    status: row['status'] as TransactionStatus,
    amount: String(row['amount']),
    fee: String(row['fee'] ?? '0'),
    createdAt: row['created_at_iso']
      ? String(row['created_at_iso'])
      : new Date(Number(row['created_at'])).toISOString(),
    currency: String(row['currency'] ?? 'XLM'),
    apiKeyId: String(row['api_key_id'] ?? 'legacy'),
  };
}

/** ISO date or date-time -> epoch ms, the unit of transactions.created_at. */
function toEpochMs(value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new RangeError(`invalid date: ${value}`);
  return ms;
}

const DEFAULT_TRANSACTIONS_LIMIT = 50;
const MAX_TRANSACTIONS_LIMIT = 200;

export async function listTransactions(params: TransactionQueryParams = {}): Promise<{ data: TransactionRecord[]; nextCursor: string | null; hasMore: boolean }> {
  // A read: served by the replica when it is caught up (#1197), and by the
  // primary for a tenant that has just written.
  const pool = getReadPool(params.apiKeyId)?.pool ?? null;
  if (!pool) {
    return { data: [], nextCursor: null, hasMore: false };
  }

  // Clamp limit to [1, MAX_TRANSACTIONS_LIMIT]
  const rawLimit = params.limit ?? DEFAULT_TRANSACTIONS_LIMIT;
  const limit = Math.min(Math.max(Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : DEFAULT_TRANSACTIONS_LIMIT, 1), MAX_TRANSACTIONS_LIMIT);
  // Fetch one extra row to detect hasMore
  const fetchLimit = limit + 1;

  // Clamp offset to >= 0
  const offset = Math.max(Number.isInteger(params.offset ?? 0) ? (params.offset ?? 0) : 0, 0);

  const conditions: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (params.apiKeyId !== undefined) {
    conditions.push(`api_key_id = $${idx++}`);
    values.push(params.apiKeyId);
  }
  if (params.status) {
    conditions.push(`status = $${idx++}`);
    values.push(params.status);
  }
  // created_at is BIGINT epoch milliseconds (migration 001), so compare
  // against epoch ms. Comparing it to an ISO string fails in Postgres.
  if (params.fromDate) {
    conditions.push(`created_at >= $${idx++}`);
    values.push(toEpochMs(params.fromDate));
  }
  if (params.toDate) {
    conditions.push(`created_at <= $${idx++}`);
    values.push(toEpochMs(params.toDate));
  }
  // Amounts are stored as NUMERIC integers (stroops/base units); truncate to BigInt string
  if (params.minAmount !== undefined) {
    const minInt = String(BigInt(Math.trunc(parseFloat(params.minAmount))));
    conditions.push(`amount::NUMERIC >= $${idx++}::NUMERIC`);
    values.push(minInt);
  }
  if (params.maxAmount !== undefined) {
    const maxInt = String(BigInt(Math.trunc(parseFloat(params.maxAmount))));
    conditions.push(`amount::NUMERIC <= $${idx++}::NUMERIC`);
    values.push(maxInt);
  }
  if (params.cursor) {
    conditions.push(`id > $${idx++}`);
    values.push(params.cursor);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  // Only columns the migrations create (001, 009). The table has no fee or
  // currency column; rowToRecord defaults them. (#1199 found this: the old
  // query selected both and failed on any migrated database.)
  const sql = `SELECT id, tx_hash, source_addr, target_addr, status, amount, api_key_id, created_at
               FROM transactions
               ${where}
               ORDER BY id ASC
               LIMIT $${idx++} OFFSET $${idx++}`;
  values.push(fetchLimit, offset);

  // Row-level security (#1198): the explicit WHERE above stays, and the
  // database enforces the same scope underneath it.
  const run = (client: { query: typeof pool.query }) => client.query<Record<string, unknown>>(sql, values);
  const result = params.allTenants
    ? await withSystemAccess(pool, run)
    : await withTenant(pool, params.apiKeyId ?? '', run);
  const rows = result.rows;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const data = page.map(rowToRecord);
  const nextCursor = hasMore ? (data[data.length - 1]?.id ?? null) : null;
  return { data, nextCursor, hasMore };
}

/**
 * Serialise a list of transaction records to CSV. Used by the export endpoint.
 */
export function serializeTransactionsCsv(transactions: TransactionRecord[]): string {
  const headers = ['id', 'txHash', 'sourceAddr', 'targetAddr', 'status', 'amount', 'fee', 'createdAt', 'currency'];

  const escapeField = (value: string): string => {
    // Wrap in quotes if the value contains a comma, double-quote, or newline
    if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  };

  const rows = transactions.map((tx) =>
    headers.map((key) => escapeField(String(tx[key as keyof TransactionRecord]))).join(','),
  );

  return [headers.join(','), ...rows].join('\n');
}

/**
 * Return aggregate stats — live from the DB when available.
 */
export async function getTransactionStats(): Promise<{
  total: number;
  byStatus: Record<TransactionStatus, number>;
}> {
  const pool = getReadPool()?.pool ?? null;
  if (!pool) {
    return { total: 0, byStatus: { pending: 0, success: 0, failed: 0 } };
  }

  // Operator-wide aggregate: spans tenants on purpose (#1198).
  {
    const result = await withSystemAccess(pool, (client) =>
      client.query<{ status: string; count: string }>(
        `SELECT status, COUNT(*)::TEXT AS count FROM transactions GROUP BY status`,
      ),
    );
    const byStatus: Record<TransactionStatus, number> = { pending: 0, success: 0, failed: 0 };
    let total = 0;
    for (const row of result.rows) {
      const s = row.status as TransactionStatus;
      const n = parseInt(row.count, 10);
      byStatus[s] = n;
      total += n;
    }
    return { total, byStatus };
  }
}

/**
 * Returns the current fee configuration state.
 *
 * The returned object is a snapshot of the in-memory fee config, including
 * the active `feeBps`, when it was last `updatedAt`, and any pending fee
 * change scheduled via {@link updateFeeConfig} along with its `timelockUntil`.
 */
export function getFeeConfig(): FeeConfigState {
  return { ...feeConfigState };
}

/**
 * #639 — Create/track a SetFee governance proposal instead of immediately mutating
 * the local fee config. Validates that feeBps does not exceed CONTRACT_MAX_FEE_BPS
 * (1000 bps) and that timelockMs is a non-negative finite integer.
 *
 * This function deliberately does NOT write to config.soroban.feeBps — the on-chain
 * fee is controlled exclusively by a governance SetFee proposal; the API should read
 * the live fee from the contract rather than holding its own copy.
 */
export function updateFeeConfig(
  feeBps: number,
  timelockMs: number,
): { pendingFeeBps: number; timelockUntil: number } {
  // Validate feeBps: must be in [0, CONTRACT_MAX_FEE_BPS]
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > CONTRACT_MAX_FEE_BPS) {
    throw new RangeError(
      `feeBps must be an integer in [0, ${CONTRACT_MAX_FEE_BPS}]; got ${feeBps}`,
    );
  }

  // Validate timelockMs: must be a non-negative finite integer
  if (!Number.isInteger(timelockMs) || !Number.isFinite(timelockMs) || timelockMs < 0) {
    throw new RangeError(`timelockMs must be a non-negative integer; got ${timelockMs}`);
  }

  const timelockUntil = Date.now() + timelockMs;

  // Track the pending proposal in memory — do NOT mutate config.soroban.feeBps
  feeConfigState = {
    ...feeConfigState,
    pendingFeeBps: feeBps,
    timelockUntil,
  };

  logger.info(
    { feeBps, timelockMs, timelockUntil },
    'SetFee governance proposal created — on-chain fee will be updated via proposal',
  );

  return { pendingFeeBps: feeBps, timelockUntil };
}

/**
 * #640 — Initiate a WithdrawFees governance proposal flow.
 *
 * Replaces the previous in-memory zero-out hack. The function records the
 * proposal and returns its details so the caller can track it on-chain.
 * Actual fund movement only happens when the governance proposal is executed
 * via the contract's `withdraw_fees(to, token, amount)` function.
 *
 * The accumulated fee balance is read from the contract via `accumulated_fees`
 * (or approximated from the DB when no contract call is available in this context).
 */
export async function withdrawAccumulatedFees(
  recipientAddress?: string,
  tokenAddress?: string,
): Promise<{
  proposalId: string;
  status: 'proposal_created';
  recipient: string;
  token: string;
  note: string;
}> {
  const proposalId = `withdraw_proposal_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const recipient = recipientAddress ?? 'governance_treasury';
  const token = tokenAddress ?? (config.soroban.bridgeContractId || 'contract_token');

  logger.info(
    { proposalId, recipient, token },
    'WithdrawFees governance proposal created — execute via contract withdraw_fees()',
  );

  return {
    proposalId,
    status: 'proposal_created',
    recipient,
    token,
    note: 'Execute this proposal on-chain via the contract withdraw_fees(to, token, amount) function.',
  };
}

/**
 * Appends an entry to the in-memory admin audit log.
 *
 * Records who performed an administrative action, what the action was, and
 * any structured `details` associated with it. The entry is timestamped at
 * the moment of the call and returned so callers can echo it back in a
 * response. Entries are appended in chronological order and are retrievable
 * via {@link getAdminAuditLog}.
 *
 * @param action  Short identifier for the admin action (e.g. `'fee.update'`).
 * @param details Arbitrary structured metadata describing the action.
 * @param actor   Identity of the admin performing the action. Defaults to `'admin'`.
 * @returns The recorded audit entry.
 */
export function recordAdminAction(
  action: string,
  details: Record<string, unknown>,
  actor = 'admin',
): AdminAuditEntry {
  const entry: AdminAuditEntry = {
    ts: Date.now(),
    action,
    actor,
    details,
  };
  adminAuditLog.push(entry);
  logger.info({ action, actor }, 'admin action recorded');
  return entry;
}

/**
 * Returns the recorded admin audit log.
 *
 * Backs `GET /api/v1/admin/audit`. Returns a shallow copy of the entries so
 * callers cannot mutate the internal log, preserving append-only semantics.
 */
export function getAdminAuditLog(): AdminAuditEntry[] {
  return adminAuditLog.map((entry) => ({ ...entry }));
}
