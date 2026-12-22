import {
  QuoteParams,
  Quote,
  FundParams,
  FundWithXdrParams,
  FundingResult,
  TransactionStatus,
  MoonpayWidgetParams,
  MoonpayWidgetResult,
  TransakWidgetParams,
  TransakWidgetResult,
  CexWithdrawalParams,
  CexWithdrawalResult,
  PaginatedRequestParams,
  PaginatedResponse,
  RequestParams,
  RequestOptions,
  FundingPrepareResult,
  HttpMethod,
  Token,
  TokenMetadata,
  TokenMetadataParams,
  AssetInfo,
  Transaction,
  TransactionFilters,
  AutoPaginateOptions,
} from "./types.js";
import { tokenToSourceAsset, tokenFromLegacy, getDefaultDecimals, isSacTokenAddress, isSacToken, validateSacTokenAddress } from "./token.js";
import { generateIdempotencyKey } from "./utils.js";
import { SimpleCache } from "./cache.js";
import { TelemetryClient } from "./telemetry.js";
import {
  parseHttpError,
  NetworkError,
  TimeoutError,
  BridgeError,
  ServerError,
  ValidationError,
  RateLimitError,
} from "./errors.js";
import { PaginationHelper } from "./pagination.js";
import { SDK_VERSION } from "./version.js";
import {
  evaluateCompatibility,
  type ApiVersionInfo,
  type CompatibilityExpectations,
  type CompatibilityResult,
} from "./compatibility.js";

const REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 300_000;

export class ClockSkewTracker {
  private offsetMs = 0;
  constructor(private readonly toleranceMs = DEFAULT_CLOCK_SKEW_TOLERANCE_MS) {}
  observeDateHeader(value: string | null | undefined): void {
    if (!value) return;
    const serverTime = Date.parse(value);
    if (!Number.isFinite(serverTime)) return;
    const offset = serverTime - Date.now();
    if (Math.abs(offset) > this.toleranceMs) this.offsetMs = offset;
  }
  getOffsetMs(): number { return this.offsetMs; }
}

export type { BridgeClientConfig } from "./types.js";
import type { BridgeClientConfig } from "./types.js";

// ─── HMAC-SHA256 signing helpers ───────────────────────────────────────────────

async function hmacSha256Hex(key: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function buildSigningHeaders(
  method: HttpMethod,
  path: string,
  bodyStr: string,
  secret: string,
  tracker?: ClockSkewTracker,
): Promise<Record<string, string>> {
  const timestamp = String(Date.now() + (tracker?.getOffsetMs() ?? 0));
  const nonce = generateNonce();
  const payload = `${method}.${path}..${bodyStr}.${timestamp}.${nonce}`;
  const signature = await hmacSha256Hex(secret, payload);
  return { 'X-Timestamp': timestamp, 'X-Nonce': nonce, 'X-Signature': `sha256=${signature}` };
}

// ─── BridgeClient ─────────────────────────────────────────────────────────────

export class BridgeClient {
  private readonly config: BridgeClientConfig;
  private readonly cache: SimpleCache;
  private readonly telemetry: TelemetryClient;
  private readonly metrics = { totalRequests: 0 };
  private readonly refreshing = new Set<string>();
  private readonly defaultTimeout: number;
  private readonly fundSubmissionTimeout: number;
  private baseUrl: string;
  private apiKey?: string;
  private retryConfig: Required<NonNullable<BridgeClientConfig["retry"]>>;
  private readonly clockSkewTracker = new ClockSkewTracker();

  constructor(config: BridgeClientConfig) {
    this.config = config;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.defaultTimeout = REQUEST_TIMEOUT_MS;
    this.fundSubmissionTimeout = REQUEST_TIMEOUT_MS * 2;
    this.cache = new SimpleCache({ maxEntries: config.cache?.maxEntries });
    this.telemetry = new TelemetryClient(config.telemetry ?? {});
    this.retryConfig = {
      maxRetries: config.retry?.maxRetries ?? 3,
      baseDelayMs: config.retry?.baseDelayMs ?? 100,
      maxDelayMs: config.retry?.maxDelayMs ?? 5000,
      retryBudgetMs: config.retry?.retryBudgetMs ?? 10_000,
      jitterMs: config.retry?.jitterMs ?? 50,
      logger: config.retry?.logger ?? console,
    };
  }

  /**
   * Stop the client's background work and release its resources.
   *
   * Today that is the telemetry flush timer (flushed one final time so queued
   * events are not lost). Subclasses that start timers, such as
   * `OfflineBridgeClient`, extend this to stop their own.
   *
   * In Node this also means the process can exit; every SDK timer is
   * `unref()`'d, but a browser client needs `destroy()` to stop its interval.
   * Idempotent.
   */
  destroy(): void {
    this.telemetry.destroy();
  }

  protected shouldRetry(err: unknown): boolean {
    if (err instanceof DOMException && err.name === "AbortError") return false;
    if (err instanceof Error && err.name === "AbortError") return false;
    if (err instanceof BridgeError) return err.retryable;
    return err instanceof NetworkError;
  }

  private computeDelay(attempt: number): number {
    const exponential = this.retryConfig.baseDelayMs * 3 ** attempt;
    const capped = Math.min(exponential, this.retryConfig.maxDelayMs);
    const jitter = Math.floor(
      Math.random() * this.retryConfig.jitterMs * 2 - this.retryConfig.jitterMs,
    );
    return Math.max(0, capped + jitter);
  }

  private async buildSigningHeaders(
    method: HttpMethod,
    path: string,
    params: RequestParams | undefined,
    bodyStr: string,
  ): Promise<Record<string, string>> {
    if (!this.config.signing?.enabled || !this.apiKey) return {};

    const timestamp = String(Date.now() + this.clockSkewTracker.getOffsetMs());
    const nonce = generateNonce();
    const query = params
      ? Object.keys(params).sort().filter((key) => params[key] !== undefined && params[key] !== null)
          .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`).join('&')
      : '';
    const payload = `${method}.${path}.${query}.${bodyStr}.${timestamp}.${nonce}`;
    const signature = await hmacSha256Hex(this.config.signing.secret ?? this.apiKey, payload);

    return {
      "X-Timestamp": timestamp,
      "X-Nonce": nonce,
      "X-Signature": `sha256=${signature}`,
    };
  }

  /**
   * Set of paths that are non-idempotent — a retry of these endpoints without
   * an idempotency key can cause duplicate side-effects (e.g. double withdrawal).
   * When one of these paths is retried we attach a stable `Idempotency-Key`
   * header generated once before the first attempt.
   */
  private static readonly NON_IDEMPOTENT_POST_PATHS: ReadonlySet<string> = new Set([
    '/api/v1/offramp/moonpay',
    '/api/v1/offramp/transak',
    '/api/v1/cex/route',
    '/api/v1/fund',
    '/api/v1/fund/prepare',
  ]);

  protected async request<T>(
    method: HttpMethod,
    path: string,
    body?: Record<string, unknown>,
    params?: RequestParams,
    options?: RequestOptions,
    idempotencyKey?: string,
  ): Promise<T> {
    const timeoutMs = options?.timeout ?? this.defaultTimeout;
    this.metrics.totalRequests++;

    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, val] of Object.entries(params)) {
        if (val !== undefined) {
          url.searchParams.set(key, String(val));
        }
      }
    }

    const bodyStr = body ? JSON.stringify(body) : "";
    const signingHeaders = await this.buildSigningHeaders(method, path, params, bodyStr);

    // For non-idempotent POST endpoints generate a stable key once per logical
    // request so that every retry carries the same key and the server can
    // deduplicate duplicate submissions.
    const isNonIdempotentPost =
      method === "POST" &&
      BridgeClient.NON_IDEMPOTENT_POST_PATHS.has(path);

    const resolvedIdempotencyKey = isNonIdempotentPost
      ? idempotencyKey ?? generateIdempotencyKey()
      : idempotencyKey;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...signingHeaders,
    };
    if (this.apiKey) headers["X-API-Key"] = this.apiKey;
    if (resolvedIdempotencyKey) {
      // Issue #671: Use x-idempotency-key (lowercase) to match API middleware expectations
      headers["x-idempotency-key"] = resolvedIdempotencyKey;
    }

    let attempt = 0;
    const startedAt = Date.now();

    while (true) {
      const controller = new AbortController();
      const externalSignal = options?.signal;
      const abortFromCaller = () => controller.abort(externalSignal?.reason);
      if (externalSignal) {
        if (externalSignal.aborted) abortFromCaller();
        else externalSignal.addEventListener('abort', abortFromCaller, { once: true });
      }
      const abortTimeout = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url.toString(), {
          method,
          headers,
          body: bodyStr || undefined,
          signal: controller.signal,
        });

        const responseDate = res.headers?.get?.('date');
        if (responseDate && this.config.signing?.clockSkewToleranceMs) {
          const serverTime = Date.parse(responseDate);
          const offset = serverTime - Date.now();
          if (Number.isFinite(serverTime) && Math.abs(offset) <= this.config.signing.clockSkewToleranceMs) {
            this.clockSkewTracker.observeDateHeader(responseDate);
          }
        }

        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const bridgeErr = parseHttpError(
            res.status,
            errBody as Parameters<typeof parseHttpError>[1],
            undefined,
            this.config.locale,
            res.headers?.get?.("retry-after"),
          );
          const idempotencyHonored = res.headers?.get?.('x-idempotency-honoured') === 'true';
          const safeToRetry = path !== '/api/v1/cex/route' || idempotencyHonored;
          if (
            bridgeErr.retryable && safeToRetry &&
            attempt < this.retryConfig.maxRetries &&
            Date.now() - startedAt < this.retryConfig.retryBudgetMs
          ) {
            attempt += 1;
            this.retryConfig.logger.debug?.(
              `retrying ${method} ${path} attempt ${attempt} after ${res.status}`,
            );
            const retryDelay = bridgeErr instanceof RateLimitError && bridgeErr.retryAfterMs !== undefined
              ? bridgeErr.retryAfterMs
              : this.computeDelay(attempt - 1);
            await this.delay(retryDelay);
            continue;
          }
          throw bridgeErr;
        }

        try {
          return (await res.json()) as T;
        } catch (parseErr) {
          throw new ServerError(
            `${method} ${path} returned a non-JSON response (status ${res.status})`,
            { statusCode: res.status, retryable: false, cause: parseErr },
          );
        }
      } catch (error) {
        if (error instanceof BridgeError) {
          throw error;
        }
        // Re-wrap abort as TimeoutError
        if (
          (error instanceof DOMException || error instanceof Error) &&
          error.name === "AbortError"
        ) {
          const timeoutError = new TimeoutError(`${method} ${path}`, timeoutMs, {
            locale: this.config.locale,
            retryable: method !== 'POST' || Boolean(resolvedIdempotencyKey),
          });
          if (this.shouldRetry(timeoutError) && attempt < this.retryConfig.maxRetries && Date.now() - startedAt < this.retryConfig.retryBudgetMs) {
            attempt += 1;
            await this.delay(this.computeDelay(attempt - 1));
            continue;
          }
          throw timeoutError;
        }
        // Re-wrap network failures
        if (
          error instanceof TypeError &&
          !(error instanceof Error && "statusCode" in error)
        ) {
          const netErr = new NetworkError(undefined, { cause: error, locale: this.config.locale });
          if (
            this.shouldRetry(netErr) &&
            attempt < this.retryConfig.maxRetries &&
            Date.now() - startedAt < this.retryConfig.retryBudgetMs
          ) {
            attempt += 1;
            this.retryConfig.logger.debug?.(
              `retrying ${method} ${path} attempt ${attempt} after network error`,
            );
            await this.delay(this.computeDelay(attempt - 1));
            continue;
          }
          throw netErr;
        }
        if (
          this.shouldRetry(error) &&
          attempt < this.retryConfig.maxRetries &&
          Date.now() - startedAt < this.retryConfig.retryBudgetMs
        ) {
          attempt += 1;
          this.retryConfig.logger.debug?.(
            `retrying ${method} ${path} attempt ${attempt} after error`,
          );
          await this.delay(this.computeDelay(attempt - 1));
          continue;
        }
        throw error;
      } finally {
        clearTimeout(abortTimeout);
        externalSignal?.removeEventListener('abort', abortFromCaller);
      }
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Kicks off a background refresh for a stale cache entry without blocking
   * the caller, which already has a stale value to return immediately.
   * Deduplicates concurrent refreshes for the same key.
   */
  private triggerBackgroundRefresh<T>(
    cacheKey: string,
    ttlKind: "quote" | "status" | "health",
    refresh: () => Promise<T>,
  ): void {
    if (this.refreshing.has(cacheKey)) return;
    this.refreshing.add(cacheKey);

    refresh()
      .then((result) => {
        this.cache.set(cacheKey, result, this.getTtl(ttlKind), this.shouldUseStaleWhileRevalidate());
      })
      .catch(() => {
        // Swallow background refresh failures; the stale value was already
        // returned to the caller, and the next request will retry.
      })
      .finally(() => {
        this.refreshing.delete(cacheKey);
      });
  }

  async requestPaginated<T>(
    path: string,
    params?: PaginatedRequestParams,
    extraParams?: RequestParams,
  ): Promise<PaginatedResponse<T>> {
    const queryParams: RequestParams = { ...extraParams };
    if (params?.cursor !== undefined) queryParams['cursor'] = params.cursor;
    if (params?.limit !== undefined) queryParams['limit'] = String(params.limit);
    if (params?.offset !== undefined) queryParams['offset'] = String(params.offset);
    return this.request<PaginatedResponse<T>>('GET', path, undefined, queryParams);
  }

   async getQuote(params: QuoteParams, options?: RequestOptions): Promise<Quote> {
        // Resolve token for cache key and API serialization
    const token = params.token;
    const sourceAssetForApi = token ? tokenToSourceAsset(token) : params.sourceAsset;
    const cacheKey = `quote:${sourceAssetForApi}:${params.amount}:${params.targetAddress}`;

    const cached = this.cache.get<Quote>(cacheKey);
    if (cached) {
      if (cached.stale) {
        this.triggerBackgroundRefresh(cacheKey, "quote", () =>
          this.request<Quote>(
            "GET",
            "/api/v1/quote",
            undefined,
            {
              sourceAsset: sourceAssetForApi,
              amount: params.amount,
              targetAddress: params.targetAddress,
            }, options,
          ),
        );
      }
      return cached.value;
    }

    const startedAt = Date.now();
    try {
      const rawResult = await this.request<Quote & { fee?: string; rebateBps?: number }>(
        "GET",
        "/api/v1/quote",
        undefined,
        {
          sourceAsset: sourceAssetForApi,
          amount: params.amount,
          targetAddress: params.targetAddress,
        }, options,
      );
      const fee = rawResult.fee ?? rawResult.estimatedFee ?? '0';
      const result: Quote = {
        ...rawResult,
        fee,
        estimatedFee: rawResult.estimatedFee ?? fee,
        expectedReceive: rawResult.expectedReceive ?? (BigInt(params.amount) - BigInt(fee)).toString(),
        rate: rawResult.rate ?? '1.0',
      };
      this.cache.set(
        cacheKey,
        result,
        this.getTtl("quote"),
        this.shouldUseStaleWhileRevalidate(),
      );
      this.telemetry.record({
        method: "getQuote",
        responseTimeMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.telemetry.record({
        method: "getQuote",
        responseTimeMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    }
  }

    /**
   * Fetches metadata for a SAC token from the bridge API.
   * Falls back to default metadata for native XLM.
   */
  async getTokenMetadata(params: TokenMetadataParams): Promise<TokenMetadata> {
    if (params.contractId === 'native') {
      return {
        decimals: 7,
        name: 'Stellar Lumens',
        symbol: 'XLM',
      };
    }

    validateSacTokenAddress(params.contractId);

    const startedAt = Date.now();
    try {
      const result = await this.request<TokenMetadata>(
        "GET",
        `/api/v1/token/${encodeURIComponent(params.contractId)}/metadata`,
      );
      this.telemetry.record({
        method: "getTokenMetadata",
        responseTimeMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.telemetry.record({
        method: "getTokenMetadata",
        responseTimeMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    }
  }

  async listAssets(options?: RequestOptions): Promise<AssetInfo[]> {
    const result = await this.request<{ data: AssetInfo[] }>('GET', '/api/v1/assets', undefined, undefined, options);
    return result.data;
  }

  async submitSignedXdr(
    params: FundWithXdrParams,
    options?: RequestOptions,
  ): Promise<FundingResult> {
    return this.request<FundingResult>(
      "POST",
      "/api/v1/fund",
      { signedXdr: params.signedXdr },
      undefined,
      { timeout: this.fundSubmissionTimeout, ...options },
      options?.idempotencyKey,
    );
  }

   async prepareFundingTransaction(params: FundParams, options?: RequestOptions): Promise<FundingPrepareResult> {
    // Resolve token with backward compatibility: prefer explicit token, fall back to legacy tokenAddress
    const token = params.token ?? tokenFromLegacy(params.tokenAddress);
    const tokenAddressForApi = isSacToken(token) ? token.contractId : 'native';

    return this.request<FundingPrepareResult>("POST", "/api/v1/fund/prepare", {
      sourceAddress: params.sourceAddress,
      targetAddress: params.targetAddress,
      tokenAddress: tokenAddressForApi,
      amount: params.amount,
      memo: params.memo || "",
    }, undefined, options, options?.idempotencyKey);
  }

  async getStatus(txHash: string, options?: RequestOptions): Promise<TransactionStatus> {
    if (!txHash || typeof txHash !== 'string' || txHash.trim().length === 0) {
      throw new ValidationError('txHash must be a non-empty string');
    }

    const cacheKey = `status:${txHash}`;
    const cached = this.cache.get<TransactionStatus>(cacheKey);
    if (cached) {
      if (cached.stale) {
        this.triggerBackgroundRefresh(cacheKey, "status", () =>
          this.request<TransactionStatus>(
            "GET",
            `/api/v1/status/${encodeURIComponent(txHash)}`, undefined, undefined, options,
          ),
        );
        if (cached.value.status === 'pending') {
          const fresh = await this.request<TransactionStatus>(
            'GET', `/api/v1/status/${encodeURIComponent(txHash)}`, undefined, undefined, options,
          );
          this.cache.set(cacheKey, fresh, this.getTtl('status'), this.shouldUseStaleWhileRevalidate());
          return fresh;
        }
      }
      return cached.value;
    }

    const startedAt = Date.now();
    try {
      const result = await this.request<TransactionStatus>(
        "GET",
        `/api/v1/status/${encodeURIComponent(txHash)}`, undefined, undefined, options,
      );
      this.cache.set(
        cacheKey,
        result,
        this.getTtl("status"),
        this.shouldUseStaleWhileRevalidate(),
      );
      this.telemetry.record({
        method: "getStatus",
        responseTimeMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.telemetry.record({
        method: "getStatus",
        responseTimeMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    }
  }

  async createMoonpayUrl(
    params: MoonpayWidgetParams,
    options?: RequestOptions,
  ): Promise<MoonpayWidgetResult> {
    return this.request<MoonpayWidgetResult>(
      "POST",
      "/api/v1/offramp/moonpay",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async createTransakUrl(
    params: TransakWidgetParams,
    options?: RequestOptions,
  ): Promise<TransakWidgetResult> {
    return this.request<TransakWidgetResult>(
      "POST",
      "/api/v1/offramp/transak",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  /**
   * Which build the API is and which contract and WASM it is pointed at
   * (GET /api/v1/version, #1190). Public: needs no API key.
   */
  async getVersion(options?: RequestOptions): Promise<ApiVersionInfo> {
    return this.request<ApiVersionInfo>("GET", "/api/v1/version", undefined, undefined, options);
  }

  /**
   * Check that the API this client talks to is one it can work with: the same
   * API release line as this SDK, and, when given, the expected network,
   * contract id, WASM hash and minimum API version. Never throws for a
   * mismatch: read `compatible` and `problems`.
   */
  async checkCompatibility(
    expectations: CompatibilityExpectations = {},
    options?: RequestOptions,
  ): Promise<CompatibilityResult> {
    return evaluateCompatibility(await this.getVersion(options), expectations, SDK_VERSION);
  }

  async health(): Promise<{ status: string }> {
    const cacheKey = "health";
    const cached = this.cache.get<{ status: string }>(cacheKey);
    if (cached) {
      if (cached.stale) {
        this.triggerBackgroundRefresh(cacheKey, "health", () =>
          this.request<{ status: string }>("GET", "/health"),
        );
      }
      return cached.value;
    }

    const startedAt = Date.now();
    try {
      const result = await this.request<{ status: string }>("GET", "/health");
      this.cache.set(
        cacheKey,
        result,
        this.getTtl("health"),
        this.shouldUseStaleWhileRevalidate(),
      );
      this.telemetry.record({
        method: "health",
        responseTimeMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      this.telemetry.record({
        method: "health",
        responseTimeMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
      throw error;
    }
  }

  async routeCexWithdrawal(
    params: CexWithdrawalParams,
  ): Promise<CexWithdrawalResult> {
    return this.request<CexWithdrawalResult>(
      "POST",
      "/api/v1/cex/route",
      params as unknown as Record<string, unknown>,
    );
  }

  /**
   * Lists transactions with optional filters and cursor pagination.
   * Calls GET /api/v1/transactions.
   */
  async listTransactions(
    filters?: TransactionFilters & PaginatedRequestParams,
  ): Promise<PaginatedResponse<Transaction>> {
    const { cursor, limit, offset, ...rest } = filters ?? {};
    const extraParams: RequestParams = {};
    if (rest.status !== undefined) extraParams['status'] = rest.status;
    if (rest.fromDate !== undefined) extraParams['fromDate'] = rest.fromDate;
    if (rest.toDate !== undefined) extraParams['toDate'] = rest.toDate;
    if (rest.minAmount !== undefined) extraParams['minAmount'] = rest.minAmount;
    if (rest.maxAmount !== undefined) extraParams['maxAmount'] = rest.maxAmount;
    return this.requestPaginated<Transaction>(
      '/api/v1/transactions',
      { cursor, limit, offset },
      extraParams,
    );
  }

  /**
   * Returns a PaginationHelper that iterates over all transaction pages
   * matching the given filters. Use `.pages()` or `.all()` on the result.
   */
  iterateTransactions(
    filters?: TransactionFilters,
    options?: AutoPaginateOptions,
  ): PaginationHelper<Transaction> {
    return new PaginationHelper<Transaction>(
      (paginationParams) => this.listTransactions({ ...filters, ...paginationParams }),
      options,
    );
  }

  invalidateQuoteCache(params: QuoteParams): void {
       const token = params.token;
    const sourceAssetForApi = token ? tokenToSourceAsset(token) : params.sourceAsset;
    const cacheKey = `quote:${sourceAssetForApi}:${params.amount}:${params.targetAddress}`;
    this.cache.invalidate(cacheKey);
  }

  private getTtl(kind: "quote" | "status" | "health"): number {
    const defaults = { quote: 15_000, status: 5_000, health: 30_000 } as const;
    return this.getCacheOption(kind, defaults[kind]);
  }

  private getCacheOption(
    kind: "quote" | "status" | "health",
    fallback: number,
  ): number {
    if (!this.config.cache) return fallback;

    switch (kind) {
      case "quote":
        return this.config.cache.quoteTtlMs ?? fallback;
      case "status":
        return this.config.cache.statusTtlMs ?? fallback;
      case "health":
        return this.config.cache.healthTtlMs ?? fallback;
      default:
        return fallback;
    }
  }

  private shouldUseStaleWhileRevalidate(): boolean {
    return this.config.cache?.staleWhileRevalidate ?? true;
  }

  /**
   * Run comprehensive diagnostics to identify common integration issues
   */
  async runDiagnostics(options?: {
    checkApiKey?: boolean;
    checkConnectivity?: boolean;
    checkContractStatus?: boolean;
    targetAddress?: string;
  }): Promise<{
    status: "healthy" | "degraded" | "unhealthy";
    checks: {
      apiKey?: { status: "pass" | "fail"; message: string };
      connectivity?: {
        status: "pass" | "fail";
        latency?: number;
        message?: string;
      };
      contractStatus?: {
        status: "pass" | "fail";
        version?: string;
        message?: string;
      };
      addressValidation?: {
        status: "pass" | "fail";
        addressType?: string;
        message?: string;
      };
    };
    timestamp: string;
  }> {
    const checks: {
      apiKey?: { status: "pass" | "fail"; message: string };
      connectivity?: {
        status: "pass" | "fail";
        latency?: number;
        message?: string;
      };
      contractStatus?: {
        status: "pass" | "fail";
        version?: string;
        message?: string;
      };
      addressValidation?: {
        status: "pass" | "fail";
        addressType?: string;
        message?: string;
      };
    } = {};

    let allPassed = true;

    // Check API Key
    if (options?.checkApiKey !== false) {
      try {
        await this.health();
        checks.apiKey = { status: "pass", message: "API key is valid" };
      } catch (error) {
        allPassed = false;
        checks.apiKey = {
          status: "fail",
          message:
            error instanceof Error
              ? error.message
              : "API key validation failed",
        };
      }
    }

    // Check Connectivity
    if (options?.checkConnectivity !== false) {
      const start = Date.now();
      this.cache.invalidate('health');
      try {
        await this.health();
        const latency = Date.now() - start;
        checks.connectivity = { status: "pass", latency, message: undefined };
      } catch (error) {
        allPassed = false;
        checks.connectivity = {
          status: "fail",
          latency: undefined,
          message:
            error instanceof Error
              ? error.message
              : "Connectivity check failed",
        };
      }
    }

    // Check Contract Status (using a quote request as proxy)
    if (options?.checkContractStatus !== false) {
      try {
              // Make a minimal quote request to verify contract is accessible
        await this.getQuote({
          sourceAsset: "XLM",
          amount: "10000000",
          targetAddress:
            options?.targetAddress ||
            "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
          token: { type: 'native' },
        });
        checks.contractStatus = {
          status: "pass",
          version: undefined,
          message: undefined,
        };
      } catch (error) {
        allPassed = false;
        checks.contractStatus = {
          status: "fail",
          version: undefined,
          message:
            error instanceof Error
              ? error.message
              : "Contract status check failed",
        };
      }
    }

    // Check Address Validation
    if (options?.targetAddress) {
      const address = options.targetAddress;
      const isValid = /^[GC][A-Z2-7]{55}$/.test(address);
      if (isValid) {
        const isCAddress = address.startsWith("C");
        const isGAddress = address.startsWith("G");
        checks.addressValidation = {
          status: "pass",
          addressType: isCAddress
            ? "C-address"
            : isGAddress
              ? "G-address"
              : "unknown",
          message: undefined,
        };
      } else {
        allPassed = false;
        checks.addressValidation = {
          status: "fail",
          addressType: undefined,
          message: "Invalid Stellar address format",
        };
      }
    }

    return {
      status: allPassed ? "healthy" : "unhealthy",
      checks,
      timestamp: new Date().toISOString(),
    };
  }
}
