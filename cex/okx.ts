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
 * OKX API-Sign for the v5 REST API: Base64(HMAC-SHA256(secret,
 * timestamp + method + requestPath + body)) where `body` is the raw JSON body
 * for POST/`''` for GET (the query string is part of requestPath).
 */
export function createOkxApiSignature(
  timestamp: string,
  method: string,
  requestPath: string,
  body: string,
  apiSecret: string,
): string {
  return crypto
    .createHmac('sha256', apiSecret)
    .update(`${timestamp}${method}${requestPath}${body}`)
    .digest('base64');
}

function okxHeaders(
  method: 'GET' | 'POST',
  requestPath: string,
  body: string,
  config: CexConfig,
): Record<string, string> {
  const timestamp = new Date().toISOString();
  return {
    'Content-Type': 'application/json',
    'OK-ACCESS-KEY': config.apiKey ?? '',
    'OK-ACCESS-SIGN': createOkxApiSignature(timestamp, method, requestPath, body, config.apiSecret ?? ''),
    'OK-ACCESS-TIMESTAMP': timestamp,
    'OK-ACCESS-PASSPHRASE': config.apiPassphrase ?? '',
  };
}

/** Maps an OKX on-chain network name (e.g. `stellar`) to OKX's `chain` parameter. */
function okxChain(asset: string, network: string): string {
  if (network.toLowerCase() === 'stellar') return `${asset.toUpperCase()}-Stellar`;
  return network;
}

interface OkxResponse<T> {
  code?: string;
  msg?: string;
  data?: T[];
}

interface OkxWithdrawalRecord {
  wdId?: string;
  clientId?: string;
  state?: string;
  txId?: string;
  chain?: string;
}

function mapOkxState(state: string | undefined): WithdrawalResult['status'] {
  const s = (state ?? '').toLowerCase();
  if (s.includes('complete') || s.includes('success')) return 'completed';
  if (s.includes('cancel') || s.includes('reject') || s.includes('fail')) return 'failed';
  if (s.includes('pending') || s.includes('review') || s.includes('processing')) return 'processing';
  return 'pending';
}

/**
 * OKX withdrawal adapter (ADR-006). Withdrawals are created via
 * `POST /api/v5/asset/withdrawal`. Idempotency: the deterministic
 * `clientId` (#1230-style client order id) is sent with every attempt, so a
 * retry of the same logical withdrawal cannot double-send.
 */
export const okxWithdrawalHandler: WithdrawalHandler = async (
  req: WithdrawalRequest,
  config: CexConfig,
): Promise<WithdrawalResult> => {
  const decimalAmount = stroopsToDecimal(req.amount);
  const clientOrderId = clientOrderIdFor('okx', req);
  const requestPath = '/api/v5/asset/withdrawal';

  try {
    const body = JSON.stringify({
      ccy: req.asset.toUpperCase(),
      amt: decimalAmount,
      dest: '4', // 4 = on-chain withdrawal
      toAddr: req.destinationAddress,
      chain: okxChain(req.asset, req.network),
      clientId: clientOrderId,
      ...(req.destinationTag ? { memo: req.destinationTag } : {}),
    });

    const res = await postToExchange(
      `${config.apiBaseUrl}${requestPath}`,
      okxHeaders('POST', requestPath, body, config),
      body,
    );

    const data = (await res.json().catch(() => ({}))) as OkxResponse<OkxWithdrawalRecord>;

    if (!res.ok || data.code !== '0') {
      console.error(`okx withdrawal failed: ${res.status} ${data.msg ?? ''}`);
      return { success: false, withdrawalId: `okx-${clientOrderId}`, clientOrderId, status: 'failed', amount: decimalAmount };
    }

    const wdId = data.data?.[0]?.wdId ?? clientOrderId;
    return {
      success: true,
      withdrawalId: `okx-${wdId}`,
      clientOrderId,
      status: 'pending',
      estimatedCompletion: '5-30 minutes',
      amount: decimalAmount,
    };
  } catch (err) {
    if (isTimeoutError(err)) {
      console.error('okx API timeout — outcome unknown:', err.message);
      return { success: false, withdrawalId: `okx-${clientOrderId}`, clientOrderId, status: 'unknown', error: err.message, amount: decimalAmount };
    }
    console.error('okx API error:', err);
    return { success: false, withdrawalId: `okx-${clientOrderId}`, clientOrderId, status: 'failed', amount: decimalAmount };
  }
};

/**
 * Resolves an `unknown`-status OKX withdrawal by looking the deterministic
 * `clientId` up in `GET /api/v5/asset/withdrawal-history`. Returns `null`
 * when the exchange cannot be reached or has no record yet, leaving the
 * withdrawal ambiguous for the next reconciliation pass.
 */
export const okxGetWithdrawalStatus: GetWithdrawalStatusHandler = async (
  clientOrderId: string,
  config: CexConfig,
): Promise<WithdrawalResult | null> => {
  const requestPath = `/api/v5/asset/withdrawal-history?clientId=${encodeURIComponent(clientOrderId)}`;

  try {
    const res = await getFromExchange(
      `${config.apiBaseUrl}${requestPath}`,
      okxHeaders('GET', requestPath, '', config),
    );

    const data = (await res.json().catch(() => ({}))) as OkxResponse<OkxWithdrawalRecord>;

    if (!res.ok || data.code !== '0') {
      console.error(`okx withdrawal history lookup failed: ${res.status} ${data.msg ?? ''}`);
      return null;
    }

    const record = data.data?.[0];
    if (!record) return null;

    const status = mapOkxState(record.state);
    return {
      success: status !== 'failed',
      withdrawalId: `okx-${record.wdId ?? clientOrderId}`,
      txHash: record.txId,
      clientOrderId,
      status,
    };
  } catch (err) {
    console.error('okx withdrawal status lookup error:', err);
    return null;
  }
};
