# C-Address Onboarding Bridge Java SDK

Maven artifact `com.caddressbridge:c-address-bridge-sdk` extracted from the former `examples/java` client (#1220), so JVM integrators no longer re-implement signing and retries.

- Builds and tests on the current LTS Java (21); `mvn -B test` runs in CI via [`.github/workflows/java-sdk.yml`](../../.github/workflows/java-sdk.yml).
- Wire contract, retries and signing helpers are pinned by unit tests in [`src/test/java/com/caddressbridge/sdk/`](src/test/java/com/caddressbridge/sdk/), including a throwaway HTTP server test for headers, query encoding and typed error mapping.

## Use

```xml
<dependency>
  <groupId>com.caddressbridge</groupId>
  <artifactId>c-address-bridge-sdk</artifactId>
  <version>0.1.0</version>
</dependency>
```

```java
import com.caddressbridge.sdk.BridgeClient;
import com.caddressbridge.sdk.BridgeException;

BridgeClient client = BridgeClient.fromEnv();   // BRIDGE_BASE_URL / BRIDGE_API_KEY
try {
    client.health();
    var quote = client.getQuote("XLM", "10000000", "C...");
} catch (BridgeException e) {
    System.err.printf("bridge error (%d): %s%n", e.getStatusCode(), e.getMessage());
}
```

## Signing helpers

`Signing` mirrors the TypeScript SDK's request signing. Construct the client with a signing secret to have every request signed automatically:

```java
new BridgeClient(baseUrl, apiKey, signingSecret, RetryPolicy.DEFAULT);
// sends X-Timestamp, X-Nonce, X-Signature: sha256=<hmac>
```

`Signing.buildSigningHeaders(...)` and `Signing.transactionHashHex(base64Xdr)` are public for integrators that sign requests or hash envelopes themselves.

## Retry policy

`RetryPolicy.DEFAULT` retries idempotent calls (GETs and status reads) on HTTP 429 and 5xx with exponential backoff capped at 2 s, matching the TypeScript SDK defaults. Pass a custom policy in the client constructor.
