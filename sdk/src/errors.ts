import type { SupportedLocale, MessageKey, MessageParams } from './i18n/types.js';
import { MESSAGE_CATALOGS, SUPPORTED_LOCALES } from './i18n/index.js';

// ─── Localization ─────────────────────────────────────────────────────────────

/** Translate a message key to a localized string with parameter interpolation. */
export function translate<K extends MessageKey>(
  locale: SupportedLocale | undefined,
  key: K,
  params?: MessageParams[K],
): string {
  const resolvedLocale = locale && SUPPORTED_LOCALES.includes(locale) ? locale : 'en';
  const catalog = MESSAGE_CATALOGS[resolvedLocale];
  let message = catalog[key] ?? MESSAGE_CATALOGS.en[key] ?? key;

  if (params) {
    for (const [param, value] of Object.entries(params)) {
      message = message.replace(new RegExp(`{{${param}}}`, 'g'), String(value));
    }
  }

  return message;
}

// Re-export for public API
export { MESSAGE_CATALOGS, SUPPORTED_LOCALES };
export type { SupportedLocale, MessageKey, MessageParams };

// ─── Base ─────────────────────────────────────────────────────────────────────

export class BridgeError extends Error {
  readonly type: string = 'BridgeError';
  readonly statusCode: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;
  readonly hash: string | undefined;

  constructor(message: string, options?: { statusCode?: number; code?: string; retryable?: boolean; cause?: unknown; hash?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'BridgeError';
    this.statusCode = options?.statusCode;
    this.code = options?.code;
    this.retryable = options?.retryable ?? false;
    this.hash = options?.hash;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  static isRetryable(err: unknown): boolean {
    return err instanceof BridgeError && err.retryable;
  }
}

// ─── HTTP-derived errors ───────────────────────────────────────────────────────

export class AuthError extends BridgeError {
  override readonly type = 'AuthError' as const;

  constructor(message?: string, options?: { statusCode?: 401 | 403; code?: string; cause?: unknown; locale?: SupportedLocale }) {
    const statusCode = options?.statusCode ?? 401;
    const resolvedMessage =
      message ??
      translate(
        options?.locale,
        statusCode === 403 ? 'error.auth.forbidden' : 'error.auth.unauthorized',
      );
    super(resolvedMessage, { statusCode, code: options?.code, retryable: false, cause: options?.cause });
    this.name = 'AuthError';
  }
}

/** Backwards-compatible names used by earlier SDK examples. */
export const AuthenticationError = AuthError;
export const AuthorizationError = AuthError;

export class ValidationError extends BridgeError {
  override readonly type = 'ValidationError' as const;
  readonly fields: Record<string, string> | undefined;

  constructor(message: string, options?: { statusCode?: 400 | 422; code?: string; fields?: Record<string, string>; cause?: unknown; locale?: SupportedLocale; hash?: string }) {
    super(message, { statusCode: options?.statusCode ?? 400, code: options?.code, retryable: false, cause: options?.cause, hash: options?.hash });
    this.name = 'ValidationError';
    this.fields = options?.fields;
  }
}

export class RateLimitError extends BridgeError {
  override readonly type = 'RateLimitError' as const;
  readonly retryAfterMs: number | undefined;

  constructor(message?: string, options?: { retryAfterMs?: number; code?: string; cause?: unknown; locale?: SupportedLocale }) {
    const resolvedMessage =
      message ??
      (options?.retryAfterMs !== undefined
        ? translate(options?.locale, 'error.rate_limit.retry_after', {
            seconds: Math.ceil(options.retryAfterMs / 1000),
          })
        : translate(options?.locale, 'error.rate_limit'));
    super(resolvedMessage, { statusCode: 429, code: options?.code, retryable: true, cause: options?.cause });
    this.name = 'RateLimitError';
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export class ServerError extends BridgeError {
  override readonly type = 'ServerError' as const;

  /**
   * @param options.retryable Override the default retryability. Defaults to
   *   `true` for ordinary 5xx responses. Set to `false` when the server fault
   *   is non-transient — e.g. a malformed success body that would fail on every
   *   retry — so the client does not re-send the request.
   */
  constructor(
    message?: string,
    options?: { statusCode?: number; code?: string; retryable?: boolean; cause?: unknown; locale?: SupportedLocale },
  ) {
    const resolvedMessage = message ?? 'A server error occurred. Please try again later.';
    super(resolvedMessage, {
      statusCode: options?.statusCode ?? 500,
      code: options?.code,
      retryable: options?.retryable ?? true,
      cause: options?.cause,
    });
    this.name = 'ServerError';
  }
}

export class NotFoundError extends BridgeError {
  override readonly type = 'NotFoundError' as const;

  constructor(message?: string, options?: { code?: string; cause?: unknown; locale?: SupportedLocale }) {
    const resolvedMessage = message ?? translate(options?.locale, 'error.not_found');
    super(resolvedMessage, { statusCode: 404, code: options?.code, retryable: false, cause: options?.cause });
    this.name = 'NotFoundError';
  }
}

// ─── Network / transport errors ───────────────────────────────────────────────

export class NetworkError extends BridgeError {
  override readonly type = 'NetworkError' as const;

  constructor(message?: string, options?: { code?: string; cause?: unknown; locale?: SupportedLocale }) {
    const resolvedMessage = message ?? translate(options?.locale, 'error.network');
    super(resolvedMessage, { retryable: true, code: options?.code, cause: options?.cause });
    this.name = 'NetworkError';
  }
}

export class TimeoutError extends BridgeError {
  override readonly type = 'TimeoutError' as const;
  readonly timeoutMs: number;
  readonly operation: string;

  /**
   * @param options.retryable Override the default retryability. Defaults to
   *   `true` so callers building their own retry logic can retry idempotent
   *   requests. The bridge sets this to `false` for non-idempotent requests
   *   (e.g. POSTs without an idempotency key) that must not be re-sent.
   */
  constructor(operation: string, timeoutMs: number, options?: { locale?: SupportedLocale; retryable?: boolean }) {
    super(`Operation "${operation}" timed out after ${timeoutMs} ms.`, { retryable: options?.retryable ?? true });
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
    this.operation = operation;
  }
}

// ─── Offline / queue errors ───────────────────────────────────────────────────

export class OfflineError extends BridgeError {
  override readonly type = 'OfflineError' as const;
  readonly queued: boolean;
  readonly queueEntryId?: string;

  constructor(queued = false, options?: { locale?: SupportedLocale; queueEntryId?: string }) {
    super(
      translate(options?.locale, queued ? 'error.offline.queued' : 'error.offline.not_queued'),
      { retryable: false },
    );
    this.name = 'OfflineError';
    this.queued = queued;
    this.queueEntryId = options?.queueEntryId;
  }
}

export class QueueFullError extends BridgeError {
  override readonly type = 'QueueFullError' as const;
  readonly maxSize: number;

  constructor(maxSize: number, options?: { locale?: SupportedLocale }) {
    super(
      translate(options?.locale, 'error.queue_full', { max: maxSize }),
      { retryable: false },
    );
    this.name = 'QueueFullError';
    this.maxSize = maxSize;
  }
}

// ─── HTTP status mapping ───────────────────────────────────────────────────────

/** A single zod issue as serialized by the API's error handler. */
interface ErrorDetail {
  path?: Array<string | number> | string;
  message?: string;
}

interface ErrorBody {
  /** API error code, e.g. `validation_error`, `expired_api_key`. */
  error?: string;
  /** zod issues for validation failures. */
  details?: ErrorDetail[];
  /** Legacy / alternate fields. */
  message?: string;
  code?: string;
  fields?: Record<string, string>;
  retryAfter?: number;
  hash?: string;
}

/**
 * Parse a `Retry-After` header value into milliseconds.
 *
 * The header may be either a number of seconds (`"2"`, `"0.5"`) or an
 * HTTP-date (`"Wed, 21 Oct 2015 07:28:00 GMT"`). Returns `undefined` when the
 * value is missing or cannot be interpreted.
 */
export function parseRetryAfterHeader(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;

  // Numeric seconds (may be fractional).
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }

  // HTTP-date.
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return undefined;
}

/**
 * Turn the API's zod `details` (`[{ path: ['amount'], message: '…' }]`) into a
 * `{ amount: '…' }` field map. Falls back to a legacy `fields` object.
 * Returns `undefined` when neither carries anything.
 */
function fieldsFromBody(body: ErrorBody): Record<string, string> | undefined {
  if (Array.isArray(body.details) && body.details.length > 0) {
    const fields: Record<string, string> = {};
    for (const detail of body.details) {
      if (!detail || typeof detail !== 'object') continue;
      const path = Array.isArray(detail.path) ? detail.path.join('.') : detail.path;
      const key = path === undefined || path === '' ? '_' : String(path);
      if (fields[key] === undefined) {
        fields[key] = detail.message ?? 'Invalid value';
      }
    }
    if (Object.keys(fields).length > 0) return fields;
  }
  return body.fields && Object.keys(body.fields).length > 0 ? body.fields : undefined;
}

/**
 * Map an HTTP error response to a typed {@link BridgeError}.
 *
 * The API sends `{ error, message }` from routes and
 * `{ error: 'validation_error', details: [...] }` from its validation
 * middleware, so the message, code and field errors are derived from those
 * first and from the legacy `message` / `code` / `fields` keys otherwise.
 *
 * `body.error` is a machine code (`unauthorized`, `validation_error`), so it is
 * always used as the `code`, but only used as the *message* by errors that have
 * no localized default (`ValidationError`, `ServerError`, `BridgeError`).
 * `AuthError`, `NotFoundError` and `RateLimitError` fall back to their
 * localized catalog text when the body has no `message`.
 */
export function parseHttpError(
  status: number,
  body: ErrorBody,
  cause?: unknown,
  locale?: SupportedLocale,
  retryAfterHeader?: string | null,
): BridgeError {
  // A non-JSON or empty error body arrives as `{}`; guard against `null` too.
  body = body && typeof body === 'object' ? body : {};
  /** Human-readable message the API sent, if any. */
  const message = body.message;
  /** `message`, or the API error code when there is no message. */
  const messageOrCode = body.message ?? body.error;
  const code = body.code ?? body.error;
  const fields = fieldsFromBody(body);

  const headerRetryAfterMs = parseRetryAfterHeader(retryAfterHeader);
  const bodyRetryAfterMs = body.retryAfter !== undefined ? body.retryAfter * 1000 : undefined;
  const retryAfterMs = headerRetryAfterMs ?? bodyRetryAfterMs;
  const hash = body.hash;

  switch (status) {
    case 401:
    case 403:
      return new AuthError(message, { statusCode: status, code, cause, locale });
    case 400:
    case 422:
      return new ValidationError(
        message ?? `Validation error: ${code ?? 'invalid request'}.`,
        { statusCode: status, code, fields, cause, locale, hash },
      );
    case 404:
      return new NotFoundError(message, { code, cause, locale });
    case 429:
      return new RateLimitError(message, {
        retryAfterMs,
        code,
        cause,
        locale,
      });
    case 503:
      return new ServerError(messageOrCode ?? 'Service temporarily unavailable. Please try again later.', {
        statusCode: 503,
        code,
        cause,
      });
    default:
      if (status >= 500) {
        return new ServerError(messageOrCode ?? `Server error (${status}).`, {
          statusCode: status,
          code,
          cause,
        });
      }
      return new BridgeError(messageOrCode ?? `Request failed with status ${status}.`, {
        statusCode: status,
        code,
        cause,
      });
  }
}

// ─── Type guard helpers ────────────────────────────────────────────────────────

export function isAuthError(err: unknown): err is AuthError {
  return err instanceof AuthError;
}

export function isValidationError(err: unknown): err is ValidationError {
  return err instanceof ValidationError;
}

export function isRateLimitError(err: unknown): err is RateLimitError {
  return err instanceof RateLimitError;
}

export function isServerError(err: unknown): err is ServerError {
  return err instanceof ServerError;
}

export function isNetworkError(err: unknown): err is NetworkError {
  return err instanceof NetworkError;
}

export function isTimeoutError(err: unknown): err is TimeoutError {
  return err instanceof TimeoutError;
}

export function isNotFoundError(err: unknown): err is NotFoundError {
  return err instanceof NotFoundError;
}

export function isBridgeError(err: unknown): err is BridgeError {
  return err instanceof BridgeError;
}
