import { describe, expect, it } from 'vitest';
import { redactForLog, redactingLogger } from '../src/redaction';

describe('client-side log redaction (#1213)', () => {
  it('redacts API keys and signatures by default', () => {
    const out = redactForLog({ authorization: 'Bearer abc', 'x-api-key': 'k', signature: 's', amount: '1' }) as Record<string, string>;
    expect(out.authorization).toBe('[REDACTED]');
    expect(out['x-api-key']).toBe('[REDACTED]');
    expect(out.signature).toBe('[REDACTED]');
    expect(out.amount).toBe('1');
  });
  it('supports configurable fields and nested values', () => {
    const out = redactForLog({ nested: { viewingKey: 'secret' } }, ['custom']) as { nested: { viewingKey: string } };
    expect(out.nested.viewingKey).toBe('[REDACTED]');
  });
  it('redacts before the logger sees arguments', () => {
    const seen: unknown[] = [];
    const logger = { debug: (...a: unknown[]) => { seen.push(...a); } };
    redactingLogger(logger).debug({ authorization: 'Bearer abc' });
    expect(seen[0]).toEqual({ authorization: '[REDACTED]' });
  });
});
