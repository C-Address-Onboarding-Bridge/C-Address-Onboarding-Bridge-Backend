import crypto from 'node:crypto';
import os from 'node:os';
import { makeScrubber } from './scrub';

/**
 * Pluggable error reporting (#1189). Off by default: with no
 * ERROR_REPORTING_DSN the reporter is a no-op and nothing leaves the process.
 *
 * `SentryReporter` speaks Sentry's envelope protocol over `fetch`, so it works
 * with Sentry and with Sentry-compatible servers (GlitchTip, self-hosted
 * Sentry) without pulling in an SDK. Everything sent is scrubbed with the
 * logger's sensitive-field list first.
 */
export interface ErrorContext {
  /** Short labels to group and filter by (route, method, status). */
  tags?: Record<string, string | number | boolean | undefined>;
  /** Anything else useful; scrubbed. */
  extra?: Record<string, unknown>;
  level?: 'fatal' | 'error' | 'warning';
}

export interface ErrorReporter {
  readonly enabled: boolean;
  captureException(err: unknown, context?: ErrorContext): void;
  /** Wait for pending sends (on shutdown). Resolves false on timeout. */
  flush(timeoutMs?: number): Promise<boolean>;
}

export class NoopReporter implements ErrorReporter {
  readonly enabled = false;
  captureException(): void {}
  async flush(): Promise<boolean> {
    return true;
  }
}

export interface ParsedDsn {
  envelopeUrl: string;
  publicKey: string;
  dsn: string;
}

/** `https://<key>@<host>[/<path>]/<projectId>` -> where to POST envelopes. */
export function parseDsn(dsn: string): ParsedDsn {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error('ERROR_REPORTING_DSN is not a valid URL');
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!url.username || !projectId || !/^\d+$/.test(projectId)) {
    throw new Error('ERROR_REPORTING_DSN must look like https://<public key>@<host>/<project id>');
  }
  const prefix = segments.length ? `/${segments.join('/')}` : '';
  return {
    envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
    publicKey: decodeURIComponent(url.username),
    dsn,
  };
}

export interface SentryReporterOptions {
  dsn: string;
  release: string;
  environment: string;
  sensitiveFields: readonly string[];
  /** 0..1; fraction of errors sent. */
  sampleRate?: number;
  serverName?: string;
  fetchImpl?: typeof fetch;
  random?: () => number;
  onSendError?: (err: unknown) => void;
}

interface StackFrame {
  function?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

/** V8 stack -> Sentry frames, oldest first as Sentry expects. */
export function parseStack(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const m = line.match(/^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/);
    if (!m) continue;
    const filename = m[2]!;
    frames.push({
      function: m[1] || '<anonymous>',
      filename,
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: !filename.includes('node_modules') && !filename.startsWith('node:'),
    });
  }
  return frames.reverse();
}

export class SentryReporter implements ErrorReporter {
  readonly enabled = true;
  private readonly target: ParsedDsn;
  private readonly scrubber: ReturnType<typeof makeScrubber>;
  private readonly pending = new Set<Promise<void>>();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: SentryReporterOptions) {
    this.target = parseDsn(opts.dsn);
    this.scrubber = makeScrubber(opts.sensitiveFields);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** The event as it will be sent, already scrubbed. Exposed for tests. */
  buildEvent(err: unknown, context: ErrorContext = {}) {
    const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'Non-Error thrown');
    const { scrub, scrubString } = this.scrubber;
    const tags = Object.fromEntries(
      Object.entries(context.tags ?? {})
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, scrubString(String(v))]),
    );
    const code = (error as NodeJS.ErrnoException).code;
    return {
      event_id: crypto.randomUUID().replace(/-/g, ''),
      timestamp: Date.now() / 1000,
      platform: 'node',
      level: context.level ?? 'error',
      logger: 'bridge-api',
      release: this.opts.release,
      environment: this.opts.environment,
      server_name: this.opts.serverName ?? os.hostname(),
      tags: { ...tags, ...(code ? { error_code: String(code) } : {}) },
      extra: scrub({ ...(context.extra ?? {}), ...(err instanceof Error ? {} : { thrown: err }) }) as Record<string, unknown>,
      exception: {
        values: [
          {
            type: error.name,
            value: scrubString(error.message),
            stacktrace: { frames: parseStack(error.stack) },
          },
        ],
      },
    };
  }

  captureException(err: unknown, context?: ErrorContext): void {
    const rate = this.opts.sampleRate ?? 1;
    if (rate < 1 && (this.opts.random ?? Math.random)() >= rate) return;
    let event;
    try {
      event = this.buildEvent(err, context);
    } catch (buildErr) {
      this.opts.onSendError?.(buildErr);
      return;
    }
    const body = [
      JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString(), dsn: this.target.dsn }),
      JSON.stringify({ type: 'event', content_type: 'application/json' }),
      JSON.stringify(event),
    ].join('\n');
    const send = this.fetchImpl(this.target.envelopeUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-sentry-envelope',
        'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${this.target.publicKey}, sentry_client=bridge-api/${this.opts.release}`,
      },
      body,
    })
      .then((res) => {
        if (!res.ok) throw new Error(`error reporter got HTTP ${res.status}`);
      })
      // Reporting must never take the API down with it.
      .catch((sendErr) => this.opts.onSendError?.(sendErr))
      .finally(() => this.pending.delete(send));
    this.pending.add(send);
  }

  async flush(timeoutMs = 2000): Promise<boolean> {
    if (this.pending.size === 0) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const done = Promise.allSettled([...this.pending]).then(() => true as const);
    const result = await Promise.race([done, timeout]);
    clearTimeout(timer);
    return result;
  }
}

export interface ReporterConfig {
  dsn: string;
  release: string;
  environment: string;
  sensitiveFields: readonly string[];
  sampleRate: number;
}

/** No DSN, no reporting. */
export function createErrorReporter(cfg: ReporterConfig, onSendError?: (err: unknown) => void): ErrorReporter {
  if (!cfg.dsn) return new NoopReporter();
  return new SentryReporter({ ...cfg, onSendError });
}

let current: ErrorReporter = new NoopReporter();

export function getErrorReporter(): ErrorReporter {
  return current;
}

export function setErrorReporter(reporter: ErrorReporter): void {
  current = reporter;
}
