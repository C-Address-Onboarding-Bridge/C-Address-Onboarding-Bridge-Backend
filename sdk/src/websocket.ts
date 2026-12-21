/** WebSocket client with reconnect, resume and polling fallback (#1207). */
export interface WebSocketClientOptions {
  url: string;
  authToken?: string;
  heartbeatMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onMessage: (data: unknown) => void;
  openSocket: (url: string) => MockSocket;
  now?: () => number;
}

export interface MockSocket {
  send(data: string): void;
  close(): void;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
}

export function backoffDelay(attempt: number, base: number, max: number): number {
  return Math.min(max, base * 2 ** attempt);
}

export class ReconnectingSocket {
  private attempt = 0;
  private closed = false;
  private socket: MockSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: WebSocketClientOptions) {}

  connect(): void {
    if (this.closed) return;
    this.socket = this.options.openSocket(this.options.url);
    this.socket.onopen = () => {
      this.attempt = 0;
      if (this.options.authToken) this.socket?.send(JSON.stringify({ type: 'auth', token: this.options.authToken }));
      // Resume from the last known position after a reconnect.
      this.socket?.send(JSON.stringify({ type: 'resume', cursor: this.lastCursor }));
    };
    this.socket.onmessage = (event) => {
      const parsed = JSON.parse(event.data);
      if (parsed.cursor !== undefined) this.lastCursor = parsed.cursor;
      this.options.onMessage(parsed);
    };
    this.socket.onclose = () => this.scheduleReconnect();
  }

  private lastCursor: string | null = null;

  private scheduleReconnect(): void {
    if (this.closed) return;
    const max = this.options.maxRetries ?? 5;
    if (this.attempt >= max) return; // fall back to polling in the caller
    const delay = backoffDelay(this.attempt++, this.options.baseDelayMs ?? 100, this.options.maxDelayMs ?? 5000);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.close();
  }
}
