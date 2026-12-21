// Pluggable error reporting (#1189): off by default, scrubbed, tagged.
import { describe, expect, it, vi } from 'vitest';
import {
  NoopReporter,
  SentryReporter,
  createErrorReporter,
  parseDsn,
  parseStack,
} from '../monitoring/errorReporter';
import { REDACTED, makeScrubber } from '../monitoring/scrub';

// The default LOG_SENSITIVE_FIELDS list from config.ts.
const FIELDS = 'apiKey,api_key,secret,secretKey,password,token,walletAddress,email,privateKey,mnemonic,authorization,x-api-key'.split(',');
const SEED = 'SB3KJTOM5R4CNNQDXTFG2MUQGKCZ3L6RTU2VXLCYDEVXRG6UGHZHFMYH';
const DSN = 'https://abc123@errors.example.test/42';

function reporter(overrides: Partial<ConstructorParameters<typeof SentryReporter>[0]> = {}) {
  const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
  const r = new SentryReporter({
    dsn: DSN,
    release: '1.4.0+3f2a9c1',
    environment: 'staging',
    sensitiveFields: FIELDS,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    serverName: 'api-1',
    ...overrides,
  });
  return { r, fetchImpl };
}

describe('off by default', () => {
  it('no DSN gives a no-op reporter that never calls the network', async () => {
    const r = createErrorReporter({ dsn: '', release: 'x', environment: 'test', sensitiveFields: FIELDS, sampleRate: 1 });
    expect(r).toBeInstanceOf(NoopReporter);
    expect(r.enabled).toBe(false);
    const spy = vi.spyOn(globalThis, 'fetch');
    r.captureException(new Error('boom'));
    expect(await r.flush()).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('a DSN turns it on', () => {
    expect(createErrorReporter({ dsn: DSN, release: 'x', environment: 'test', sensitiveFields: FIELDS, sampleRate: 1 }).enabled).toBe(true);
  });
});

describe('scrubbing', () => {
  const { scrub, scrubString } = makeScrubber(FIELDS);

  it('redacts listed keys at any depth, ignoring case, dashes and underscores', () => {
    expect(
      scrub({
        headers: { Authorization: 'Bearer xyz', 'X-API-KEY': 'k1', accept: 'json' },
        body: { destination: 'CABC', password: 'hunter2', nested: [{ api_key: 'k2', privateKey: 'p', ok: 1 }] },
        user: { EMAIL: 'a@b.co', walletAddress: 'GABC' },
      }),
    ).toEqual({
      headers: { Authorization: REDACTED, 'X-API-KEY': REDACTED, accept: 'json' },
      body: { destination: 'CABC', password: REDACTED, nested: [{ api_key: REDACTED, privateKey: REDACTED, ok: 1 }] },
      user: { EMAIL: REDACTED, walletAddress: REDACTED },
    });
  });

  it('redacts secrets inside strings', () => {
    const s = scrubString(`signing with ${SEED} failed for ops@example.com, Authorization: Bearer abc.def.ghi, url=/x?apiKey=k123&page=2`);
    expect(s).not.toContain(SEED);
    expect(s).not.toContain('ops@example.com');
    expect(s).not.toContain('abc.def.ghi');
    expect(s).not.toContain('k123');
    expect(s).toContain('page=2');
  });

  it('copes with cycles', () => {
    const a: Record<string, unknown> = { token: 't' };
    a.self = a;
    expect(scrub(a)).toEqual({ token: REDACTED, self: '[Circular]' });
  });

  it('honours a custom field list (the LOG_SENSITIVE_FIELDS setting)', () => {
    expect(makeScrubber(['ssn']).scrub({ ssn: '1', password: 'kept' })).toEqual({ ssn: REDACTED, password: 'kept' });
  });

  it('nothing sensitive reaches the wire', async () => {
    const { r, fetchImpl } = reporter();
    const err = new Error(`could not decrypt ${SEED} for user ops@example.com`);
    r.captureException(err, {
      tags: { route: '/api/v1/fund', method: 'POST' },
      extra: { body: { amount: '10', secretKey: SEED }, headers: { 'x-api-key': 'live_key_123' } },
    });
    await r.flush();
    const body = String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body);
    for (const secret of [SEED, 'ops@example.com', 'live_key_123']) expect(body).not.toContain(secret);
    expect(body).toContain('"amount":"10"');
  });
});

describe('release and environment tags', () => {
  it('every event carries release, environment and server name', () => {
    const { r } = reporter();
    const ev = r.buildEvent(new Error('x'), { tags: { route: '/api/v1/fund', status: 500 } });
    expect(ev.release).toBe('1.4.0+3f2a9c1');
    expect(ev.environment).toBe('staging');
    expect(ev.server_name).toBe('api-1');
    expect(ev.tags).toEqual({ route: '/api/v1/fund', status: '500' });
    expect(ev.exception.values[0]!.type).toBe('Error');
  });

  it('sends a Sentry envelope to the DSN project with the auth header', async () => {
    const { r, fetchImpl } = reporter();
    r.captureException(Object.assign(new Error('db down'), { code: 'ECONNREFUSED' }));
    await r.flush();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('https://errors.example.test/api/42/envelope/');
    expect(init.headers['x-sentry-auth']).toBe('Sentry sentry_version=7, sentry_key=abc123, sentry_client=bridge-api/1.4.0+3f2a9c1');
    const [header, item, event] = String(init.body).split('\n').map((l) => JSON.parse(l));
    expect(header.dsn).toBe(DSN);
    expect(item.type).toBe('event');
    expect(event.event_id).toBe(header.event_id);
    expect(event.tags.error_code).toBe('ECONNREFUSED');
  });
});

describe('robustness', () => {
  it('a failing transport is reported to the callback, never thrown', async () => {
    const onSendError = vi.fn();
    const { r } = reporter({ fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch, onSendError });
    expect(() => r.captureException(new Error('x'))).not.toThrow();
    await r.flush();
    expect(onSendError).toHaveBeenCalledOnce();
  });

  it('samples', async () => {
    const { r, fetchImpl } = reporter({ sampleRate: 0.25, random: () => 0.5 });
    r.captureException(new Error('dropped'));
    await r.flush();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('flush times out instead of hanging shutdown', async () => {
    const { r } = reporter({ fetchImpl: (() => new Promise(() => {})) as unknown as typeof fetch });
    r.captureException(new Error('x'));
    expect(await r.flush(20)).toBe(false);
  });

  it('parses DSNs, with and without a path prefix', () => {
    expect(parseDsn('https://k@o1.ingest.sentry.io/123').envelopeUrl).toBe('https://o1.ingest.sentry.io/api/123/envelope/');
    expect(parseDsn('https://k@glitchtip.example.test/errors/7').envelopeUrl).toBe('https://glitchtip.example.test/errors/api/7/envelope/');
    expect(() => parseDsn('https://errors.example.test/42')).toThrow(/public key/);
    expect(() => parseDsn('nope')).toThrow(/valid URL/);
  });

  it('turns V8 stacks into frames, oldest first, marking app code', () => {
    const frames = parseStack('Error: x\n    at inner (/app/dist/a.js:1:2)\n    at /app/node_modules/express/x.js:3:4\n    at node:internal/y:5:6');
    expect(frames.map((f) => [f.function, f.in_app])).toEqual([
      ['<anonymous>', false],
      ['<anonymous>', false],
      ['inner', true],
    ]);
  });
});

describe('errorHandler integration', () => {
  it('reports unexpected 5xx errors with the route pattern, never client errors', async () => {
    const { setErrorReporter } = await import('../monitoring/errorReporter');
    const { errorHandler, AppError } = await import('../middleware/error');
    const captured: Array<{ err: unknown; tags?: Record<string, unknown> }> = [];
    setErrorReporter({ enabled: true, captureException: (err, ctx) => captured.push({ err, tags: ctx?.tags }), flush: async () => true });
    const res = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
    const req = { method: 'POST', baseUrl: '/api/v1/fund', route: { path: '/batch' }, originalUrl: '/api/v1/fund/batch?x=GABC' };

    errorHandler(new Error('db exploded'), req as never, res() as never, vi.fn());
    errorHandler(new AppError(404, 'not_found'), req as never, res() as never, vi.fn());
    errorHandler(Object.assign(new Error('bad json'), { status: 400, type: 'entity.parse.failed' }), req as never, res() as never, vi.fn());

    expect(captured).toHaveLength(1);
    expect(captured[0]!.tags).toEqual({ method: 'POST', route: '/api/v1/fund/batch', status: 500 });
    setErrorReporter(new NoopReporter());
  });
});
