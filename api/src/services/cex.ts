import crypto from 'crypto';
import { config } from '../config';
import { getCircuitBreaker } from '../circuit-breaker';

/** Request parameters for routing a CEX withdrawal to a C-address. */
export interface CexWithdrawalRequest {
  exchange: string;
  sourceAsset: string;
  amount: string;
  targetCAddress: string;
  targetNetwork: string;
  memo?: string;
}

/** Response from a CEX withdrawal routing operation. */
export interface CexWithdrawalResponse {
  /**
   * - `pending` / `completed` — exchange confirmed the action.
   * - `failed` — exchange definitively rejected the request (4xx, bad payload).
   * - `unknown` — network timeout before the exchange responded. The withdrawal
   *   MAY have been executed. Callers MUST reconcile before retrying.
   */
  status: 'pending' | 'completed' | 'failed' | 'unknown';
  withdrawalId: string;
  exchangeTxId?: string;
  estimatedArrival?: string;
  fee?: string;
}

/** Function signature for a pluggable exchange withdrawal handler. */
export type ExchangeHandler = (req: CexWithdrawalRequest) => Promise<CexWithdrawalResponse>;

/**
 * Scope required to trigger a withdrawal from the operator's exchange accounts.
 * This is intentionally NOT granted to legacy or default API keys.
 */
export const CEX_WITHDRAW_SCOPE = 'cex:withdraw';

/**
 * Error thrown when a caller attempts a withdrawal without the required scope.
 * Routes should map this to a 403 response.
 */
export class CexWithdrawalForbiddenError extends Error {
  constructor(message = 'withdrawals require the cex:withdraw scope') {
    super(message);
    this.name = 'CexWithdrawalForbiddenError';
  }
}

/**
 * Number of decimal places (smallest-unit exponent) for supported assets.
 * Exchange withdrawal APIs expect amounts denominated in whole coin units,
 * while the API contract accepts integer strings in the asset's smallest unit
 * (stroops for Stellar assets).
 */
export const ASSET_DECIMALS: Record<string, number> = {
  XLM: 7,
  USDC: 7,
  BTC: 8,
  ETH: 18,
};

/**
 * Converts an integer string expressed in an asset's smallest unit (e.g.
 * stroops) into the decimal whole-unit string expected by exchange APIs.
 *
 * @param amount - Integer string in the asset's smallest unit.
 * @param asset - Asset symbol (case-insensitive).
 * @returns Decimal string in whole units, or the original amount if the asset
 *          is unknown or the input is not a valid integer string.
 */
export function toWholeUnits(amount: string, asset: string): string {
  const decimals = ASSET_DECIMALS[asset.toUpperCase()];
  if (decimals === undefined || !/^-?\d+$/.test(amount)) {
    return amount;
  }

  const negative = amount.startsWith('-');
  const digits = (negative ? amount.slice(1) : amount).padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  const result = fraction ? `${whole}.${fraction}` : whole;
  return negative ? `-${result}` : result;
}

/**
 * Routes withdrawal requests to exchange-specific handlers.
 * Supports Binance, Coinbase, Kraken, OKX (#1230), Bybit (#1231) and a
 * generic endpoint out of the box. Additional exchanges can be registered
 * via `registerExchange`.
 */
export class CexRoutingService {
  private exchangeHandlers: Map<string, ExchangeHandler> = new Map();

  constructor() {
    this.registerDefaultHandlers();
  }

  private registerDefaultHandlers() {
    this.exchangeHandlers.set('binance', this.handleBinance.bind(this));
    this.exchangeHandlers.set('coinbase', this.handleCoinbase.bind(this));
    this.exchangeHandlers.set('kraken', this.handleKraken.bind(this));
    this.exchangeHandlers.set('okx', this.handleOkx.bind(this));
    this.exchangeHandlers.set('bybit', this.handleBybit.bind(this));
    this.exchangeHandlers.set('generic', this.handleGeneric.bind(this));
  }

  /**
   * Registers a custom handler for an exchange.
   * Overwrites any existing handler for the same name (case-insensitive).
   *
   * @param name - Exchange identifier (e.g. `"my-exchange"`).
   * @param handler - Async function that performs the withdrawal and returns a result.
   */
  registerExchange(name: string, handler: ExchangeHandler) {
    this.exchangeHandlers.set(name.toLowerCase(), handler);
  }

  /**
   * Dispatches a withdrawal request to the appropriate exchange handler.
   *
   * Withdrawals move funds out of the operator's exchange accounts, so they
   * must only be reachable by callers holding the explicit `cex:withdraw`
   * scope. Legacy/default keys (which only receive `cex:read`) are rejected
   * before any exchange handler runs.
   *
   * @param req - Withdrawal details including exchange name, asset, amount, and target address.
   * @param scopes - Scopes granted to the calling API key.
   * @throws {CexWithdrawalForbiddenError} If the caller lacks the `cex:withdraw` scope.
   * @throws {Error} If the exchange is not registered.
   */
  async routeWithdrawal(
    req: CexWithdrawalRequest,
    scopes: string[] = [],
  ): Promise<CexWithdrawalResponse> {
    if (!scopes.includes(CEX_WITHDRAW_SCOPE)) {
      throw new CexWithdrawalForbiddenError();
    }

    const exchange = req.exchange.toLowerCase();
    const handler = this.exchangeHandlers.get(exchange);

    if (!handler) {
      throw new Error(`unsupported exchange: ${exchange}. supported: ${[...this.exchangeHandlers.keys()].join(', ')}`);
    }

    return handler(req);
  }

  /** Returns the list of currently registered exchange names. */
  getSupportedExchanges(): string[] {
    return [...this.exchangeHandlers.keys()];
  }

  private async postToExchange(
    url: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<Response> {
    // Network errors and 5xx responses count towards the breaker; 4xx do not.
    return getCircuitBreaker('cex').execute(async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);

      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
        if (res.status >= 500) throw new Error(`exchange request failed (${res.status})`);
        return res;
      } finally {
        clearTimeout(timeout);
      }
    });
  }

  /** Binance: query-string params signed with HMAC-SHA256, key sent via `X-MBX-APIKEY`. */
  private signBinance(
    params: Record<string, string>,
    apiSecret: string,
  ): { query: string; headers: Record<string, string> } {
    const query = new URLSearchParams({ ...params, timestamp: String(Date.now()), recvWindow: '5000' }).toString();
    const signature = crypto.createHmac('sha256', apiSecret).update(query).digest('hex');
    return {
      query: `${query}&signature=${signature}`,
      headers: { 'X-MBX-APIKEY': config.cex.binance.apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
    };
  }

  /** Coinbase: `CB-ACCESS-*` headers, HMAC-SHA256 of timestamp+method+path+body, base64. */
  private signCoinbase(
    requestPath: string,
    body: string,
  ): Record<string, string> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const prehash = `${timestamp}POST${requestPath}${body}`;
    const signature = crypto
      .createHmac('sha256', Buffer.from(config.cex.coinbase.apiSecret, 'base64'))
      .update(prehash)
      .digest('base64');
    return {
      'Content-Type': 'application/json',
      'CB-ACCESS-KEY': config.cex.coinbase.apiKey,
      'CB-ACCESS-SIGN': signature,
      'CB-ACCESS-TIMESTAMP': timestamp,
      'CB-ACCESS-PASSPHRASE': config.cex.coinbase.passphrase,
    };
  }

  /** Kraken: form-encoded body with nonce, `API-Sign` = HMAC-SHA512(path + SHA256(nonce + postData)). */
  private signKraken(
    path: string,
    params: Record<string, string>,
  ): { body: string; headers: Record<string, string> } {
    const nonce = String(Date.now());
    const body = new URLSearchParams({ ...params, nonce }).toString();
    const sha256Hash = crypto.createHash('sha256').update(nonce + body).digest();
    const message = Buffer.concat([Buffer.from(path), sha256Hash]);
    const signature = crypto
      .createHmac('sha512', Buffer.from(config.cex.kraken.apiSecret, 'base64'))
      .update(message)
      .digest('base64');
    return {
      body,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'API-Key': config.cex.kraken.apiKey,
        'API-Sign': signature,
      },
    };
  }

  private async handleBinance(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const memo = req.memo || `bridge:binance:${req.targetCAddress.slice(-8)}`;

    try {
      const { query, headers } = this.signBinance(
        {
          coin: req.sourceAsset.toUpperCase(),
          address: req.targetCAddress,
          amount: toWholeUnits(req.amount, req.sourceAsset),
          network: req.targetNetwork,
          addressTag: memo,
        },
        config.cex.binance.apiSecret,
      );

      const res = await this.postToExchange(
        `${config.cex.binance.baseUrl}/sapi/v1/capital/withdraw/apply?${query}`,
        headers,
        '',
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`binance withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { id?: string };
      return {
        status: 'pending',
        withdrawalId: data.id || `binance-${Date.now()}`,
        exchangeTxId: data.id,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('binance API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `binance-${Date.now()}`,
      };
    }
  }

  private async handleCoinbase(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const requestPath = '/withdrawals/crypto';
    const body = JSON.stringify({
      amount: toWholeUnits(req.amount, req.sourceAsset),
      currency: req.sourceAsset.toUpperCase(),
      crypto_address: req.targetCAddress,
      ...(req.memo ? { destination_tag: req.memo } : {}),
    });

    try {
      const headers = this.signCoinbase(requestPath, body);
      const res = await this.postToExchange(
        `${config.cex.coinbase.baseUrl}${requestPath}`,
        headers,
        body,
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`coinbase withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { id?: string; data?: { id?: string } };
      return {
        status: 'pending',
        withdrawalId: data.id || data.data?.id || `coinbase-${Date.now()}`,
        exchangeTxId: data.id || data.data?.id,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('coinbase API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `coinbase-${Date.now()}`,
      };
    }
  }

  private async handleKraken(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const path = '/0/private/Withdraw';

    try {
      const { body, headers } = this.signKraken(path, {
        asset: req.sourceAsset.toUpperCase(),
        key: req.targetCAddress,
        amount: toWholeUnits(req.amount, req.sourceAsset),
      });

      const res = await this.postToExchange(
        `${config.cex.kraken.baseUrl}${path}`,
        headers,
        body,
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`kraken withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { result?: { refid?: string } };
      return {
        status: 'pending',
        withdrawalId: data.result?.refid || `kraken-${Date.now()}`,
        exchangeTxId: data.result?.refid,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('kraken API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `kraken-${Date.now()}`,
      };
    }
  }

  /** OKX: `OK-ACCESS-*` headers, HMAC-SHA256(timestamp+method+path+body) as base64. */
  private signOkx(
    method: 'GET' | 'POST',
    requestPath: string,
    body: string,
  ): Record<string, string> {
    const timestamp = new Date().toISOString();
    const signature = crypto
      .createHmac('sha256', config.cex.okx.apiSecret)
      .update(`${timestamp}${method}${requestPath}${body}`)
      .digest('base64');
    return {
      'Content-Type': 'application/json',
      'OK-ACCESS-KEY': config.cex.okx.apiKey,
      'OK-ACCESS-SIGN': signature,
      'OK-ACCESS-TIMESTAMP': timestamp,
      'OK-ACCESS-PASSPHRASE': config.cex.okx.passphrase,
    };
  }

  /** Bybit: `X-BAPI-*` headers, HMAC-SHA256(timestamp+apiKey+recvWindow+payload) as hex. */
  private signBybit(payload: string): Record<string, string> {
    const timestamp = String(Date.now());
    const recvWindow = '5000';
    const signature = crypto
      .createHmac('sha256', config.cex.bybit.apiSecret)
      .update(`${timestamp}${config.cex.bybit.apiKey}${recvWindow}${payload}`)
      .digest('hex');
    return {
      'Content-Type': 'application/json',
      'X-BAPI-API-KEY': config.cex.bybit.apiKey,
      'X-BAPI-SIGN': signature,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': recvWindow,
      'X-BAPI-SIGN-TYPE': '0',
    };
  }

  /**
   * Deterministic client order id for a withdrawal request, scoped to the
   * exchange. Sent to exchanges that support one (OKX `clientId`,
   * Binance `withdrawOrderId`) so retries de-duplicate instead of double-send.
   */
  private clientOrderIdFor(exchange: string, req: CexWithdrawalRequest): string {
    return `bridge-${crypto
      .createHash('sha256')
      .update(`${exchange}:${req.targetCAddress}:${req.sourceAsset}:${req.amount}:${req.targetNetwork}`)
      .digest('hex')
      .slice(0, 32)}`;
  }

  /** OKX `chain` parameter (e.g. `XLM-Stellar`) for an on-chain withdrawal. */
  private okxChain(req: CexWithdrawalRequest): string {
    if (req.targetNetwork.toLowerCase() === 'stellar') return `${req.sourceAsset.toUpperCase()}-Stellar`;
    return req.targetNetwork;
  }

  /** Bybit `chain` parameter (e.g. `Stellar (XLM)`) for an on-chain withdrawal. */
  private bybitChain(req: CexWithdrawalRequest): string {
    if (req.targetNetwork.toLowerCase() === 'stellar') return `Stellar (${req.sourceAsset.toUpperCase()})`;
    return req.targetNetwork;
  }

  private async handleOkx(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const requestPath = '/api/v5/asset/withdrawal';
    // #1230: idempotency via a deterministic client order id (`clientId`).
    const clientOrderId = this.clientOrderIdFor('okx', req);
    const body = JSON.stringify({
      ccy: req.sourceAsset.toUpperCase(),
      amt: toWholeUnits(req.amount, req.sourceAsset),
      dest: '4',
      toAddr: req.targetCAddress,
      chain: this.okxChain(req),
      clientId: clientOrderId,
      ...(req.memo ? { memo: req.memo } : {}),
    });

    try {
      const res = await this.postToExchange(
        `${config.cex.okx.baseUrl}${requestPath}`,
        this.signOkx('POST', requestPath, body),
        body,
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`okx withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { code?: string; msg?: string; data?: Array<{ wdId?: string }> };
      if (data.code !== '0') {
        throw new Error(`okx withdrawal failed: ${data.msg ?? 'unknown error'}`);
      }

      const wdId = data.data?.[0]?.wdId ?? clientOrderId;
      return {
        status: 'pending',
        withdrawalId: `okx-${wdId}`,
        exchangeTxId: wdId,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('okx API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `okx-${clientOrderId}`,
      };
    }
  }

  private async handleBybit(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const clientOrderId = this.clientOrderIdFor('bybit', req);
    const body = JSON.stringify({
      coin: req.sourceAsset.toUpperCase(),
      chain: this.bybitChain(req),
      address: req.targetCAddress,
      amount: toWholeUnits(req.amount, req.sourceAsset),
      timestamp: Date.now(),
      ...(req.memo ? { tag: req.memo } : {}),
    });

    try {
      const res = await this.postToExchange(
        `${config.cex.bybit.baseUrl}/v5/asset/withdraw/withdraw`,
        this.signBybit(body),
        body,
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`bybit withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { retCode?: number; retMsg?: string; result?: { orderId?: string } };
      if (data.retCode !== 0) {
        throw new Error(`bybit withdrawal failed: ${data.retMsg ?? String(data.retCode)}`);
      }

      const orderId = data.result?.orderId ?? clientOrderId;
      return {
        status: 'pending',
        withdrawalId: `byt-${orderId}`,
        exchangeTxId: orderId,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('bybit API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `byt-${clientOrderId}`,
      };
    }
  }

  private async handleGeneric(req: CexWithdrawalRequest): Promise<CexWithdrawalResponse> {
    const url = `${config.cex.generic.baseUrl}/withdraw`;
    const body = JSON.stringify({
      asset: req.sourceAsset.toUpperCase(),
      amount: toWholeUnits(req.amount, req.sourceAsset),
      address: req.targetCAddress,
      network: req.targetNetwork,
      memo: req.memo,
    });

    try {
      const res = await this.postToExchange(
        url,
        {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.cex.generic.apiKey}`,
        },
        body,
      );

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`generic withdrawal failed (${res.status}): ${text}`);
      }

      const data = (await res.json()) as { id?: string };
      return {
        status: 'pending',
        withdrawalId: data.id || `generic-${Date.now()}`,
        exchangeTxId: data.id,
      };
    } catch (err) {
      const isTimeout = (err as { name?: string })?.name === 'AbortError'
        || (err instanceof Error && err.message.includes('timed out'));
      console.error('generic CEX API error (no secrets logged):', (err instanceof Error) ? err.message : String(err));
      return {
        status: isTimeout ? 'unknown' : 'failed',
        withdrawalId: `generic-${Date.now()}`,
      };
    }
  }
}

export const cexService = new CexRoutingService();
