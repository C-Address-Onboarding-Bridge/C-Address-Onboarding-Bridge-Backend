import { initTracing, shutdownTracing } from './tracing';
initTracing();

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config';
import { logger } from './logger';
import { createServerTimingMiddleware } from './observability/serverTiming';
import { recordHttpRequest } from './observability/otelMetrics';
import { createWebhookOutboxRelay } from './outbox/webhookRelay';
import { createExportsRouter, createTenantExportWorker } from './routes/exports';

// Last-resort safety net: Express 4 does not forward a rejected promise from
// an async handler to error middleware, so an unguarded async route can
// terminate the whole process on Node >= 15. Routes should use asyncHandler,
// but this keeps a stray rejection from killing the server.
import { createErrorReporter, setErrorReporter } from './monitoring/errorReporter';

// Error aggregation (#1189): a no-op unless ERROR_REPORTING_DSN is set.
const errorReporter = createErrorReporter(
  { ...config.errorReporting, sensitiveFields: config.logging.sensitiveFields },
  (err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'error report not sent'),
);
setErrorReporter(errorReporter);

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandledRejection');
  errorReporter.captureException(reason, { tags: { kind: 'unhandledRejection' } });
});

if (errorReporter.enabled) {
  // Report a crash before the process dies, then exit as Node would have.
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaughtException');
    errorReporter.captureException(err, { level: 'fatal', tags: { kind: 'uncaughtException' } });
    void errorReporter.flush(2000).finally(() => process.exit(1));
  });
}
import { fundingRouter } from './routes/funding';
import { quoteRouter } from './routes/quote';
import { statusRouter } from './routes/status';
import { offrampRouter } from './routes/offramp';
import { cexRouter } from './routes/cex';
import { tokenRouter } from './routes/token';
import { moonpayWebhookRouter, transakWebhookRouter } from './routes/webhook';
import { webhookAdminRouter } from './routes/webhookAdmin';
import { WebhookDeliveryRepository } from './services/webhookDeliveryRepository';
import { setWebhookDeliveryService, WebhookDeliveryService } from './services/webhookDelivery';
import { apiKeysRouter } from './routes/apiKeys';
import { docsRouter } from './routes/docs';
import { metricsAuth, metricsRouter } from './routes/metrics';
import { telemetryRouter } from './routes/telemetry';
import { versionRouterFromConfig } from './routes/version';
import { readYourWritesMiddleware } from './middleware/readYourWrites';
import { transactionsRouter } from './routes/transactions';
import { adminRouter } from './routes/admin';
import { createSelfTestRouter } from './routes/adminSelfTest';
import { adminArchiveRouter } from './routes/adminArchive';
import { rbacAuth, requireScopes, seedLegacyKeys, seedAdminKey } from './middleware/rbacAuth';
import { registerWebhookVerifier, moonpayVerifier, transakVerifier } from './middleware/webhookVerification';
import { compressionMiddleware } from './middleware/compression';
import { errorHandler } from './middleware/error';
import { circuitBreakers } from './circuit-breaker';
import { versionCompatibility } from './middleware/versioning';
import { ipRateLimitMiddleware, tierRateLimitMiddleware, telemetryRateLimit } from './middleware/rateLimit';
import { correlationMiddleware } from './middleware/correlation';
import { setFeeRateBps, updateCircuitBreakerMetrics } from './services/metrics';
import { securityMiddleware, contentTypeEnforcement, suspiciousRateLimiting, xssErrorSanitizer } from './middleware/security';
import { requestTracker } from './middleware/requestTracker';
import { loggingMiddleware } from './middleware/logging';
import { DEFAULT_JSON_LIMIT, FUNDING_PATHS, fundingJsonParser } from './middleware/bodyParser';
import { requestSigningMiddleware } from './middleware/requestSigning';
import { originVerifyMiddleware } from './middleware/originVerify';
import { gracefulShutdown, registerSignalHandlers } from './shutdown';
import { closePool, getPool } from './services/db';
import { isRedisEnabled, getCacheMetrics } from './services/cache';
import { getHealthStatus } from './services/health';
import { activeRequestsGauge, currentSampledTraceId, httpRequestCounter, observeHttpRequestDuration } from './services/metrics';
import { closeWebSocketServer } from './services/websocket';
import { createApiServer } from './services/httpServer';
import { integrityAuditLog } from './services/auditLog';
import { cacheMetricsRouter } from './routes/cacheMetrics';
import { requestTimeoutMiddleware } from './middleware/requestTimeout';
import { screeningMiddleware } from './services/screening';
import { limitsRouter } from './routes/limits';

export { logger } from './logger';

export { circuitBreakers };

registerWebhookVerifier('moonpay', moonpayVerifier, config.moonpay.secretKey);
registerWebhookVerifier('transak', transakVerifier, config.transak.webhookSecret);

const webhookPool = getPool();
if (webhookPool) {
  setWebhookDeliveryService(new WebhookDeliveryService(new WebhookDeliveryRepository(webhookPool)));
}

// Transactional outbox relay (#1187): delivers events committed with state
// changes. Safe to run on every replica (FOR UPDATE SKIP LOCKED + leases).
const outboxRelay = webhookPool ? createWebhookOutboxRelay(webhookPool) : null;
// Per-tenant data export (#1185). Requests, completions, downloads, failures and
// expiries go to the integrity audit log (as admin_operation, an existing type).
const exportAudit = (event: string, payload: Record<string, unknown>, actor: string): void => {
  void Promise.resolve(integrityAuditLog.append('admin_operation', { event, ...payload }, actor)).catch((err: unknown) =>
    logger.error({ event, err: err instanceof Error ? err.message : err }, 'export audit append failed'),
  );
};
// The export builder is safe on every replica (SKIP LOCKED + leases).
const exportWorker = webhookPool ? createTenantExportWorker(webhookPool, exportAudit) : null;

if (config.apiKeys.length > 0) {
  seedLegacyKeys(config.apiKeys);
}

if (config.adminApiKey) {
  seedAdminKey(config.adminApiKey);
} else if (config.logging.environment === 'production') {
  logger.error('ADMIN_API_KEY is not set; /api-keys, /webhooks and /admin are unreachable');
}

setFeeRateBps(config.soroban.feeBps);

const app = express();

app.set('logger', logger);

// Trust the configured reverse proxy so req.ip reflects the real client
// (X-Forwarded-For) instead of the load balancer. Without this, IP allowlists,
// IP rate limits, IP bans and webhook failure tracking all key off the proxy.
app.set('trust proxy', config.trustProxy);

// Server-Timing (#1192): first, so `handler` covers the whole request. Off in production by default.
app.use(createServerTimingMiddleware());
app.use(helmet());
app.use(
  cors({
    // #655: Safe default: no origins allowed when CORS_ORIGINS not set.
    // Only allow specified origins; never default to '*' (all origins).
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    methods: ['GET', 'POST', 'DELETE', 'PATCH'],
  })
);

// Log the effective CORS policy at startup for debugging and security audits
if (config.corsOrigins.length === 0) {
  logger.warn('CORS: No origins configured. Cross-origin requests from browsers will be blocked.');
} else {
  logger.info(`CORS: Allowed origins: ${config.corsOrigins.join(', ')}`);
}

app.use(compressionMiddleware);
app.use(versionCompatibility);
app.use(correlationMiddleware);
// Read replica (#1197): a tenant's reads follow its own writes to the primary.
app.use(readYourWritesMiddleware);
app.use(ipRateLimitMiddleware);
// #809: X-RateLimit-* headers are already emitted by express-rate-limit
// (standardHeaders: true). applyRateLimitHeaders is a helper, not middleware,
// so it must not be mounted with app.use (Express would treat its 4-arg
// signature as an error handler).

// Prometheus instrumentation middleware
app.use((req, res, next) => {
  const start = Date.now();
  const traceId = currentSampledTraceId();
  activeRequestsGauge.inc();
  res.on('finish', () => {
    activeRequestsGauge.dec();
    const route = req.route?.path ?? req.path;
    const labels = { method: req.method, path: route, status: String(res.statusCode) };
    httpRequestCounter.inc(labels);
    httpRequestDuration.observe(labels, (Date.now() - start) / 1000);
    // Same measurement, same labels, as OpenTelemetry metrics (#1188). No-op when OTel is off.
    recordHttpRequest(labels, (Date.now() - start) / 1000);
    updateCircuitBreakerMetrics(circuitBreakers);
  });
  next();
});

// Health check registered BEFORE requestTracker so Kubernetes preStop hooks always reach it
app.get('/health', async (_req, res) => {
  if (gracefulShutdown.shuttingDown) {
    res.status(503).json({ status: 'shutting_down', timestamp: Date.now() });
    return;
  }

  const circuits: Record<string, string> = {};
  for (const [name, cb] of circuitBreakers) {
    circuits[name] = cb.getState();
  }

  const health = await getHealthStatus();
  // #659: Return 200 for degraded (not 207 WebDAV status). Only 503 for unhealthy.
  const statusCode = health.status === 'unhealthy' ? 503 : 200;

  res.status(statusCode).json({
    status: health.status,
    ...health,
    circuits,
    cache: { redis: isRedisEnabled(), metrics: getCacheMetrics() },
  });
});

// Kubernetes readiness probe — fails if any critical dependency is down
app.get('/health/ready', async (_req, res) => {
  if (gracefulShutdown.shuttingDown) {
    res.status(503).json({ ready: false, reason: 'shutting_down' });
    return;
  }
  const health = await getHealthStatus();
  const ready = health.status !== 'unhealthy';
  res.status(ready ? 200 : 503).json({ ready, status: health.status });
});

// Kubernetes liveness probe — always 200 unless process is broken
app.get('/health/live', (_req, res) => {
  res.json({ alive: true, timestamp: Date.now() });
});

// Reject new requests during shutdown and track active request count
app.use(requestTracker);

// PII-masking request/response logger
app.use(loggingMiddleware);

// Captures the exact bytes the client sent as req.rawBody so
// requestSigningMiddleware can verify signatures against what was actually
// signed, instead of a re-stringified (and potentially reordered) req.body.
const captureRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
  (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
};

app.use('/api/webhook', express.text({ type: '*/*' }));
app.use(FUNDING_PATHS, fundingJsonParser);
app.use('/api', express.json({ limit: DEFAULT_JSON_LIMIT, verify: captureRawBody }));

// suspiciousRateLimiting is mounted exactly once here. It only counts requests
// that actually tripped a detector (see middleware/security.ts), so normal
// traffic is never throttled.
app.use('/api', suspiciousRateLimiting);
app.use('/api', securityMiddleware);
// Issue #673: Verify request signing headers
app.use('/api', requestSigningMiddleware);
// Issue #862: Enforce X-Origin-Verify header from CloudFront
app.use('/api', originVerifyMiddleware);
app.use('/api/v1', contentTypeEnforcement);
app.use('/api/v1', requestTimeoutMiddleware);

// #660: Removed misleading deprecation endpoint — v1 and v2 are identical until one diverges

// OpenAPI spec + Swagger UI interactive docs
app.use('/api', docsRouter);

// Build, contract and WASM hash this API is pointed at (#1190). Public: no auth,
// no signing, cacheable. Registered before the authenticated routes.
const versionRouter = versionRouterFromConfig();
app.use('/api/v1/version', versionRouter);
app.use('/api/v2/version', versionRouter);

// Tier rate limiting must run AFTER rbacAuth so req.apiKeyRecord is populated
// and resolveTier can honor the key's configured tier (e.g. 'high' = 500/window).
app.use('/api/v1/quote', rbacAuth, requireScopes('quote:read'), tierRateLimitMiddleware, quoteRouter);
app.use('/api/telemetry', telemetryRateLimit, telemetryRouter);
app.use('/api/v2/quote', rbacAuth, requireScopes('quote:read'), tierRateLimitMiddleware, quoteRouter);
app.use('/api/v1/fund', rbacAuth, requireScopes('fund:write'), tierRateLimitMiddleware, screeningMiddleware, fundingRouter);
app.use('/api/v2/fund', rbacAuth, requireScopes('fund:write'), tierRateLimitMiddleware, fundingRouter);
// Per-tenant data export (#1185): a tenant's own data only, behind its API key.
app.use('/api/v1/exports', rbacAuth, requireScopes('transactions:read'), createExportsRouter({ audit: exportAudit }));
app.use('/api/v1/status', rbacAuth, requireScopes('status:read'), tierRateLimitMiddleware, statusRouter);
app.use('/api/v2/status', rbacAuth, requireScopes('status:read'), tierRateLimitMiddleware, statusRouter);
app.use('/api/v1/offramp', rbacAuth, requireScopes('offramp:write'), tierRateLimitMiddleware, offrampRouter);
app.use('/api/v2/offramp', rbacAuth, requireScopes('offramp:write'), tierRateLimitMiddleware, offrampRouter);
app.use('/api/v1/cex', rbacAuth, requireScopes('cex:read'), tierRateLimitMiddleware, screeningMiddleware, cexRouter);
app.use('/api/v2/cex', rbacAuth, requireScopes('cex:read'), tierRateLimitMiddleware, cexRouter);
app.use('/api/v1/token', rbacAuth, requireScopes('token:read'), tierRateLimitMiddleware, tokenRouter);
app.use('/api/v1', rbacAuth, requireScopes('token:read'), tierRateLimitMiddleware, tokenRouter);
app.use('/api/v2/token', rbacAuth, requireScopes('token:read'), tierRateLimitMiddleware, tokenRouter);
app.use('/api/v1/transactions', rbacAuth, requireScopes('transactions:read'), tierRateLimitMiddleware, transactionsRouter);
app.use('/api/v2/transactions', rbacAuth, requireScopes('transactions:read'), tierRateLimitMiddleware, transactionsRouter);
// Live dependency self-test (#1193): admin scope (admin:keys) only, every check run per call.
app.use('/api/v1/admin/self-test', rbacAuth, requireScopes('admin:keys'), createSelfTestRouter());
// Cold-storage lookup for archived transactions (#1201).
app.use('/api/v1/admin/archive', rbacAuth, requireScopes('admin:keys'), adminArchiveRouter);
app.use('/api/v1/admin', rbacAuth, requireScopes('admin:write'), adminRouter);
app.use('/api/v1/api-keys', rbacAuth, apiKeysRouter);
app.use('/api/v1/keys', rbacAuth, apiKeysRouter);
app.use('/api/v1/limits', rbacAuth, limitsRouter);
app.use('/api/v1/webhooks', rbacAuth, webhookAdminRouter);
app.use('/api/webhook/moonpay', moonpayWebhookRouter);
app.use('/api/webhook/transak', transakWebhookRouter);
app.use('/api/cache-metrics', rbacAuth, requireScopes('metrics:read'), cacheMetricsRouter);

// Prometheus metrics — internal only, protected by RBAC
app.use('/metrics', metricsAuth, metricsRouter);

// Catch-all for unmatched routes: without this, Express's default
// finalhandler answers with an HTML 404 instead of JSON.
app.use((req, res) => {
  res.status(404).json({ error: 'not_found' });
});

// Error handler must be the last middleware
app.use(xssErrorSanitizer);
app.use(errorHandler);

const { server, wss } = createApiServer(app);

const port = config.port;
if (require.main === module) {
  // Initialize the audit log chain from Postgres before accepting requests so
  // that sequences continue from where they left off on restart. Closes #908.
  integrityAuditLog.initialize().then(() => {
    server.listen(port, () => {
      logger.info(`API listening on port ${port}`);
      outboxRelay?.start();
      exportWorker?.start();
      integrityAuditLog.append('admin_operation', { event: 'server_start', port }, 'system');
    });
  }).catch((err) => {
    logger.error({ err }, 'Failed to initialize audit log — aborting startup');
    process.exit(1);
  });

  gracefulShutdown.attach(server, logger);
  registerSignalHandlers(async () => {
    await closeWebSocketServer(wss);
    await outboxRelay?.stop();
    await exportWorker?.stop();
    await closePool();
    await shutdownTracing();
    await errorReporter.flush(2000);
  });
}

export { app };
export default app;
