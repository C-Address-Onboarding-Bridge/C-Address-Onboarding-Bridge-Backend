package com.caddressbridge.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.time.Duration;

import org.junit.jupiter.api.Test;

class RetryPolicyTest {

    @Test
    void backsOffExponentiallyAndCapsAtMaxDelay() {
        RetryPolicy policy = new RetryPolicy(3, Duration.ofMillis(200), Duration.ofSeconds(2));
        assertEquals(200, policy.delayBeforeRetryMs(0));
        assertEquals(400, policy.delayBeforeRetryMs(1));
        assertEquals(800, policy.delayBeforeRetryMs(2));
        assertEquals(2000, policy.delayBeforeRetryMs(3));
        assertEquals(2000, policy.delayBeforeRetryMs(50));
    }

    @Test
    void retriesOnlyTransientStatuses() {
        RetryPolicy policy = RetryPolicy.DEFAULT;
        assertTrue(policy.shouldRetry(429));
        assertTrue(policy.shouldRetry(500));
        assertTrue(policy.shouldRetry(503));
        assertFalse(policy.shouldRetry(400));
        assertFalse(policy.shouldRetry(401));
        assertFalse(policy.shouldRetry(404));
    }

    @Test
    void retriesIdempotentCallsOnly() {
        RetryPolicy policy = RetryPolicy.DEFAULT;
        assertTrue(policy.shouldRetry("GET", "/api/v1/quote"));
        assertTrue(policy.shouldRetry("get", "/api/v1/status/hash"));
        assertFalse(policy.shouldRetry("POST", "/api/v1/fund"));
        assertFalse(policy.shouldRetry("POST", "/api/v1/cex/route"));
    }

    @Test
    void rejectsNegativeAttempts() {
        assertThrows(IllegalArgumentException.class, () -> RetryPolicy.DEFAULT.delayBeforeRetryMs(-1));
    }
}
