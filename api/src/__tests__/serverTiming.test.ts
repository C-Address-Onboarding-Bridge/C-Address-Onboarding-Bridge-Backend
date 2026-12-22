// Server-Timing header (#1192).
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createServerTimingMiddleware, formatServerTiming, serverTimingEnabled, timed } from '../observability/serverTiming';

// Server-Timing grammar (W3C): metric *( OWS ";" OWS param ), params dur=<number> | desc=<quoted-string>
const METRIC = /^[a-z]+(;dur=\d+(\.\d+)?)?(;desc="[^"\\]*")?$/;
const parse = (h: string) => h.split(', ').map((m) => m.trim());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function app(enabled: boolean) {
  const a = express().use(createServerTimingMiddleware(enabled));
  a.get('/work', async (_req, res) => {
    await timed('cache', () => sleep(5));
    await timed('cache', () => sleep(5));
    await timed('rpc', async () => {
      await sleep(20);
      return 'ok';
    });
    res.json({ ok: true });
  });
  a.get('/plain', (_req, res) => res.send('hi'));
  a.get('/boom', async (_req, res) => {
    await timed('rpc', () => Promise.reject(new Error('rpc down'))).catch(() => undefined);
    res.status(502).json({ error: 'bad_gateway' });
  });
  return a;
}

describe('Server-Timing', () => {
  it('reports cache, rpc and handler time in the spec format', async () => {
    const res = await request(app(true)).get('/work');
    const metrics = parse(res.headers['server-timing']);
    for (const m of metrics) expect(m).toMatch(METRIC);
    expect(metrics.map((m) => m.split(';')[0])).toEqual(['cache', 'rpc', 'handler']);
    expect(metrics[0]).toMatch(/;desc="2 lookups"$/);
    expect(metrics[1]).toMatch(/;desc="1 call"$/);
    const dur = (m: string) => Number(m.match(/dur=([\d.]+)/)![1]);
    expect(dur(metrics[0]!)).toBeGreaterThanOrEqual(8);
    expect(dur(metrics[1]!)).toBeGreaterThanOrEqual(18);
    expect(dur(metrics[2]!)).toBeGreaterThanOrEqual(dur(metrics[1]!));
  });

  it('only handler when nothing else ran; still emitted on errors', async () => {
    expect(parse((await request(app(true)).get('/plain')).headers['server-timing'])).toEqual([expect.stringMatching(/^handler;dur=\d+\.\d$/)]);
    const boom = await request(app(true)).get('/boom');
    expect(boom.status).toBe(502);
    expect(boom.headers['server-timing']).toMatch(/^rpc;dur=[\d.]+;desc="1 call", handler;dur=/);
  });

  it('contains only fixed metric names: no hosts, URLs or other detail', async () => {
    const h = (await request(app(true)).get('/work')).headers['server-timing'] as string;
    expect(h).not.toMatch(/https?:|\/\/|localhost|\d+\.\d+\.\d+\.\d+|soroban|redis/i);
  });

  it('absent when disabled, and timed() is then a plain call', async () => {
    const res = await request(app(false)).get('/work');
    expect(res.status).toBe(200);
    expect(res.headers['server-timing']).toBeUndefined();
    await expect(timed('rpc', async () => 42)).resolves.toBe(42);
  });

  it('is off by default in production and on elsewhere, with an explicit override', () => {
    expect(serverTimingEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(serverTimingEnabled({ NODE_ENV: 'production', SERVER_TIMING_ENABLED: 'true' })).toBe(true);
    expect(serverTimingEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(serverTimingEnabled({ NODE_ENV: 'staging', SERVER_TIMING_ENABLED: 'false' })).toBe(false);
  });

  it('keeps concurrent requests apart', async () => {
    const a = app(true);
    const [r1, r2] = await Promise.all([request(a).get('/work'), request(a).get('/plain')]);
    expect(r1.headers['server-timing']).toMatch(/^cache;/);
    expect(r2.headers['server-timing']).toMatch(/^handler;/);
  });

  it('formats zero-count-free output deterministically', () => {
    const totals = new Map([['rpc', { ms: 1.234, count: 3 }]] as const);
    expect(formatServerTiming(new Map(totals), 2)).toBe('rpc;dur=1.2;desc="3 calls", handler;dur=2.0');
  });
});
