import CDP, { type Client } from 'chrome-remote-interface';
import type { BrowserAdapter, BrowserEvent, BrowserName, LogLevel } from '../types.js';

export class ChromeAdapter implements BrowserAdapter {
  name: BrowserName;
  private port: number;
  private client: Client | null = null;
  private handler: ((event: BrowserEvent) => void) | null = null;
  private requestTimings = new Map<string, number>();
  private requestUrls = new Map<string, string>();

  constructor(port: number, name: BrowserName = 'chrome') {
    this.port = port;
    this.name = name;
  }

  onEvent(handler: (event: BrowserEvent) => void): void {
    this.handler = handler;
  }

  private emit(event: BrowserEvent) {
    if (this.handler) this.handler(event);
  }

  async connect(): Promise<void> {
    this.client = await CDP({ port: this.port });

    const { Network, Runtime, Page, Log, Console } = this.client;

    // Enable domains
    await Promise.all([
      Network.enable({}),
      Runtime.enable(),
      Page.enable(),
      Log.enable(),
      Console.enable(),
    ]);

    // Console events
    Runtime.on('consoleAPICalled', async (params: any) => {
      const level = mapConsoleType(params.type);
      const parts: string[] = [];

      for (const arg of params.args) {
        parts.push(await resolveArg(Runtime, arg));
      }

      let message = parts.join(' ');

      // Format console.table as a markdown table
      if (params.type === 'table' && params.args.length > 0 && params.args[0].objectId) {
        const table = tryParseTable(parts[0]);
        if (table) message = table;
      }

      this.emit({
        type: 'console',
        browser: this.name,
        level,
        message,
        timestamp: Date.now(),
      });
    });

    Runtime.on('exceptionThrown', (params: any) => {
      const text = params.exceptionDetails.text || 'Unknown error';
      const desc = params.exceptionDetails.exception?.description || '';
      this.emit({
        type: 'console',
        browser: this.name,
        level: 'error',
        message: desc || text,
        timestamp: Date.now(),
      });
    });

    // Log domain — captures browser-level entries including JS errors
    Log.on('entryAdded', (params: any) => {
      const entry = params.entry;
      this.emit({
        type: 'console',
        browser: this.name,
        level: mapLogLevel(entry.level),
        message: entry.text + (entry.url ? ` (${entry.url})` : ''),
        timestamp: Date.now(),
      });
    });

    // Console domain (legacy but captures DevTools console evaluation errors)
    Console.on('messageAdded', (params: any) => {
      const msg = params.message;
      this.emit({
        type: 'console',
        browser: this.name,
        level: mapLogLevel(msg.level),
        message: msg.text,
        timestamp: Date.now(),
      });
    });

    // Network events
    Network.on('requestWillBeSent', (params: any) => {
      this.requestTimings.set(params.requestId, params.timestamp * 1000);
      this.requestUrls.set(params.requestId, params.request.url);

      this.emit({
        type: 'network-request',
        browser: this.name,
        requestId: params.requestId,
        method: params.request.method,
        url: params.request.url,
        headers: params.request.headers as Record<string, string>,
        body: params.request.postData,
        timestamp: Date.now(),
      });
    });

    Network.on('responseReceived', async (params: any) => {
      const startTime = this.requestTimings.get(params.requestId);
      const timing = startTime != null ? Math.round(params.timestamp * 1000 - startTime) : undefined;

      let body: string | undefined;
      try {
        const result = await Network.getResponseBody({ requestId: params.requestId });
        body = result.body;
        if (body && body.length > 2000) {
          body = body.slice(0, 2000) + '... [truncated]';
        }
      } catch {
        // Response body may not be available
      }

      this.emit({
        type: 'network-response',
        browser: this.name,
        requestId: params.requestId,
        status: params.response.status,
        statusText: params.response.statusText,
        url: params.response.url,
        headers: params.response.headers as Record<string, string>,
        body,
        timing,
        timestamp: Date.now(),
      });

      this.requestTimings.delete(params.requestId);
      this.requestUrls.delete(params.requestId);
    });
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}

function mapConsoleType(type: string): LogLevel {
  switch (type) {
    case 'log': return 'log';
    case 'warning': return 'warn';
    case 'error': return 'error';
    case 'info': return 'info';
    case 'debug': return 'debug';
    default: return 'log';
  }
}

async function resolveArg(Runtime: any, arg: any): Promise<string> {
  // Primitives — resolve immediately
  if (arg.type === 'string') return arg.value;
  if (arg.type === 'number' || arg.type === 'boolean') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.subtype === 'null') return 'null';

  // Objects with an objectId — ask Chrome to JSON.stringify for us
  if (arg.objectId) {
    try {
      const { result, exceptionDetails } = await Runtime.callFunctionOn({
        objectId: arg.objectId,
        functionDeclaration: 'function() { try { return JSON.stringify(this, null, 2); } catch(e) { return String(this); } }',
        returnByValue: true,
      });
      if (!exceptionDetails && result?.value) {
        return result.value;
      }
    } catch {
      // fall through to preview-based formatting
    }
  }

  // Fallback to preview-based formatting
  return formatRemoteObject(arg);
}

function formatRemoteObject(arg: any): string {
  // Primitives
  if (arg.type === 'string') return arg.value;
  if (arg.type === 'number' || arg.type === 'boolean') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.type === 'symbol') return arg.description || 'Symbol()';
  if (arg.subtype === 'null') return 'null';

  // Objects with a preview (arrays, objects, maps, sets, etc.)
  if (arg.preview) {
    return formatObjectPreview(arg.preview);
  }

  // Fallback: description or value
  if (arg.value !== undefined) return JSON.stringify(arg.value);
  if (arg.description) return arg.description;
  return arg.type;
}

function formatObjectPreview(preview: any): string {
  if (!preview.properties) return preview.description || '{}';

  const isArray = preview.subtype === 'array';
  const parts = preview.properties.map((prop: any) => {
    const val = formatPreviewValue(prop);
    return isArray ? val : `${prop.name}: ${val}`;
  });

  if (preview.overflow) parts.push('…');

  if (isArray) return `[${parts.join(', ')}]`;
  return `{ ${parts.join(', ')} }`;
}

function formatPreviewValue(prop: any): string {
  if (prop.type === 'string') return `"${prop.value}"`;
  if (prop.type === 'number' || prop.type === 'boolean') return prop.value;
  if (prop.type === 'undefined') return 'undefined';
  if (prop.subtype === 'null') return 'null';
  if (prop.type === 'object') {
    if (prop.valuePreview) return formatObjectPreview(prop.valuePreview);
    return prop.value || prop.description || '{…}';
  }
  return prop.value ?? prop.description ?? prop.type;
}

function tryParseTable(jsonStr: string): string | null {
  try {
    const data = JSON.parse(jsonStr);

    // Handle array of objects
    if (Array.isArray(data) && data.length > 0 && typeof data[0] === 'object' && data[0] !== null) {
      const keys = [...new Set(data.flatMap((row: any) => Object.keys(row)))];
      const widths = keys.map(k => Math.max(
        k.length,
        ...data.map((row: any) => String(row[k] ?? '').length),
      ));

      const header = '| (i) | ' + keys.map((k, i) => k.padEnd(widths[i])).join(' | ') + ' |';
      const sep = '|-----|' + keys.map((_, i) => '-'.repeat(widths[i] + 2)).join('|') + '|';
      const rows = data.map((row: any, idx: number) =>
        `| ${String(idx).padEnd(3)} | ` + keys.map((k, i) => String(row[k] ?? '').padEnd(widths[i])).join(' | ') + ' |'
      );

      return '\n' + [header, sep, ...rows].join('\n');
    }

    // Handle plain object (key-value)
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const entries = Object.entries(data);
      const keyWidth = Math.max(5, ...entries.map(([k]) => k.length));
      const valWidth = Math.max(5, ...entries.map(([, v]) => String(v).length));

      const header = `| ${'Key'.padEnd(keyWidth)} | ${'Value'.padEnd(valWidth)} |`;
      const sep = `|${'-'.repeat(keyWidth + 2)}|${'-'.repeat(valWidth + 2)}|`;
      const rows = entries.map(([k, v]) =>
        `| ${k.padEnd(keyWidth)} | ${String(v).padEnd(valWidth)} |`
      );

      return '\n' + [header, sep, ...rows].join('\n');
    }

    return null;
  } catch {
    return null;
  }
}

function mapLogLevel(level: string): LogLevel {
  switch (level) {
    case 'verbose': return 'verbose';
    case 'info': return 'info';
    case 'warning': return 'warn';
    case 'error': return 'error';
    case 'debug': return 'debug';
    default: return 'log';
  }
}
