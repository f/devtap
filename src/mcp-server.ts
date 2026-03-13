import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page, type BrowserType } from 'playwright-core';
import { execSync } from 'node:child_process';
import { type BrowserName, type BrowserEngine, type BrowserEvent, type ConsoleEvent, type NetworkRequestEvent, type NetworkResponseEvent, BROWSER_ENGINE, ALL_BROWSER_NAMES } from './types.js';
import { BROWSER_META, getExecutablePath } from './browsers/detector.js';
import { redactHeaders, redactBody } from './redactor.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_BUFFER = 500;

const ENGINE_TO_PLAYWRIGHT: Record<BrowserEngine, BrowserType> = {
  chromium,
  firefox,
  webkit,
};

// ─── Session Management ───────────────────────────────────────────────────────

interface Session {
  id: string;
  browserName: BrowserName;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  consoleLogs: ConsoleEvent[];
  networkLogs: (NetworkRequestEvent | NetworkResponseEvent)[];
  url: string;
}

const sessions = new Map<string, Session>();
let sessionCounter = 0;

function log(msg: string) {
  process.stderr.write(`[console-read-mcp] ${msg}\n`);
}

// ─── Browser Lifecycle Helpers ────────────────────────────────────────────────

async function launchBrowser(browserName: BrowserName, url: string, headless: boolean): Promise<Session> {
  const engine = BROWSER_ENGINE[browserName];
  const pwEngine = ENGINE_TO_PLAYWRIGHT[engine];
  if (!pwEngine) throw new Error(`Unsupported browser: ${browserName}`);

  const launchOpts: any = { headless };

  // Chromium channel support
  const meta = BROWSER_META[browserName];
  if (engine === 'chromium' && meta.playwrightChannel) {
    launchOpts.channel = meta.playwrightChannel;
  }

  // Only set executablePath for Chromium without a channel
  if (!launchOpts.channel && engine === 'chromium') {
    const execPath = getExecutablePath(browserName);
    if (execPath) launchOpts.executablePath = execPath;
  }

  // Minimize window
  if (!headless) {
    if (engine === 'chromium') {
      launchOpts.args = ['--start-minimized'];
    } else if (engine === 'firefox') {
      launchOpts.args = ['-width', '1', '-height', '1'];
    }
  }

  let browser: Browser;
  try {
    browser = await pwEngine.launch(launchOpts);
  } catch (err: any) {
    if (err?.message?.includes('Executable doesn\'t exist') || err?.message?.includes('browserType.launch')) {
      const engineName = engine === 'chromium' ? 'chromium' : engine === 'firefox' ? 'firefox' : 'webkit';
      log(`Installing Playwright ${engineName}...`);
      execSync(`npx playwright install ${engineName}`, { stdio: 'pipe' });
      browser = await pwEngine.launch(launchOpts);
    } else {
      throw err;
    }
  }

  const context = await browser.newContext();
  const page = await context.newPage();

  const id = `session-${++sessionCounter}`;
  const session: Session = {
    id,
    browserName,
    browser,
    context,
    page,
    consoleLogs: [],
    networkLogs: [],
    url,
  };

  attachPageListeners(session, page);
  sessions.set(id, session);

  await page.goto(url, { waitUntil: 'domcontentloaded' });

  // Also capture events from new pages/tabs
  context.on('page', (newPage: Page) => {
    attachPageListeners(session, newPage);
  });

  log(`Session ${id} opened: ${browserName} → ${url}`);
  return session;
}

function attachPageListeners(session: Session, page: Page) {
  page.on('console', async (msg) => {
    let message: string;
    try {
      const resolved = await Promise.all(
        msg.args().map(async (arg) => {
          try {
            const val = await arg.jsonValue();
            return typeof val === 'object' && val !== null
              ? JSON.stringify(val, null, 2)
              : String(val);
          } catch {
            return msg.text();
          }
        })
      );
      message = resolved.join(' ');
    } catch {
      message = msg.text();
    }

    const event: ConsoleEvent = {
      type: 'console',
      browser: session.browserName,
      level: mapLevel(msg.type()),
      message,
      timestamp: Date.now(),
    };
    session.consoleLogs.push(event);
    if (session.consoleLogs.length > MAX_BUFFER) session.consoleLogs.shift();
  });

  page.on('pageerror', (err) => {
    const event: ConsoleEvent = {
      type: 'console',
      browser: session.browserName,
      level: 'error',
      message: err.message,
      timestamp: Date.now(),
    };
    session.consoleLogs.push(event);
    if (session.consoleLogs.length > MAX_BUFFER) session.consoleLogs.shift();
  });

  page.on('request', (request) => {
    const event: NetworkRequestEvent = {
      type: 'network-request',
      browser: session.browserName,
      requestId: request.url() + '-' + Date.now(),
      method: request.method(),
      url: request.url(),
      headers: request.headers(),
      body: request.postData() || undefined,
      timestamp: Date.now(),
    };
    session.networkLogs.push(event);
    if (session.networkLogs.length > MAX_BUFFER) session.networkLogs.shift();
  });

  page.on('response', async (response) => {
    const request = response.request();
    const timing = request.timing();
    const duration = timing.responseEnd > 0 ? Math.round(timing.responseEnd - timing.startTime) : undefined;

    let headers: Record<string, string> = {};
    try { headers = await response.allHeaders(); } catch {}

    let body: string | undefined;
    try {
      const ct = headers['content-type'] || '';
      if (ct.includes('text') || ct.includes('json') || ct.includes('javascript') || ct.includes('xml')) {
        const buf = await response.body();
        const text = buf.toString('utf-8');
        body = text.length > 2000 ? text.slice(0, 2000) + '... [truncated]' : text;
      }
    } catch {}

    const event: NetworkResponseEvent = {
      type: 'network-response',
      browser: session.browserName,
      requestId: request.url() + '-response',
      status: response.status(),
      statusText: response.statusText(),
      url: response.url(),
      headers,
      body,
      timing: duration,
      timestamp: Date.now(),
    };
    session.networkLogs.push(event);
    if (session.networkLogs.length > MAX_BUFFER) session.networkLogs.shift();
  });
}

function mapLevel(type: string): ConsoleEvent['level'] {
  switch (type) {
    case 'log': case 'table': return 'log';
    case 'warning': return 'warn';
    case 'error': return 'error';
    case 'info': return 'info';
    case 'debug': return 'debug';
    default: return 'log';
  }
}

function getSession(sessionId: string): Session {
  const s = sessions.get(sessionId);
  if (!s) throw new Error(`Session not found: ${sessionId}. Use list_sessions to see active sessions.`);
  return s;
}

// ─── Format helpers ───────────────────────────────────────────────────────────

function formatConsoleLog(e: ConsoleEvent, redact: boolean): string {
  const msg = redactBody(e.message, redact) ?? e.message;
  return `[${e.level}] ${msg}`;
}

function formatNetworkLog(e: NetworkRequestEvent | NetworkResponseEvent, redact: boolean): string {
  if (e.type === 'network-request') {
    const hdrs = redactHeaders(e.headers, redact);
    const hdrStr = Object.entries(hdrs).filter(([,v]) => v).map(([k,v]) => `  ${k}: ${v}`).join('\n');
    let s = `→ ${e.method} ${e.url}`;
    if (hdrStr) s += `\n${hdrStr}`;
    if (e.body) s += `\n  Body: ${redactBody(e.body, redact)}`;
    return s;
  } else {
    const hdrs = redactHeaders(e.headers, redact);
    const hdrStr = Object.entries(hdrs).filter(([,v]) => v).map(([k,v]) => `  ${k}: ${v}`).join('\n');
    let s = `← ${e.status} ${e.statusText} ${e.url}`;
    if (e.timing != null) s += ` (${e.timing}ms)`;
    if (hdrStr) s += `\n${hdrStr}`;
    if (e.body) s += `\n  Body: ${redactBody(e.body, redact)}`;
    return s;
  }
}

// ─── MCP Server Setup ─────────────────────────────────────────────────────────

export async function startMcpServer() {
  const server = new McpServer({
    name: 'console-read',
    version: '0.1.0',
  });

  // ── list_browsers ─────────────────────────────────────────────────────────
  server.tool(
    'list_browsers',
    'List browser engines available for launching. Returns browser names that can be used with open_browser.',
    {},
    async () => {
      const available = ALL_BROWSER_NAMES.map(name => {
        const engine = BROWSER_ENGINE[name];
        return `${name} (${engine})`;
      });
      return { content: [{ type: 'text', text: `Available browsers:\n${available.join('\n')}\n\nUse open_browser with any of these names. Chromium-based browsers use system installs; Firefox/WebKit use Playwright engines.` }] };
    }
  );

  // ── list_sessions ─────────────────────────────────────────────────────────
  server.tool(
    'list_sessions',
    'List all active browser sessions with their IDs, browser names, and current URLs.',
    {},
    async () => {
      if (sessions.size === 0) {
        return { content: [{ type: 'text', text: 'No active sessions. Use open_browser to start one.' }] };
      }
      const lines = [...sessions.values()].map(s =>
        `${s.id}: ${s.browserName} → ${s.page.url()} (console: ${s.consoleLogs.length}, network: ${s.networkLogs.length})`
      );
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );

  // ── open_browser ──────────────────────────────────────────────────────────
  server.tool(
    'open_browser',
    'Launch a browser and navigate to a URL. Returns a session ID for subsequent tool calls. Console and network events are automatically captured.',
    {
      url: z.string().describe('URL to navigate to'),
      browser: z.string().default('chrome').describe('Browser name (e.g. chrome, firefox, safari, zen, edge, brave, webkit)'),
      headless: z.boolean().default(true).describe('Run in headless mode (default: true)'),
    },
    async ({ url, browser, headless }) => {
      const browserName = browser as BrowserName;
      if (!BROWSER_ENGINE[browserName]) {
        return { content: [{ type: 'text', text: `Unknown browser: ${browser}. Use list_browsers to see available options.` }], isError: true };
      }
      try {
        const session = await launchBrowser(browserName, url, headless);
        // Wait a moment for initial page load events
        await new Promise(r => setTimeout(r, 1500));
        return { content: [{ type: 'text', text: `Browser opened.\nSession: ${session.id}\nBrowser: ${session.browserName}\nURL: ${session.page.url()}\nConsole logs captured: ${session.consoleLogs.length}\nNetwork events captured: ${session.networkLogs.length}` }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Failed to open browser: ${err.message}` }], isError: true };
      }
    }
  );

  // ── get_console_logs ──────────────────────────────────────────────────────
  server.tool(
    'get_console_logs',
    'Get captured console logs from a browser session. Returns buffered console.log, console.error, console.warn, etc. messages.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      level: z.string().optional().describe('Filter by log level: log, warn, error, info, debug'),
      clear: z.boolean().default(false).describe('Clear the log buffer after reading'),
      last: z.number().optional().describe('Return only the last N entries'),
    },
    async ({ session_id, level, clear, last }) => {
      try {
        const session = getSession(session_id);
        let logs = session.consoleLogs;
        if (level) logs = logs.filter(e => e.level === level);
        if (last) logs = logs.slice(-last);

        const text = logs.length === 0
          ? 'No console logs captured.'
          : logs.map(e => formatConsoleLog(e, true)).join('\n');

        if (clear) session.consoleLogs = [];

        return { content: [{ type: 'text', text }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: err.message }], isError: true };
      }
    }
  );

  // ── get_network_logs ──────────────────────────────────────────────────────
  server.tool(
    'get_network_logs',
    'Get captured network requests and responses from a browser session. Shows HTTP methods, URLs, status codes, headers, and response bodies.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      url_filter: z.string().optional().describe('Filter by URL substring'),
      clear: z.boolean().default(false).describe('Clear the network buffer after reading'),
      last: z.number().optional().describe('Return only the last N entries'),
    },
    async ({ session_id, url_filter, clear, last }) => {
      try {
        const session = getSession(session_id);
        let logs = session.networkLogs;
        if (url_filter) logs = logs.filter(e => e.url.includes(url_filter));
        if (last) logs = logs.slice(-last);

        const text = logs.length === 0
          ? 'No network events captured.'
          : logs.map(e => formatNetworkLog(e, true)).join('\n\n');

        if (clear) session.networkLogs = [];

        return { content: [{ type: 'text', text }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: err.message }], isError: true };
      }
    }
  );

  // ── execute_js ────────────────────────────────────────────────────────────
  server.tool(
    'execute_js',
    'Execute JavaScript code in the browser page and return the result. The code runs in the page context with access to document, window, etc.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      code: z.string().describe('JavaScript code to execute in the page'),
    },
    async ({ session_id, code }) => {
      try {
        const session = getSession(session_id);
        const result = await session.page.evaluate(code);
        const text = result === undefined ? 'undefined' :
                     result === null ? 'null' :
                     typeof result === 'object' ? JSON.stringify(result, null, 2) :
                     String(result);
        return { content: [{ type: 'text', text }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Execution error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── navigate ──────────────────────────────────────────────────────────────
  server.tool(
    'navigate',
    'Navigate the browser to a new URL.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      url: z.string().describe('URL to navigate to'),
      wait_until: z.enum(['load', 'domcontentloaded', 'networkidle']).default('domcontentloaded').describe('Wait condition'),
    },
    async ({ session_id, url, wait_until }) => {
      try {
        const session = getSession(session_id);
        await session.page.goto(url, { waitUntil: wait_until });
        session.url = url;
        // Wait for events to settle
        await new Promise(r => setTimeout(r, 1000));
        return { content: [{ type: 'text', text: `Navigated to: ${session.page.url()}\nConsole logs: ${session.consoleLogs.length}\nNetwork events: ${session.networkLogs.length}` }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Navigation error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── screenshot ────────────────────────────────────────────────────────────
  server.tool(
    'screenshot',
    'Take a screenshot of the current browser page. Returns the screenshot as a base64-encoded PNG image.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      full_page: z.boolean().default(false).describe('Capture the full scrollable page'),
    },
    async ({ session_id, full_page }) => {
      try {
        const session = getSession(session_id);
        const buffer = await session.page.screenshot({ fullPage: full_page, type: 'png' });
        return {
          content: [{
            type: 'image',
            data: buffer.toString('base64'),
            mimeType: 'image/png',
          }],
        };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Screenshot error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── click ─────────────────────────────────────────────────────────────────
  server.tool(
    'click',
    'Click an element on the page matching a CSS selector.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      selector: z.string().describe('CSS selector of the element to click'),
    },
    async ({ session_id, selector }) => {
      try {
        const session = getSession(session_id);
        await session.page.click(selector, { timeout: 5000 });
        await new Promise(r => setTimeout(r, 500));
        return { content: [{ type: 'text', text: `Clicked: ${selector}` }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Click error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── type_text ─────────────────────────────────────────────────────────────
  server.tool(
    'type_text',
    'Type text into an input element matching a CSS selector.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      selector: z.string().describe('CSS selector of the input element'),
      text: z.string().describe('Text to type'),
      clear: z.boolean().default(true).describe('Clear existing text before typing'),
    },
    async ({ session_id, selector, text, clear: clearFirst }) => {
      try {
        const session = getSession(session_id);
        if (clearFirst) await session.page.fill(selector, text, { timeout: 5000 });
        else await session.page.type(selector, text, { timeout: 5000 });
        return { content: [{ type: 'text', text: `Typed into: ${selector}` }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Type error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── get_page_content ──────────────────────────────────────────────────────
  server.tool(
    'get_page_content',
    'Get the text content or HTML of the current page.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
      format: z.enum(['text', 'html']).default('text').describe('Output format: text (innerText) or html'),
    },
    async ({ session_id, format }) => {
      try {
        const session = getSession(session_id);
        let content: string;
        if (format === 'html') {
          content = await session.page.content();
          if (content.length > 50000) content = content.slice(0, 50000) + '\n... [truncated]';
        } else {
          content = await session.page.innerText('body');
          if (content.length > 30000) content = content.slice(0, 30000) + '\n... [truncated]';
        }
        return { content: [{ type: 'text', text: content }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ── close_browser ─────────────────────────────────────────────────────────
  server.tool(
    'close_browser',
    'Close a browser session and free resources.',
    {
      session_id: z.string().describe('Session ID from open_browser'),
    },
    async ({ session_id }) => {
      try {
        const session = getSession(session_id);
        await session.context.close().catch(() => {});
        await session.browser.close().catch(() => {});
        sessions.delete(session_id);
        log(`Session ${session_id} closed`);
        return { content: [{ type: 'text', text: `Session ${session_id} closed.` }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: err.message }], isError: true };
      }
    }
  );

  // ── Start the server ──────────────────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('MCP server started on stdio');

  // Cleanup on exit
  process.on('SIGINT', async () => {
    for (const session of sessions.values()) {
      await session.context.close().catch(() => {});
      await session.browser.close().catch(() => {});
    }
    sessions.clear();
    process.exit(0);
  });
}
