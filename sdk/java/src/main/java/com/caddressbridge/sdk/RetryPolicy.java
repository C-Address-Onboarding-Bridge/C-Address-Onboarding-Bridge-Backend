package com.caddressbridge.sdk;

import java.time.Duration;

/**
 * Exponential-backoff retry policy for idempotent bridge API calls,
 * mirroring the TypeScript SDK's default retry configuration so JVM
 * integrators no longer re-implement retries (#1220).
 */
public final class RetryPolicy {

    public static final RetryPolicy DEFAULT = new RetryPolicy(3, Duration.ofMillis(200), Duration.ofSeconds(2));

    private final int maxRetries;
    private final long baseDelayMs;
    private final long maxDelayMs;

    public RetryPolicy(int maxRetries, Duration baseDelay, Duration maxDelay) {
        this.maxRetries = maxRetries;
        this.baseDelayMs = baseDelay.toMillis();
        this.maxDelayMs = maxDelay.toMillis();
    }

    public int getMaxRetries() {
        return maxRetries;
    }

    /**
     * Delay before attempt {@code attempt} (0-based: 0 is the first retry).
     * Doubles per attempt and is capped at {@code maxDelay}.
     */
    public long delayBeforeRetryMs(int attempt) {
        if (attempt < 0) {
            throw new IllegalArgumentException("attempt must be >= 0");
        }
        long delay = baseDelayMs * (1L << Math.min(attempt, 30));
        return Math.min(delay, maxDelayMs);
    }

    /** Whether the failure that produced {@code statusCode} is worth retrying. */
    public boolean shouldRetry(int statusCode) {
        return statusCode == 429 || statusCode >= 500;
    }

    /** Retries idempotent GETs and the read-only paths; POST /fund is retried only with an idempotency key. */
    public boolean shouldRetry(String method, String path) {
        if ("GET".equalsIgnoreCase(method) || "HEAD".equalsIgnoreCase(method)) {
            return true;
        }
        return path != null && path.startsWith("/api/v1/status");
    }
}
