package com.caddressbridge.sdk;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * Java client for the C-Address Onboarding Bridge API, extracted from the
 * former example client (#1220). Adds opt-in HMAC request signing via
 * {@link Signing} and retry handling via {@link RetryPolicy}.
 */
public final class BridgeClient {

    private final String baseUrl;
    private final String apiKey;
    private final String signingSecret;
    private final HttpClient http;
    private final ObjectMapper mapper = new ObjectMapper();
    private final RetryPolicy retryPolicy;
    private final SecureRandom random = new SecureRandom();

    public BridgeClient(String baseUrl, String apiKey) {
        this(baseUrl, apiKey, null, RetryPolicy.DEFAULT);
    }

    public BridgeClient(String baseUrl, String apiKey, String signingSecret, RetryPolicy retryPolicy) {
        this.baseUrl = baseUrl == null ? "" : baseUrl.replaceAll("/+$", "");
        this.apiKey = apiKey;
        this.signingSecret = signingSecret;
        this.retryPolicy = retryPolicy;
        this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(30)).build();
    }

    public static BridgeClient fromEnv() {
        String baseUrl = System.getenv().getOrDefault("BRIDGE_BASE_URL", "http://localhost:3099");
        String apiKey = System.getenv("BRIDGE_API_KEY");
        String signingSecret = System.getenv("BRIDGE_SIGNING_SECRET");
        return new BridgeClient(baseUrl, apiKey, signingSecret, RetryPolicy.DEFAULT);
    }

    /** Executes one API call, retrying retriable failures per the {@link RetryPolicy}. */
    public JsonNode request(String method, String path, Map<String, String> query, Object jsonBody)
            throws IOException, InterruptedException, BridgeException {
        String body = jsonBody == null ? "" : mapper.writeValueAsString(jsonBody);
        String queryString = encodeQuery(query);
        int attempt = 0;
        while (true) {
            try {
                return executeOnce(method, path, queryString, body);
            } catch (BridgeException e) {
                boolean retryable = retryPolicy.shouldRetry(e.getStatusCode())
                        && retryPolicy.shouldRetry(method, path)
                        && attempt < retryPolicy.getMaxRetries();
                if (!retryable) {
                    throw e;
                }
                Thread.sleep(retryPolicy.delayBeforeRetryMs(attempt));
                attempt += 1;
            }
        }
    }

    private JsonNode executeOnce(String method, String path, String query, String body)
            throws IOException, InterruptedException, BridgeException {
        String url = baseUrl + path + (query.isEmpty() ? "" : "?" + query);
        HttpRequest.Builder builder = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(30))
                .header("Accept", "application/json")
                .header("Content-Type", "application/json");
        if (apiKey != null && !apiKey.isBlank()) {
            builder.header("X-API-Key", apiKey);
        }
        if (signingSecret != null && !signingSecret.isBlank()) {
            Signing.buildSigningHeaders(method, path, query, body, signingSecret,
                    System.currentTimeMillis(), nonce())
                    .forEach(builder::header);
        }
        if (body != null && !body.isEmpty()) {
            builder.method(method, HttpRequest.BodyPublishers.ofString(body));
        } else {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        }
        HttpResponse<String> resp = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
            throw BridgeException.fromResponse(resp.statusCode(), resp.body());
        }
        String responseBody = resp.body();
        if (responseBody == null || responseBody.isBlank()) {
            return mapper.createObjectNode();
        }
        return mapper.readTree(responseBody);
    }

    private String nonce() {
        byte[] bytes = new byte[8];
        random.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(16);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    private static String encodeQuery(Map<String, String> query) {
        if (query == null || query.isEmpty()) {
            return "";
        }
        return query.entrySet().stream()
                .map(e -> URLEncoder.encode(e.getKey(), StandardCharsets.UTF_8) + "="
                        + URLEncoder.encode(e.getValue(), StandardCharsets.UTF_8))
                .collect(Collectors.joining("&"));
    }

    public JsonNode health() throws IOException, InterruptedException, BridgeException {
        return request("GET", "/health", null, null);
    }

    public JsonNode getQuote(String sourceAsset, String amount, String targetAddress)
            throws IOException, InterruptedException, BridgeException {
        Map<String, String> query = new LinkedHashMap<>();
        query.put("sourceAsset", sourceAsset);
        query.put("amount", amount);
        query.put("targetAddress", targetAddress);
        return request("GET", "/api/v1/quote", query, null);
    }

    public JsonNode prepareFunding(String source, String target, String token, String amount, String memo)
            throws IOException, InterruptedException, BridgeException {
        ObjectNode body = mapper.createObjectNode();
        body.put("sourceAddress", source);
        body.put("targetAddress", target);
        body.put("tokenAddress", token);
        body.put("amount", amount);
        body.put("memo", memo);
        return request("POST", "/api/v1/fund/prepare", null, body);
    }

    public JsonNode submitSignedXdr(String signedXdr)
            throws IOException, InterruptedException, BridgeException {
        ObjectNode body = mapper.createObjectNode();
        body.put("signedXdr", signedXdr);
        return request("POST", "/api/v1/fund", null, body);
    }

    public JsonNode getStatus(String txHash) throws IOException, InterruptedException, BridgeException {
        return request("GET", "/api/v1/status/" + txHash, null, null);
    }

    public JsonNode createMoonpayUrl(Object jsonBody) throws IOException, InterruptedException, BridgeException {
        return request("POST", "/api/v1/offramp/moonpay", null, jsonBody);
    }

    public JsonNode createTransakUrl(Object jsonBody) throws IOException, InterruptedException, BridgeException {
        return request("POST", "/api/v1/offramp/transak", null, jsonBody);
    }

    public JsonNode routeCexWithdrawal(Object jsonBody) throws IOException, InterruptedException, BridgeException {
        return request("POST", "/api/v1/cex/route", null, jsonBody);
    }
}
