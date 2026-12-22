import { initializeSecrets } from './secrets/manager';

initializeSecrets();

/** Thrown at startup when a required environment variable is missing. */
export class ConfigError extends Error {
  constructor(key: string) {
    super(`missing required config: ${key}`);
    this.name = 'ConfigError';
  }
}

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val) throw new ConfigError(key);
  return val;
}

function requireEnvInProduction(key: string): string {
  const val = process.env[key];
  if (!val && process.env.NODE_ENV === 'production') throw new ConfigError(key);
  return val || '';
}

function isValidContractId(id: string): boolean {
  return /^C[A-Z2-7]{55}$/.test(id);
}

/**
 * Parse the `TRUST_PROXY` env var into a value suitable for Express'
 * `app.set('trust proxy', ...)`.
 *
 * Accepted forms:
 * - `undefined` / empty -> `false` (do not trust any proxy)
 * - `true` / `false` -> boolean
 * - a non-negative integer -> hop count (e.g. `1`)
 * - a comma-separated list of subnets/IPs -> string[] (e.g. `10.0.0.0/8,192.168.1.1`)
 */
export function parseTrustProxy(
  value: string | undefined,
): boolean | number | string[] {
  if (value === undefined) return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  return trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Centralised runtime configuration derived from environment variables. */
export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  host: process.env.HOST || '0.0.0.0',
  /**
   * Express `trust proxy` setting. Controls how `req.ip` is derived when the
   * API sits behind a load balancer / reverse proxy. Without this, IP
   * allowlists, IP rate limits and IP bans all key off the proxy address.
   */
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  soroban: {
    rpcUrls: (process.env.SOROBAN_RPC_URLS || process.env.SOROBAN_RPC_URL || 'https://soroban-rpc.testnet.stellar.org')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean),
    networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
    bridgeContractId: (() => {
      const id = requireEnvInProduction('BRIDGE_CONTRACT_ID');
      if (!id && process.env.NODE_ENV !== 'test') return id;
      if (id && !isValidContractId(id)) throw new ConfigError(`BRIDGE_CONTRACT_ID must be a valid Stellar contract address (C + 55 base32 chars)`);
      return id;
    })(),
    feeBps: parseInt(process.env.BRIDGE_FEE_BPS || '30', 10),
    rpc: {
      healthCheckIntervalMs: parseInt(process.env.RPC_HEALTH_CHECK_INTERVAL_MS || '30000', 10),
      failureThreshold: parseInt(process.env.RPC_FAILURE_THRESHOLD || '3', 10),
      recoveryIntervalMs: parseInt(process.env.RPC_RECOVERY_INTERVAL_MS || '60000', 10),
      selectionStrategy: (process.env.RPC_SELECTION_STRATEGY || 'round-robin') as 'round-robin' | 'latency' | 'random',
    },
  },
  moonpay: {
    apiKey: process.env.MOONPAY_API_KEY || '',
    secretKey: process.env.MOONPAY_SECRET_KEY || '',
    /** Use the MoonPay sandbox host (buy-sandbox.moonpay.com) instead of production. */
    sandbox: process.env.MOONPAY_SANDBOX === 'true' || process.env.MOONPAY_ENVIRONMENT === 'sandbox',
  },
  transak: {
    apiKey: process.env.TRANSAK_API_KEY || '',
    environment: process.env.TRANSAK_ENVIRONMENT || 'STAGING',
    webhookSecret: requireEnvInProduction('TRANSAK_WEBHOOK_SECRET'),
  },
  /** Exchange API credentials for CEX withdrawal routing. Unauthenticated when empty. */
  cex: {
    binance: {
      baseUrl: process.env.BINANCE_API_BASE_URL || 'https://api.binance.com',
      apiKey: process.env.BINANCE_API_KEY || '',
      apiSecret: process.env.BINANCE_API_SECRET || '',
    },
    coinbase: {
      baseUrl: process.env.COINBASE_API_BASE_URL || 'https://api.exchange.coinbase.com',
      apiKey: process.env.COINBASE_API_KEY || '',
      apiSecret: process.env.COINBASE_API_SECRET || '',
      passphrase: process.env.COINBASE_API_PASSPHRASE || '',
    },
    kraken: {
      baseUrl: process.env.KRAKEN_API_BASE_URL || 'https://api.kraken.com',
      apiKey: process.env.KRAKEN_API_KEY || '',
      apiSecret: process.env.KRAKEN_API_SECRET || '',
    },
    okx: {
      baseUrl: process.env.OKX_API_BASE_URL || 'https://www.okx.com',
      apiKey: process.env.OKX_API_KEY || '',
      apiSecret: process.env.OKX_API_SECRET || '',
      passphrase: process.env.OKX_API_PASSPHRASE || '',
    },
    bybit: {
      baseUrl: process.env.BYBIT_API_BASE_URL || 'https://api.bybit.com',
      apiKey: process.env.BYBIT_API_KEY || '',
      apiSecret: process.env.BYBIT_API_SECRET || '',
    },
    generic: {
      baseUrl: process.env.GENERIC_CEX_BASE_URL || '',
      apiKey: process.env.GENERIC_CEX_API_KEY || '',
    },
  },
  /** Comma-separated list of accepted `X-API-Key` values. Auth is disabled when empty. */
  apiKeys: (process.env.API_KEYS || '').split(',').filter(Boolean),
  /** Comma-separated list of allowed CORS origins. Defaults to no origins (safe default).
   * #655: Forgetting to set CORS_ORIGINS in production no longer allows any origin.
   * Explicitly configure with comma-separated list to enable cross-origin requests. */
  corsOrigins: (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  /** Shared secret used to verify request signing HMAC signatures.
   * Each API key record may store its own signing secret; this is the
   * global fallback. */
  signingSecret: process.env.SIGNING_SECRET || '',
  /** When true, requests to signed routes must carry valid X-Signature /
   * X-Timestamp / X-Nonce headers. Defaults to false so unsigned clients
   * (legacy integrations, SDK clients with signing.enabled unset) are not
   * rejected until signing is explicitly turned on. */
  requestSigningRequired: process.env.REQUEST_SIGNING_REQUIRED === 'true',
  /** Bootstrap key for the very first admin:keys-scoped key. Seeded once at
   * boot (see seedAdminKey) so an operator can reach /api-keys, /webhooks
   * and /admin on a fresh deployment, then mint properly scoped keys. */
  adminApiKey: process.env.ADMIN_API_KEY || '',
  /** Shared secret sent by CloudFront as X-Origin-Verify. Enforced by
   * originVerifyMiddleware when ORIGIN_VERIFY_SECRET is set. */
  originVerifySecret: process.env.ORIGIN_VERIFY_SECRET || '',
  logLevel: process.env.LOG_LEVEL || 'info',
  logging: {
    serviceName: process.env.LOG_SERVICE_NAME || 'bridge-api',
    version: process.env.APP_VERSION || '0.1.0',
    environment: process.env.NODE_ENV || 'development',
    sensitiveFields: (process.env.LOG_SENSITIVE_FIELDS || 'apiKey,api_key,secret,secretKey,password,token,walletAddress,email,privateKey,mnemonic,authorization,x-api-key').split(','),
    bodyTruncateLength: parseInt(process.env.LOG_BODY_TRUNCATE_LENGTH || '200', 10),
  },
  // Error aggregation (#1189). Off unless ERROR_REPORTING_DSN is set.
  errorReporting: {
    dsn: process.env.ERROR_REPORTING_DSN || '',
    sampleRate: Math.min(1, Math.max(0, parseFloat(process.env.ERROR_REPORTING_SAMPLE_RATE || '1'))),
    environment: process.env.ERROR_REPORTING_ENVIRONMENT || process.env.NODE_ENV || 'development',
    // e.g. 1.4.0+3f2a9c1: the version and the commit it was built from.
    release: `${process.env.APP_VERSION || '0.1.0'}${process.env.GIT_SHA ? `+${process.env.GIT_SHA.slice(0, 12)}` : ''}`,
  },
  rateLimit: {
    redisEnabled: process.env.REDIS_RATE_LIMIT === 'true' || (process.env.REDIS_URL !== undefined && process.env.REDIS_URL !== ''),
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    burstFactor: parseInt(process.env.RATE_LIMIT_BURST_FACTOR || '2', 10),
  },
  observability: {
    otelEnabled: process.env.OTEL_ENABLED !== 'false',
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4318/v1/traces',
    traceSampleRatio: parseFloat(process.env.OTEL_TRACE_SAMPLE_RATIO || '0.1'),
    lokiPushUrl: process.env.LOKI_PUSH_URL || '',
    adminAlertUrl: process.env.ADMIN_ALERT_URL || '',
  },
  compression: {
    threshold: parseInt(process.env.COMPRESSION_THRESHOLD_BYTES || '1024', 10),
    level: parseInt(process.env.COMPRESSION_LEVEL || '6', 10),
  },
  rbac: {
    enabled: process.env.RBAC_ENABLED !== 'false',
  },
  // src/middleware/idempotency.ts reads config.idempotency.required, but the
  // section was never added here. The variable and its `false` default are
  // already documented in .env.example, .env.local.example and
  // docs/developer-setup.md, so this restores the documented behaviour.
  idempotency: {
    required: process.env.IDEMPOTENCY_KEY_REQUIRED === 'true',
  },
  shutdown: {
    timeoutMs: parseInt(process.env.GRACEFUL_SHUTDOWN_TIMEOUT_MS || '30000', 10),
  },
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    enabled: process.env.REDIS_URL !== undefined && process.env.REDIS_URL !== '',
    /** Status responses - invalidated by webhook on state change. */
    statusTtlSeconds: parseInt(process.env.REDIS_STATUS_TTL_SECONDS || '10', 10),
    /** Quote responses - invalidated on new ledger / block. */
    quoteTtlSeconds: parseInt(process.env.REDIS_QUOTE_TTL_SECONDS || '30', 10),
    /** CEX route responses - exchange rates change slowly. */
    cexTtlSeconds: parseInt(process.env.REDIS_CEX_TTL_SECONDS || '60', 10),
    /** Transaction-list responses - short TTL, invalidated on new transaction. */
    transactionsTtlSeconds: parseInt(process.env.REDIS_TRANSACTIONS_TTL_SECONDS || '5', 10),
  },
  database: {
    url: process.env.DATABASE_URL || '',
    poolMin: parseInt(process.env.DB_POOL_MIN || '2', 10),
    poolMax: parseInt(process.env.DB_POOL_MAX || '20', 10),
    idleTimeoutMs: parseInt(process.env.DB_IDLE_TIMEOUT_MS || '10000', 10),
    connectionTimeoutMs: parseInt(process.env.DB_CONNECTION_TIMEOUT_MS || '5000', 10),
    statementTimeoutMs: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS || '30000', 10),
    ssl: process.env.DB_SSL === 'true',
    // Optional read replica (#1197). Unset: every query uses DATABASE_URL.
    replicaUrl: process.env.DATABASE_REPLICA_URL || '',
    replicaPoolMax: parseInt(process.env.DB_REPLICA_POOL_MAX || process.env.DB_POOL_MAX || '20', 10),
    /** Reads fall back to the primary while the replica is further behind than this. */
    replicaMaxLagMs: parseInt(process.env.DB_REPLICA_MAX_LAG_MS || '5000', 10),
    /** After a write, the writer's reads stay on the primary this long. */
    replicaReadYourWritesMs: parseInt(process.env.DB_REPLICA_READ_YOUR_WRITES_MS || '10000', 10),
    replicaLagCheckIntervalMs: parseInt(process.env.DB_REPLICA_LAG_CHECK_INTERVAL_MS || '2000', 10),
  },
  /** Keep-alive connection pooling for outbound HTTP (Soroban RPC). */
  httpAgent: {
    maxSockets: parseInt(process.env.HTTP_AGENT_MAX_SOCKETS || '50', 10),
    maxFreeSockets: parseInt(process.env.HTTP_AGENT_MAX_FREE_SOCKETS || '10', 10),
    keepAliveMsecs: parseInt(process.env.HTTP_AGENT_KEEP_ALIVE_MS || '15000', 10),
    timeoutMs: parseInt(process.env.SOROBAN_RPC_TIMEOUT_MS || '10000', 10),
  },
  websocket: {
    authRequired: process.env.WS_AUTH_REQUIRED !== 'false',
    maxSubscriptionsPerConnection: parseInt(process.env.WS_MAX_SUBSCRIPTIONS || '10', 10),
    /** Concurrent WebSocket connections allowed per API key. */
    maxConnectionsPerKey: parseInt(process.env.WS_MAX_CONNECTIONS_PER_KEY || '10', 10),
    /** Concurrent WebSocket connections allowed per client IP (as derived with trustProxy). */
    maxConnectionsPerIp: parseInt(process.env.WS_MAX_CONNECTIONS_PER_IP || '50', 10),
  },
  jobs: {
    enabled: process.env.JOBS_ENABLED !== 'false' && (process.env.REDIS_URL !== undefined && process.env.REDIS_URL !== ''),
    txPollIntervalMs: parseInt(process.env.JOB_TX_POLL_INTERVAL_MS || '60000', 10),
    // #1234: how often the ambiguous-withdrawal reconciliation job runs.
    cexReconciliationIntervalMs: parseInt(process.env.JOB_CEX_RECONCILIATION_INTERVAL_MS || '60000', 10),
    // #1234: inconclusive reconciliation passes before an alert is raised.
    cexReconciliationAlertAttempts: parseInt(process.env.CEX_RECONCILIATION_ALERT_ATTEMPTS || '5', 10),
    metricsIntervalMs: parseInt(process.env.JOB_METRICS_INTERVAL_MS || '3600000', 10),
    cleanupIntervalMs: parseInt(process.env.JOB_CLEANUP_INTERVAL_MS || '86400000', 10),
    warmupAssets: (process.env.JOB_WARMUP_ASSETS || '').split(',').map(s => s.trim()).filter(Boolean),
    concurrency: {
      txStatus: parseInt(process.env.JOB_CONCURRENCY_TX_STATUS || '5', 10),
      webhookRetry: parseInt(process.env.JOB_CONCURRENCY_WEBHOOK_RETRY || '3', 10),
      cacheWarmup: parseInt(process.env.JOB_CONCURRENCY_CACHE_WARMUP || '2', 10),
      metrics: parseInt(process.env.JOB_CONCURRENCY_METRICS || '1', 10),
      // #1050: concurrency for the two async-pipeline queues so startWorkers()
      // no longer hard-codes 5 / 10.
      asyncCritical: parseInt(process.env.JOB_CONCURRENCY_ASYNC_CRITICAL || '5', 10),
      asyncPipeline: parseInt(process.env.JOB_CONCURRENCY_ASYNC_PIPELINE || '10', 10),
      cexReconciliation: parseInt(process.env.JOB_CONCURRENCY_CEX_RECONCILIATION || '1', 10),
    },
  },
  // Monthly partitions (#1196): see docs/database.md. Retention is off unless set.
  partitions: {
    monthsAhead: parseInt(process.env.PARTITION_MONTHS_AHEAD || '3', 10),
    retentionMonthsTransactions: process.env.PARTITION_RETENTION_MONTHS_TRANSACTIONS
      ? parseInt(process.env.PARTITION_RETENTION_MONTHS_TRANSACTIONS, 10)
      : undefined,
    retentionMonthsAudit: process.env.PARTITION_RETENTION_MONTHS_AUDIT
      ? parseInt(process.env.PARTITION_RETENTION_MONTHS_AUDIT, 10)
      : undefined,
  },
  asyncPipeline: {
    // #1052: the pipeline can only work when a Redis URL is configured.
    // Previously it was 'on' by default and enqueued to localhost:6379
    // against machines that have no Redis, parking jobs in ioredis's
    // offline queue indefinitely. Match the same guard used by
    // config.redis.enabled / config.jobs.enabled.
    enabled: process.env.ASYNC_PIPELINE_ENABLED !== 'false' && process.env.REDIS_URL !== undefined && process.env.REDIS_URL !== '',
    backpressureThreshold: parseInt(process.env.ASYNC_BACKPRESSURE_THRESHOLD || '1000', 10),
    /**
     * How long (ms) the in-process analytics buffer accumulates events before
     * flushing them downstream. Restored from the truncated tail of this file.
     */
    bufferFlushMs: parseInt(process.env.ASYNC_BUFFER_FLUSH_MS || '5000', 10),
  },
};
