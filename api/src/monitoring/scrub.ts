/**
 * Scrubbing for error reports (#1189). Uses the same LOG_SENSITIVE_FIELDS list
 * as the logger's redaction, so one setting governs both.
 *
 *  - Any object key on the list is replaced with '[REDACTED]', at any depth,
 *    matched case-insensitively and ignoring '-' and '_' (so `x-api-key`,
 *    `X_API_KEY` and `xApiKey`… all match `x-api-key`).
 *  - Strings are searched for secrets that turn up in messages and stacks:
 *    Stellar secret seeds, bearer tokens, `key=value` pairs whose key is on
 *    the list, and email addresses.
 */
export const REDACTED = '[REDACTED]';

const normalize = (key: string): string => key.toLowerCase().replace(/[-_]/g, '');

/** Stellar secret seed: 'S' + 55 base32 characters. */
const STELLAR_SEED = /\bS[A-Z2-7]{55}\b/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function makeScrubber(sensitiveFields: readonly string[]) {
  const keys = new Set(sensitiveFields.map((f) => normalize(f.trim())).filter(Boolean));
  const names = sensitiveFields.map((f) => f.trim()).filter(Boolean).map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // `apiKey=abc`, `"password":"x"`, `token: x`, `?api_key=abc&` in URLs and messages
  const pairs = names.length
    ? new RegExp(`((?:${names.join('|')})["']?\\s*[:=]\\s*["']?)[^\\s"'&,;}]+`, 'gi')
    : null;

  const scrubString = (s: string): string => {
    let out = s.replace(STELLAR_SEED, REDACTED).replace(BEARER, `$1 ${REDACTED}`).replace(EMAIL, REDACTED);
    if (pairs) out = out.replace(pairs, `$1${REDACTED}`);
    return out;
  };

  const scrub = (value: unknown, seen = new WeakSet<object>()): unknown => {
    if (typeof value === 'string') return scrubString(value);
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => scrub(v, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = keys.has(normalize(k)) ? REDACTED : scrub(v, seen);
    }
    return out;
  };

  return { scrub: (value: unknown) => scrub(value), scrubString, isSensitiveKey: (k: string) => keys.has(normalize(k)) };
}
