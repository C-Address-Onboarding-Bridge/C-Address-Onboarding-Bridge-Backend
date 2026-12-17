import type { SupportedLocale } from './i18n/types.js';

export type BridgeStatus = 'pending' | 'success' | 'failed' | 'expired';
export type RequestValue = string | number | boolean | undefined;
export type RequestParams = Record<string, RequestValue>;
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// ─── Token Types ──────────────────────────────────────────────────────────────

/** Discriminated union representing a token type for bridge operations. */
export type Token =
  | { type: 'native' }
  | { type: 'sac'; contractId: string };

/** Metadata for a Stellar Asset Converter (SAC) token. */
export interface TokenMetadata {
  /** Number of decimal places the token uses (e.g. 6 for USDC, 7 for XLM). */
  decimals: number;
  /** Human-readable token name. */
  name: string;
  /** Token symbol (e.g. `USDC`, `yUSDC`). */
  symbol: string;
  /** Issuer account address (G-address), if applicable. */
  issuer?: string;
}

/** Parameters for requesting token metadata. */
export interface TokenMetadataParams {
  contractId: string;
}

export interface AssetInfo {
  contractId: string;
  symbol: string;
  decimals: number;
  minimumAmount: string;
  status: string;
}

export interface RequestOptions {
  timeout?: number;
  /**
   * Optional signal used to cancel the request. When aborted, the in-flight
   * request rejects with an `AbortError` and no further retries are attempted.
   */
  signal?: AbortSignal;
  /**
   * Idempotency key for non-idempotent POSTs (e.g. fund submission). Reuse the
   * same key when re-submitting the same transaction so the server can
   * deduplicate it; a key is generated per call when omitted.
   */
  idempotencyKey?: string;
}

/** Parameters for requesting a funding quote. */
export interface QuoteParams {
  /** Asset code to send (e.g. `XLM`, `USDC`). */
  sourceAsset: string;
  /** Amount in stroops as an integer string. */
  amount: string;
  /** Destination C-address or G-address. */
  targetAddress: string;
  /** Optional token specification. When provided, the SDK will use the token contract for the operation. Defaults to native XLM when omitted. */
  token?: Token;
}

/** Fee quote returned by the bridge API. */
export interface Quote {
  /** Protocol fee in stroops. */
  estimatedFee: string;
  /** Amount the recipient will receive after fees, in stroops. */
  expectedReceive: string;
  /** Fee rate in basis points (1 bps = 0.01%). */
  feeBps: number;
  /** Exchange rate applied (currently always `"1.0"`). */
  rate: string;
  /** Canonical API fee amount; `estimatedFee` is retained for compatibility. */
  fee?: string;
  rebateBps?: number;
  quoteId?: string;
  expiresAt?: string | number;
}

/** Parameters for preparing an unsigned funding transaction. */
export interface FundParams {
  sourceAddress: string;
  targetAddress: string;
  /** Token contract address (C-address). Kept for backward compatibility; prefer `token` for type safety. */
  tokenAddress: string;
  /** Amount in stroops as an integer string. */
  amount: string;
  memo?: string;
  /** Optional typed token specification. When provided alongside `tokenAddress`, `token` takes precedence for fee/metadata logic. Defaults to native XLM when omitted. */
  token?: Token;
}

/** Parameters for submitting a pre-signed transaction XDR. */
export interface FundWithXdrParams {
  /** Base64-encoded signed transaction envelope. */
  signedXdr: string;
}

/** Result of a funding transaction submission. */
export interface FundingResult {
  status: BridgeStatus;
  hash: string;
  error?: string;
}

/** Live status of a previously submitted transaction. */
export interface TransactionStatus {
  status: BridgeStatus;
  hash: string;
  error?: string;
}

/** Parameters for generating a MoonPay widget URL. */
export interface MoonpayWidgetParams {
  currencyCode?: string;
  walletAddress: string;
  walletNetwork?: string;
  baseCurrencyAmount?: number;
  baseCurrencyCode?: string;
  email?: string;
}

/** Response containing a MoonPay widget URL. */
export interface MoonpayWidgetResult {
  url: string;
}

/** Parameters for generating a Transak widget URL. */
export interface TransakWidgetParams {
  walletAddress: string;
  network?: string;
  fiatCurrency?: string;
  cryptoCurrency?: string;
  fiatAmount?: number;
  email?: string;
  redirectURL?: string;
}

/** Response containing a Transak widget URL. */
export interface TransakWidgetResult {
  url: string;
}

/** Parameters for routing a CEX withdrawal to a C-address. */
export interface CexWithdrawalParams {
  exchange: 'binance' | 'coinbase' | 'kraken' | 'generic';
  sourceAsset: string;
  /** Amount in stroops as an integer string. */
  amount: string;
  targetCAddress: string;
  targetNetwork?: string;
  memo?: string;
}

/** Result from a CEX withdrawal routing request. */
export interface CexWithdrawalResult {
  /**
   * - `pending` / `completed` — exchange confirmed the action.
   * - `failed` — exchange definitively rejected the request.
   * - `unknown` — network timeout before the exchange responded. The withdrawal
   *   MAY have been executed. Callers MUST reconcile before retrying.
   */
  status: 'pending' | 'completed' | 'failed' | 'unknown';
  withdrawalId: string;
  exchangeTxId?: string;
  estimatedArrival?: string;
  fee?: string;
}

export interface RequestSigningConfig {
  /** Enable HMAC-SHA256 request signing. Unsigned requests still work when false. */
  enabled: boolean;
  /** Per-key signing secret returned once when the API key is created. */
  secret?: string;
  /**
   * Clock skew tolerance in milliseconds (default: 300 000, matching the API's
   * `TIMESTAMP_WINDOW_MS`). When set, the SDK learns the offset between the
   * local clock and the server's `Date` response header and applies it to the
   * `X-Timestamp` value so signed requests stay within the server's window.
   */
  clockSkewToleranceMs?: number;
}

/** Configuration for {@link BridgeClient}. */
export interface BridgeClientConfig {
  /** Base URL of the bridge API server (trailing slash is stripped automatically). */
  baseUrl: string;
  /** Optional API key sent as `X-API-Key` on every request. */
  apiKey?: string;
  /**
   * Locale used to localize SDK-thrown error messages (see `sdk/src/i18n`).
   * Defaults to `'en'` when omitted or unsupported.
   */
  locale?: SupportedLocale;
  signing?: RequestSigningConfig;
  retry?: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    retryBudgetMs?: number;
    jitterMs?: number;
    logger?: Pick<Console, 'debug'>;
  };
  cache?: {
    quoteTtlMs?: number;
    statusTtlMs?: number;
    healthTtlMs?: number;
    staleWhileRevalidate?: boolean;
    maxEntries?: number;
  };
  telemetry?: {
    endpoint?: string;
    enabled?: boolean;
    intervalMs?: number;
  };
}

/** A single transaction record returned by GET /api/v1/transactions. */
export interface Transaction {
  id: string;
  status: BridgeStatus;
  hash: string;
  sourceAsset: string;
  amount: string;
  fee?: string;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

/** Filter parameters for listing transactions. */
export interface TransactionFilters {
  status?: BridgeStatus;
  fromDate?: string;
  toDate?: string;
  minAmount?: string;
  maxAmount?: string;
}

export interface PaginatedRequestParams {
  cursor?: string;
  limit?: number;
  offset?: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * Response returned by `POST /api/v1/fund/prepare`.
 *
 * Contains the unsigned transaction envelope (`unsignedXdr`) that the caller
 * must sign with their wallet before submitting via `fundWithXdr`.
 */
export interface FundingPrepareResult {
  /** Base64-encoded unsigned transaction envelope to be signed by the wallet. */
  unsignedXdr: string;
  /** Soroban transaction footprint (read-only / read-write ledger keys). */
  footprint: string;
  /** Estimated fee in stroops. */
  fee: string;
  sourceAddress: string;
  targetAddress: string;
  tokenAddress: string;
  /** Amount in stroops as an integer string. */
  amount: string;
  memo?: string;
}

// Pagination helpers

export interface AutoPaginateOptions {
  pageSize?: number;
  throttleMs?: number;
  concurrency?: number;
  signal?: AbortSignal;
}

export type PageFetcher<T> = (params: PaginatedRequestParams, signal?: AbortSignal) => Promise<PaginatedResponse<T>>;

// Offline queue

export interface StorageAdapter {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface QueueEntry {
  id: string;
  timestamp: string;
  retryCount: number;
  method: HttpMethod;
  path: string;
  body?: Record<string, unknown>;
  params?: Record<string, string | undefined>;
  /**
   * Idempotency key for non-idempotent POST operations.
   * Generated once at enqueue time and reused on every replay so the server
   * can deduplicate duplicate submissions caused by network failures.
   */
  idempotencyKey?: string;
}

export type OfflineQueueEvent =
  | { type: 'replayed'; entry: QueueEntry; response: unknown; at: string }
  | { type: 'dead-lettered'; entry: QueueEntry; error: unknown; at: string };

export interface OfflineQueueOptions {
   /** Locale for error messages raised by the queue (mirrors OfflineBridgeClient). */
   locale?: SupportedLocale;
   maxSize?: number;
   storageAdapter?: StorageAdapter;
   healthCheckIntervalMs?: number;
   autoQueue?: boolean;
   healthCheckPath?: string;
   maxRetries?: number;
   shouldRetry?: (err: unknown) => boolean;
 }

// Event emitter

export interface EventEmitterOptions {
  pollIntervalMs?: number;
  historySize?: number;
  healthCheckIntervalMs?: number;
  /**
   * Maximum number of consecutive retryable errors before the watcher stops
   * polling and emits a terminal `error` event. Defaults to 10.
   * Non-retryable errors (404, 401, 422, …) always stop immediately regardless
   * of this setting.
   */
  maxConsecutiveErrors?: number;
}

export type BridgeEventType =
  | 'transaction:pending'
  | 'transaction:success'
  | 'transaction:failed'
  | 'transaction:status:changed'
  | 'error'
  | 'online'
  | 'offline'
  | 'reconnecting';

export interface BridgeEventDataMap {
  'transaction:pending': { txHash: string; status: TransactionStatus };
  'transaction:success': { txHash: string; status: TransactionStatus };
  'transaction:failed': { txHash: string; status: TransactionStatus; error?: string };
  'transaction:status:changed': { txHash: string; status: TransactionStatus; previousStatus: string };
  'error': { message: string; error: unknown };
  'online': { at: string };
  'offline': { at: string };
  'reconnecting': { attempt: number; at: string };
}

export interface BridgeEvent<K extends BridgeEventType = BridgeEventType> {
  type: K;
  data: K extends keyof BridgeEventDataMap ? BridgeEventDataMap[K] : never;
  timestamp: string;
}

export type EventHandler<K extends BridgeEventType = BridgeEventType> = (event: BridgeEvent<K>) => void;

/** Options for {@link BridgeEventEmitter}. */
export interface EventEmitterOptions {
  /** How often watched transactions are polled for a status change, in ms. Default 2000. */
  pollIntervalMs?: number;
  /** How many past events are kept for late subscribers. Default 100. */
  historySize?: number;
  /** How often the health checker runs while connected, in ms. Default 10000. */
  healthCheckIntervalMs?: number;
}
