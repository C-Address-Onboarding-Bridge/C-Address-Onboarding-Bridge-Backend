/** Optional per-endpoint client-side circuit breaker (#1216). */
export type BreakerState = 'closed' | 'open' | 'half-open';
export type BreakerEvent = { endpoint: string; state: BreakerState };

export interface BreakerOptions { failureThreshold?: number; cooldownMs?: number }

export class CircuitBreaker {
  private readonly failures = new Map<string, number>();
  private readonly openedAt = new Map<string, number>();
  private readonly states = new Map<string, BreakerState>();
  private readonly listeners = new Set<(e: BreakerEvent) => void>();

  constructor(private readonly options: BreakerOptions = {}) {}

  onEvent(listener: (e: BreakerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(endpoint: string, state: BreakerState): void {
    this.states.set(endpoint, state);
    for (const l of this.listeners) l({ endpoint, state });
  }

  state(endpoint: string): BreakerState { return this.states.get(endpoint) ?? 'closed'; }

  allow(endpoint: string, now: number): boolean {
    const opened = this.openedAt.get(endpoint);
    if (opened === undefined) return true;
    if (now - opened >= (this.options.cooldownMs ?? 30_000)) {
      this.emit(endpoint, 'half-open');
      return true;
    }
    return false;
  }

  recordSuccess(endpoint: string): void {
    this.failures.delete(endpoint);
    this.openedAt.delete(endpoint);
    if (this.state(endpoint) !== 'closed') this.emit(endpoint, 'closed');
  }

  recordFailure(endpoint: string, now: number): void {
    const n = (this.failures.get(endpoint) ?? 0) + 1;
    this.failures.set(endpoint, n);
    if (n >= (this.options.failureThreshold ?? 5)) {
      this.openedAt.set(endpoint, now);
      this.emit(endpoint, 'open');
    }
  }
}
