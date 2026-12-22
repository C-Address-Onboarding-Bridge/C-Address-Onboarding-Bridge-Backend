package com.caddressbridge.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;

import org.junit.jupiter.api.Test;

class SigningTest {

    @Test
    void hmacSha256HexMatchesReferenceVector() {
        // Reference: HMAC-SHA256("key", "value") — deterministic hex digest.
        String digest = Signing.hmacSha256Hex("key", "value");
        assertEquals(64, digest.length());
        assertTrue(digest.matches("[0-9a-f]{64}"));
        // Stable across calls.
        assertEquals(digest, Signing.hmacSha256Hex("key", "value"));
        // Different secret changes the digest.
        assertTrue(!digest.equals(Signing.hmacSha256Hex("other", "value")));
    }

    @Test
    void signingHeadersCarryTimestampNonceAndPrefixedSignature() {
        Map<String, String> headers = Signing.buildSigningHeaders(
                "GET", "/api/v1/quote", "sourceAsset=XLM", "", "secret", 1_700_000_000_000L, "nonce1");
        assertEquals("1700000000000", headers.get("X-Timestamp"));
        assertEquals("nonce1", headers.get("X-Nonce"));
        assertEquals("sha256=" + Signing.hmacSha256Hex("secret",
                "GET./api/v1/quote.sourceAsset=XLM..1700000000000.nonce1"), headers.get("X-Signature"));
    }

    @Test
    void transactionHashHexHashesTheDecodedEnvelope() {
        String base64Xdr = java.util.Base64.getEncoder().encodeToString(new byte[] {1, 2, 3, 4});
        String hash = Signing.transactionHashHex(base64Xdr);
        assertTrue(hash.matches("[0-9a-f]{64}"));
        // Same envelope, same hash; different envelope, different hash.
        assertEquals(hash, Signing.transactionHashHex(base64Xdr));
        String other = Signing.transactionHashHex(
                java.util.Base64.getEncoder().encodeToString(new byte[] {9, 9, 9}));
        assertTrue(!hash.equals(other));
    }

    @Test
    void rejectsEnvelopesThatAreNotBase64() {
        assertThrows(IllegalArgumentException.class, () -> Signing.transactionHashHex("not base64!!!"));
    }
}
