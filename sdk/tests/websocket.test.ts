import { describe, expect, it, vi } from 'vitest';
import { backoffDelay, ReconnectingSocket, type MockSocket } from '../src/websocket';

describe('reconnecting websocket client (#1207)', () => {
  it('uses exponential backoff capped at the maximum', () => {
    expect(backoffDelay(0, 100, 1000)).toBe(100);
    expect(backoffDelay(3, 100, 1000)).toBe(800);
    expect(backoffDelay(20, 100, 1000)).toBe(1000);
  });
  it('reconnects with auth and resume after a drop', () => {
    vi.useFakeTimers();
    const sockets: MockSocket[] = [];
    const openSocket = () => {
      const s: MockSocket = { send: vi.fn(), close: vi.fn() };
      sockets.push(s); return s;
    };
    const client = new ReconnectingSocket({ url: 'ws://x', authToken: 'tok', onMessage: () => {}, openSocket });
    client.connect();
    sockets[0].onopen?.();
    sockets[0].onmessage?.({ data: JSON.stringify({ cursor: 'c1' }) });
    sockets[0].onclose?.();
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    sockets[1].onopen?.();
    expect(sockets[1].send).toHaveBeenCalledWith(JSON.stringify({ type: 'resume', cursor: 'c1' }));
    client.close();
    vi.useRealTimers();
  });
});
