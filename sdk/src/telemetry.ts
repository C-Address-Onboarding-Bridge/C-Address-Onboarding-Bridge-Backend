import { SDK_VERSION } from './version.js';
import { unrefTimer } from './utils.js';

export { SDK_VERSION };

export interface TelemetryEvent {
  sdkVersion: string;
  nodeVersion: string;
  platform: string;
  method: string;
  responseTimeMs: number;
  errorType?: string;
}

export interface TelemetryTransport {
  send(_event: TelemetryEvent | TelemetryEvent[]): void;
}

/**
 * Environment variables that force telemetry off regardless of code
 * configuration. Used by privacy-sensitive hosts that need a guarantee that no
 * telemetry request can ever leave the process.
 */
const TELEMETRY_KILL_SWITCH_VARS = ['SDK_TELEMETRY_DISABLED', 'C_ADDRESS_TELEMETRY_DISABLED'] as const;

function envFlagIsTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * True when a global telemetry kill switch is set in the environment.
 * This overrides any `telemetry.enabled` code configuration.
 */
export function isTelemetryGloballyDisabled(): boolean {
  const runtimeProcess = typeof process !== 'undefined' ? process : undefined;
  const env = runtimeProcess?.env;
  if (!env) return false;
  return TELEMETRY_KILL_SWITCH_VARS.some((name) => envFlagIsTruthy(env[name]));
}

export class NoopTelemetryTransport implements TelemetryTransport {
  send(_event: TelemetryEvent | TelemetryEvent[]): void {
    // no-op by default
  }
}

export class FetchTelemetryTransport implements TelemetryTransport {
  constructor(private readonly endpoint: string) {}

  send(event: TelemetryEvent | TelemetryEvent[]): void {
    // Defense in depth: even if a transport is handed to a client whose
    // telemetry was disabled by the environment kill switch, no request goes
    // out on the wire.
    if (isTelemetryGloballyDisabled()) return;
    void fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    }).catch(() => undefined);
  }
}

export class TelemetryClient {
  private readonly transport: TelemetryTransport;
  private readonly enabled: boolean;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly queue: TelemetryEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  constructor(options: { endpoint?: string; enabled?: boolean; intervalMs?: number; transport?: TelemetryTransport; maxQueueSize?: number } = {}) {
    const runtimeProcess = typeof process !== 'undefined' ? process : undefined;
    // A global kill switch in the environment always wins, even over an
    // explicit `telemetry: { enabled: true }` in code.
    this.enabled =
      !isTelemetryGloballyDisabled() &&
      (options.enabled ?? runtimeProcess?.env?.SDK_TELEMETRY_ENABLED !== 'false');
    this.flushIntervalMs = options.intervalMs ?? 60_000;
    this.maxQueueSize = options.maxQueueSize ?? 1000;
    this.transport = options.transport ?? (options.endpoint ? new FetchTelemetryTransport(options.endpoint) : new NoopTelemetryTransport());

    if (this.enabled && options.endpoint) {
      this.start();
    }
  }

  record(event: Omit<TelemetryEvent, 'sdkVersion' | 'nodeVersion' | 'platform'>): void {
    if (!this.enabled || this.destroyed) {
      return;
    }

    const runtimeProcess = typeof process !== 'undefined' ? process : undefined;
    this.queue.push({
      sdkVersion: SDK_VERSION,
      nodeVersion: runtimeProcess?.version || 'unknown',
      platform: runtimeProcess?.platform || 'unknown',
      ...event,
    });

    if (this.queue.length > this.maxQueueSize) {
      this.queue.splice(0, this.queue.length - this.maxQueueSize);
    }
  }

  private start(): void {
    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      this.flush();
    }, this.flushIntervalMs);
    unrefTimer(this.timer);
  }

  /**
   * Send any queued events immediately. Public so a host can drain telemetry
   * before shutting down without stopping the periodic flush.
   */
  flush(): void {
    if (this.queue.length === 0) {
      return;
    }

    const batch = this.queue.splice(0, this.queue.length);
    this.transport.send(batch);
  }

  /**
   * Stop the flush timer and send whatever is still queued.
   *
   * Without the final flush, up to one flush interval (60s by default) of
   * telemetry is silently dropped on shutdown. Idempotent: safe to call from
   * an `OfflineBridgeClient.destroy()` that delegates to `super.destroy()`.
   */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    this.flush();
  }
}
