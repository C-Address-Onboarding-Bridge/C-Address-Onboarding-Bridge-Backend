import { describe, expect, it } from 'vitest';
import { resolveIdempotencyKey } from '../src/idempotency';

describe('automatic idempotency keys (#1214)', () => {
  it('reuses one key across retries', () => {
    const cache = new Map<string, string>();
    let n = 0;
    const gen = () => `key-${++n}`;
    const a = resolveIdempotencyKey(undefined, gen, cache, 'op-1');
    const b = resolveIdempotencyKey(undefined, gen, cache, 'op-1');
    expect(a).toBe(b);
  });
  it('lets a caller key win', () => {
    expect(resolveIdempotencyKey('caller-key', () => 'generated')).toBe('caller-key');
  });
  it('simulated 502 then success keeps the same key', async () => {
    const cache = new Map<string, string>();
    let n = 0;
    const attempt = () => resolveIdempotencyKey(undefined, () => `key-${++n}`, cache, 'fund');
    const first = attempt(); // 502
    await Promise.resolve();
    const second = attempt(); // success
    expect(second).toBe(first);
  });
});
