/** Client-side redaction applied before any SDK log call (#1213). */
export const DEFAULT_SENSITIVE_FIELDS = [
  'authorization', 'x-api-key', 'apiKey', 'signature', 'x-webhook-signature',
  'secret', 'password', 'token', 'viewingKey',
] as const;

export type LogValue = unknown;

function redactValue(value: LogValue, fields: ReadonlySet<string>, seen = new WeakSet<object>()): LogValue {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, fields, seen));
  const out: Record<string, LogValue> = {};
  for (const [key, val] of Object.entries(value as Record<string, LogValue>)) {
    out[key] = fields.has(key) || fields.has(key.toLowerCase()) ? '[REDACTED]' : redactValue(val, fields, seen);
  }
  return out;
}

export function redactForLog(value: LogValue, extraFields: readonly string[] = []): LogValue {
  const fields = new Set<string>([...DEFAULT_SENSITIVE_FIELDS, ...extraFields].map((f) => f.toLowerCase()));
  return redactValue(value, fields);
}

/** Logger wrapper that redacts every argument before delegating. */
export function redactingLogger<T extends { debug: (...args: unknown[]) => void }>(logger: T, extra?: readonly string[]): T {
  return { ...logger, debug: (...args: unknown[]) => logger.debug(...args.map((a) => redactForLog(a, extra))) };
}
