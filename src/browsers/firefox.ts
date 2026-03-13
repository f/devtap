import type { BrowserAdapter, BrowserEvent, BrowserName, LogLevel } from '../types.js';

export class FirefoxAdapter implements BrowserAdapter {
  name: BrowserName = 'firefox';
  private port: number;
  private handler: ((event: BrowserEvent) => void) | null = null;
  private ws: WebSocket | null = null;
  private messageId = 0;
  private pendingCallbacks = new Map<number, (data: any) => void>();
  private consoleActor: string | null = null;
  private networkActor: string | null = null;
  private requestTimings = new Map<string, number>();

  constructor(port: number) {
    this.port = port;
  }

  onEvent(handler: (event: BrowserEvent) => void): void {
    this.handler = handler;
  }

  private emit(event: BrowserEvent) {
    if (this.handler) this.handler(event);
  }

  private send(data: Record<string, any>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws) return reject(new Error('Not connected'));
      const id = ++this.messageId;
      const msg = { ...data, id };
      this.pendingCallbacks.set(id, resolve);
      this.ws.send(JSON.stringify(msg));
    });
  }

  async connect(): Promise<void> {
    // Firefox remote debugging uses a raw TCP protocol, not WebSocket by default.
    // For a more robust implementation, we'd use the Marionette or BiDi protocol.
    // Here we attempt to connect via the CDP-compatible interface if available
    // (Firefox Nightly with --remote-debugging-port uses CDP subset).
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`);
      if (res.ok) {
        const targets = await res.json() as Array<{ webSocketDebuggerUrl?: string; type?: string }>;
        const page = targets.find(t => t.type === 'page') || targets[0];
        if (page?.webSocketDebuggerUrl) {
          await this.connectViaCDP(page.webSocketDebuggerUrl);
          return;
        }
      }
    } catch {
      // CDP interface not available
    }

    // Fallback: try to connect via WebSocket on the debugging port directly
    try {
      await this.connectViaRDP();
    } catch (err) {
      throw new Error(
        `Could not connect to Firefox on port ${this.port}. ` +
        `Make sure Firefox is running with: firefox --remote-debugging-port ${this.port}`
      );
    }
  }

  private async connectViaCDP(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let id = 0;

      const send = (method: string, params: Record<string, any> = {}) => {
        const msgId = ++id;
        return new Promise<any>((res) => {
          const handler = (ev: MessageEvent) => {
            const data = JSON.parse(String(ev.data));
            if (data.id === msgId) {
              ws.removeEventListener('message', handler);
              res(data.result);
            }
          };
          ws.addEventListener('message', handler);
          ws.send(JSON.stringify({ id: msgId, method, params }));
        });
      };

      ws.onopen = async () => {
        try {
          await send('Runtime.enable');
          await send('Network.enable');

          ws.addEventListener('message', (ev) => {
            const data = JSON.parse(String(ev.data));
            if (!data.method) return;
            this.handleCDPEvent(data.method, data.params);
          });

          resolve();
        } catch (e) {
          reject(e);
        }
      };

      ws.onerror = (e) => reject(e);
      ws.onclose = () => { this.ws = null; };
    });
  }

  private handleCDPEvent(method: string, params: any): void {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const level = mapConsoleType(params.type);
        const message = params.args
          ?.map((a: any) => a.value ?? a.description ?? a.type)
          .join(' ') || '';
        this.emit({
          type: 'console',
          browser: 'firefox',
          level,
          message,
          timestamp: Date.now(),
        });
        break;
      }
      case 'Runtime.exceptionThrown': {
        this.emit({
          type: 'console',
          browser: 'firefox',
          level: 'error',
          message: params.exceptionDetails?.text || 'Unknown error',
          timestamp: Date.now(),
        });
        break;
      }
      case 'Network.requestWillBeSent': {
        this.requestTimings.set(params.requestId, params.timestamp * 1000);
        this.emit({
          type: 'network-request',
          browser: 'firefox',
          requestId: params.requestId,
          method: params.request.method,
          url: params.request.url,
          headers: params.request.headers || {},
          body: params.request.postData,
          timestamp: Date.now(),
        });
        break;
      }
      case 'Network.responseReceived': {
        const startTime = this.requestTimings.get(params.requestId);
        const timing = startTime != null ? Math.round(params.timestamp * 1000 - startTime) : undefined;
        this.emit({
          type: 'network-response',
          browser: 'firefox',
          requestId: params.requestId,
          status: params.response.status,
          statusText: params.response.statusText || '',
          url: params.response.url,
          headers: params.response.headers || {},
          timing,
          timestamp: Date.now(),
        });
        this.requestTimings.delete(params.requestId);
        break;
      }
    }
  }

  private async connectViaRDP(): Promise<void> {
    // Firefox's native Remote Debugging Protocol (pre-CDP) uses a raw TCP socket.
    // This is a simplified implementation. For production use, consider 'foxdriver'.
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}`);
      this.ws = ws;

      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('Firefox RDP connection failed'));
      ws.onclose = () => { this.ws = null; };
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data));
          if (data.type === 'consoleAPICall' || data.type === 'pageError') {
            this.emit({
              type: 'console',
              browser: 'firefox',
              level: data.level || 'error',
              message: data.message || data.errorMessage || '',
              timestamp: Date.now(),
            });
          }
        } catch {
          // ignore parse errors
        }
      };
    });
  }

  async disconnect(): Promise<void> {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

function mapConsoleType(type: string): LogLevel {
  switch (type) {
    case 'log': return 'log';
    case 'warning': case 'warn': return 'warn';
    case 'error': return 'error';
    case 'info': return 'info';
    case 'debug': return 'debug';
    default: return 'log';
  }
}
