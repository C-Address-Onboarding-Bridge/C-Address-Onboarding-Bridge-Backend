package com.caddressbridge.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/**
 * Pins the wire contract of the Java client against a throwaway HTTP server:
 * X-API-Key header, quote query encoding, and typed error mapping (#1220).
 */
class BridgeClientTest {

    private HttpServer server;
    private final List<String> paths = new CopyOnWriteArrayList<>();
    private final List<String> apiKeys = new CopyOnWriteArrayList<>();
    private final List<String> signatures = new CopyOnWriteArrayList<>();
    private final AtomicInteger quoteCalls = new AtomicInteger();
    private final AtomicInteger flakyCalls = new AtomicInteger();

    @BeforeEach
    void startServer() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", handler(exchange -> {
            paths.add(exchange.getRequestURI().toString());
            exchange.getRequestHeaders().forEach((k, v) -> {
                if (k.equalsIgnoreCase("X-API-Key")) apiKeys.add(v.get(0));
                if (k.equalsIgnoreCase("X-Signature")) signatures.add(v.get(0));
            });
            if (exchange.getRequestURI().getPath().equals("/api/v1/quote")) {
                quoteCalls.incrementAndGet();
                respond(exchange, 200, "{\"estimatedFee\":\"100\"}");
            } else if (exchange.getRequestURI().getPath().equals("/health")) {
                respond(exchange, 200, "{\"status\":\"ok\"}");
            } else if (exchange.getRequestURI().getPath().equals("/flaky")) {
                respond(exchange, flakyCalls.incrementAndGet() == 1 ? 503 : 200, "{\"status\":\"ok\"}");
            } else {
                respond(exchange, 401, "{\"error\":\"invalid_api_key\"}");
            }
        }));
        server.start();
    }

    @AfterEach
    void stopServer() {
        server.stop(0);
    }

    private HttpHandler handler(java.util.function.Consumer<HttpExchange> body) {
        return exchange -> {
            try {
                body.accept(exchange);
            } finally {
                exchange.close();
            }
        };
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    private String baseUrl() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @Test
    void sendsApiKeyHeaderAndEncodedQuoteQuery() throws Exception {
        BridgeClient client = new BridgeClient(baseUrl(), "secret-key");
        client.getQuote("XLM", "10000000", "CABC");

        assertTrue(paths.get(0).startsWith("/api/v1/quote?"));
        assertTrue(paths.get(0).contains("sourceAsset=XLM"));
        assertTrue(paths.get(0).contains("amount=10000000"));
        assertTrue(paths.get(0).contains("targetAddress=CABC"));
        assertEquals("secret-key", apiKeys.get(0));
        assertEquals("100", client.getQuote("XLM", "1", "CABC").path("estimatedFee").asText());
    }

    @Test
    void signsRequestsWhenASecretIsConfigured() throws Exception {
        BridgeClient client = new BridgeClient(baseUrl(), "key", "signing-secret", RetryPolicy.DEFAULT);
        client.health();
        assertEquals(1, signatures.size());
        assertTrue(signatures.get(0).startsWith("sha256="));
    }

    @Test
    void mapsErrorBodiesToTypedBridgeExceptions() {
        BridgeClient client = new BridgeClient(baseUrl(), null);
        BridgeException ex = assertThrows(BridgeException.class, () -> client.health());
        assertEquals(401, ex.getStatusCode());
        assertEquals("invalid_api_key", ex.getMessage());
    }

    @Test
    void retriesTransientFailuresOnIdempotentCalls() throws Exception {
        RetryPolicy fast = new RetryPolicy(3, Duration.ofMillis(1), Duration.ofMillis(2));
        BridgeClient client = new BridgeClient(baseUrl(), null, null, fast);
        assertEquals("ok", client.request("GET", "/flaky", null, null).path("status").asText());
    }
}
