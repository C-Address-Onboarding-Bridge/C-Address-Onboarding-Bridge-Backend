import crypto from 'crypto';
import type {
  CexConfig,
  GetWithdrawalStatusHandler,
  WithdrawalHandler,
  WithdrawalRequest,
  WithdrawalResult,
} from './withdrawal-router';
import { stroopsToDecimal } from './withdrawal-router';
import { clientOrderIdFor, getFromExchange, isTimeoutError, postToExchange } from './http';

/**
 * Bybit v5 API-Sign: hex(HMAC-SHA256(apiSecret,
 * timestamp + apiKey + recvWindow + rawRequestBodyOrQueryString)).
 */
export function createBybitApiSignature(
  timestamp: string,
  apiKey: string,
  recvWindow: string,
  payload: string,
  apiSecret: string,
): string {
  return crypto
    .createHmac('sha256', apiSecret)
    .update(`${timestamp}${apiKey}${recvWindow}${payload}`)
    .digest('hex');
}

const BYBIT_RECV_WINDOW = '5000';

function bybitHeaders(
  payload: string,
  config: CexConfig,
): Record<string, string> {
  const timestamp = String(Date.now());
  return {
    'Content-Type': 'application/json',
    'X-BAPI-API-KEY': config.apiKey ?? '',
    'X-BAPI-SIGN': createBybitApiSignature(timestamp, config.apiKey ?? '', BYBIT_RECV_WINDOW, payload, config.apiSecret ?? ''),
    'X-BAPI-TIMESTAMP': timestamp,
    'X-BAPI-RECV-WINDOW': BYBIT_RECV_WINDOW,
    'X-BAPI-SIGN-TYPE': '0',
  };
}

/** Maps a network identifier to Bybit's `chain` parameter (e.g. `Stellar (XLM)`). */
function bybitChain(network: string, asset: string): string {
  if (network.toLowerCase() === 'stellar') return `Stellar (${asset.toUpperCase()})`;
  return network;
}

interface BybitResponse<T> {
  retCode?: number;
  retMsg?: string;
  result?: T;
}

interface BybitWithdrawalRecord {
  orderId?: string;
  txid?: string;
  status?: number;
  coin?: string;
  amount?: string;
}

function mapBybitStatus(status: number | undefined): WithdrawalResult['status'] {
  switch (status) {
    case 6: // Completed
    case 21: // Success
      return 'completed';
    case 5: // Rejected / failed
    case 8: // Cancelled
      return 'failed';
    default: // 1 pending review, 2 pending approval, 3 review failed, 4 approved …
      return 'processing';
  }
}

/**
 * Bybit withdrawal adapter (ADR-006, #1231). Withdrawals are created via
 * `POST /v5/asset/withdraw/withdraw`. Bybit has no client order id field on
 * withdrawals, so the deterministic `clientOrderId` is kept on the result and
 * reconciled through the exchange's withdrawal record list.
 */
export const bybitWithdrawalHandler: WithdrawalHandler = async (
  req: WithdrawalRequest,
  config: CexConfig,
): Promise<WithdrawalResult> => {
  const decimalAmount = stroopsToDecimal(req.amount);
  const clientOrderId = clientOrderIdFor('bybit', req);

  try {
    const body = JSON.stringify({
      coin: req.asset.toUpperCase(),
      chain: bybitChain(req.network, req.asset),
      address: req.destinationAddress,
      amount: decimalAmount,
      timestamp: Date.now(),
      ...(req.destinationTag ? { tag: req.destinationTag } : {}),
    });

    const res = await postToExchange(
      `${config.apiBaseUrl}/v5/asset/withdraw/withdraw`,
      bybitHeaders(body, config),
      body,
    );

    const data = (await res.json().catch(() => ({}))) as BybitResponse<{ orderId?: string }>;

    if (!res.ok || data.retCode !== 0) {
      console.error(`bybit withdrawal failed: ${res.status} ${data.retMsg ?? ''}`);
      return { success: false, withdrawalId: `byt-${clientOrderId}`, clientOrderId, status: 'failed', amount: decimalAmount };
    }

    const orderId = data.result?.orderId ?? clientOrderId;
    return {
      success: true,
      withdrawalId: `byt-${orderId}`,
      clientOrderId,
      status: 'pending',
      estimatedCompletion: '5-30 minutes',
      amount: decimalAmount,
    };
  } catch (err) {
    if (isTimeoutError(err)) {
      console.error('bybit API timeout — outcome unknown:', err.message);
      return { success: false, withdrawalId: `byt-${clientOrderId}`, clientOrderId, status: 'unknown', error: err.message, amount: decimalAmount };
    }
    console.error('bybit API error:', err);
    return { success: false, withdrawalId: `byt-${clientOrderId}`, clientOrderId, status: 'failed', amount: decimalAmount };
  }
};

/**
 * Resolves an `unknown`-status Bybit withdrawal via
 * `GET /v5/asset/draw-record/list`. Bybit does not expose a client-order-id
 * filter, so records are matched on coin and destination amount, newest
 * first. Returns `null` when no conclusive record exists yet.
 */
export const bybitGetWithdrawalStatus: GetWithdrawalStatusHandler = async (
  clientOrderId: string,
  config: CexConfig,
  hint?: { asset?: string; amount?: string },
): Promise<WithdrawalResult | null> => {
  const query = 'coin=&limit=50';
  try {
    const res = await getFromExchange(
      `${config.apiBaseUrl}/v5/asset/draw-record/list?${query}`,
      bybitHeaders(query, config),
    );

    const data = (await res.json().catch(() => ({}))) as BybitResponse<{ list?: BybitWithdrawalRecord[] }>;

    if (!res.ok || data.retCode !== 0) {
      console.error(`bybit draw-record lookup failed: ${res.status} ${data.retMsg ?? ''}`);
      return null;
    }

    const records = data.result?.list ?? [];
    const decimalAmount = hint?.amount ? stroopsToDecimal(hint.amount) : undefined;
    const record = records.find(
      (r) =>
        (!hint?.asset || r.coin?.toUpperCase() === hint.asset.toUpperCase()) &&
        (!decimalAmount || r.amount === decimalAmount),
    );
    if (!record) return null;

    const status = mapBybitStatus(record.status);
    return {
      success: status !== 'failed',
      withdrawalId: `byt-${record.orderId ?? clientOrderId}`,
      txHash: record.txid,
      clientOrderId,
      status,
    };
  } catch (err) {
    console.error('bybit withdrawal status lookup error:', err);
    return null;
  }
};
