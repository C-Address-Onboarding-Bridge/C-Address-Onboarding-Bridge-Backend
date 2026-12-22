package com.caddressbridge.sdk;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * Signing helpers for the bridge API (#1220), mirroring
 * {@code buildSigningHeaders()} in the TypeScript SDK.
 *
 * <p>Two signing surfaces exist:</p>
 * <ul>
 *   <li>Request signing: an HMAC-SHA256 over
 *       {@code METHOD.PATH.QUERY.BODY.TIMESTAMP.NONCE}, sent as the
 *       {@code X-Timestamp}, {@code X-Nonce} and {@code X-Signature} headers.</li>
 *   <li>Transaction hashing: the hex SHA-256 of a base64 XDR envelope, the
 *       value the API uses as the transaction hash.</li>
 * </ul>
 */
public final class Signing {

    private Signing() {
    }

    /** Hex-encoded HMAC-SHA256 of {@code payload} under {@code secret}. */
    public static String hmacSha256Hex(String secret, String payload) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return hex(mac.doFinal(payload.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException("HMAC-SHA256 is not available", e);
        }
    }

    /**
     * Builds the signed-request headers for one API call. The payload layout
     * matches the TypeScript SDK exactly, so signatures verify on both sides.
     */
    public static java.util.Map<String, String> buildSigningHeaders(
            String method, String path, String query, String body, String secret, long timestampMs, String nonce) {
        String timestamp = String.valueOf(timestampMs);
        String payload = method + "." + path + "." + (query == null ? "" : query) + "."
                + (body == null ? "" : body) + "." + timestamp + "." + nonce;
        String signature = hmacSha256Hex(secret, payload);
        java.util.Map<String, String> headers = new java.util.LinkedHashMap<>();
        headers.put("X-Timestamp", timestamp);
        headers.put("X-Nonce", nonce);
        headers.put("X-Signature", "sha256=" + signature);
        return headers;
    }

    /** Hex-encoded SHA-256 of the base64-decoded XDR envelope: the transaction hash. */
    public static String transactionHashHex(String base64Xdr) {
        try {
            byte[] envelope = Base64.getDecoder().decode(base64Xdr);
            return hex(MessageDigest.getInstance("SHA-256").digest(envelope));
        } catch (Exception e) {
            throw new IllegalArgumentException("XDR envelope is not valid base64", e);
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }
}
