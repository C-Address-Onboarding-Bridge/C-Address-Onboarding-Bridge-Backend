/**
 * Webhook signature verification matching the Bridge API scheme (#1205).
 * The signed message is `"<timestamp>.<rawBody>"`, HMAC-SHA256 hex, sent as
 * `X-Webhook-Signature: sha256=<hex>` with `X-Webhook-Timestamp`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Webhook-Signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Webhook-Timestamp';
export const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';
export const DEFAULT_TOLERANCE_MS = 300_000;

export interface WebhookHeaders { [key: string]: string | string[] | undefined }

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function expectedSignature(secret: string, timestampSeconds: number, rawBody: string): string {
  return createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
}

export function verifyWebhookSignature(
  payload: string,
  headers: WebhookHeaders,
  secret: string,
  options: { toleranceMs?: number; now?: number } = {},
): boolean {
  const signature = firstHeader(headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] ?? headers[WEBHOOK_SIGNATURE_HEADER]);
  const timestamp = firstHeader(headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] ?? headers[WEBHOOK_TIMESTAMP_HEADER]);
  if (!signature || !timestamp || !signature.startsWith(WEBHOOK_SIGNATURE_PREFIX)) return false;

  const received = signature.slice(WEBHOOK_SIGNATURE_PREFIX.length);
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return false;

  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  const toleranceMs = options.toleranceMs ?? DEFAULT_TOLERANCE_MS;
  if (Math.abs(nowSeconds - ts) * 1000 > toleranceMs) return false;

  const expected = expectedSignature(secret, ts, payload);
  if (received.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

/** Test-vector helper shared with the API's own webhook signature tests. */
export function signWebhookForTest(secret: string, timestampSeconds: number, rawBody: string): string {
  return `${WEBHOOK_SIGNATURE_PREFIX}${expectedSignature(secret, timestampSeconds, rawBody)}`;
}
