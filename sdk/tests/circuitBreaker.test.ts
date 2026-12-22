import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../src/circuitBreaker';

describe('client-side circuit breaker (#1216)', () => {
  it('is off by default and tracks endpoints independently', () => {
    const b = new CircuitBreaker();
    expect(b.state('/quote')).toBe('closed');
    b.recordFailure('/quote', 1000);
    expect(b.state('/fund')).toBe('closed');
  });
  it('opens after repeated failures, emits events and probes for recovery', () => {
    const b = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
    const events: string[] = [];
    b.onEvent((e) => events.push(e.state));
    b.recordFailure('/fund', 1000);
    b.recordFailure('/fund', 1001);
    expect(b.state('/fund')).toBe('open');
    expect(b.allow('/fund', 1500)).toBe(false);
    expect(b.allow('/fund', 2100)).toBe(true); // half-open probe
    expect(events).toContain('open');
    expect(events).toContain('half-open');
    b.recordSuccess('/fund');
    expect(b.state('/fund')).toBe('closed');
  });
});
