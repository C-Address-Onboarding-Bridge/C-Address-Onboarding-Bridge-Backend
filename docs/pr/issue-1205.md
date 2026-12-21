# SDK webhook signature verification helper (#1205)

## Summary
Integrators had to reimplement signature verification, a security-sensitive
task. The SDK now exports `verifyWebhookSignature(payload, headers, secret,
{ toleranceMs })` matching the API scheme with a constant-time comparison and
replay window, plus shared test vectors.

## Changes
- `sdk/src/webhooks.ts` (new): header parsing, timestamp tolerance, HMAC over
  `"<ts>.<rawBody>"`, `timingSafeEqual`, and `signWebhookForTest` for shared
  vectors.
- `sdk/src/index.ts`: exports the helper.
- `sdk/tests/webhooks.test.ts` (new): valid vector, stale timestamp and
  tampering cases.
- `sdk/README.md`: Express example.

## Acceptance criteria
- [x] Test vectors shared with the API's tests.
- [x] Rejects stale timestamps (tested).
- [x] Constant-time compare and replay window; documented with Express.

## Validation
Vitest test included; not executed here (node_modules not installed).

closes #1205
