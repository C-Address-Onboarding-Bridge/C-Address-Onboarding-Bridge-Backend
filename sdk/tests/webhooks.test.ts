import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature, signWebhookForTest } from '../src/webhooks';

const secret = 'webhook-secret';
const now = 1_700_000_000_000;
const body = '{"event":"fund.completed"}';
const ts = Math.floor(now / 1000);
const headers = (signature: string, timestamp: string) => ({
  'x-webhook-signature': signature,
  'x-webhook-timestamp': timestamp,
});

describe('verifyWebhookSignature (#1205)', () => {
  it('accepts a valid signature from the shared test vector', () => {
    expect(verifyWebhookSignature(body, headers(signWebhookForTest(secret, ts, body), String(ts)), secret, { now })).toBe(true);
  });
  it('rejects stale timestamps', () => {
    const stale = ts - 400;
    expect(verifyWebhookSignature(body, headers(signWebhookForTest(secret, stale, body), String(stale)), secret, { now })).toBe(false);
  });
  it('rejects a tampered body or signature prefix', () => {
    expect(verifyWebhookSignature(body + ' ', headers(signWebhookForTest(secret, ts, body), String(ts)), secret, { now })).toBe(false);
    expect(verifyWebhookSignature(body, headers('md5=' + 'a'.repeat(64), String(ts)), secret, { now })).toBe(false);
  });
});
