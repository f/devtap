import { execSync } from 'node:child_process';
import { chromium, firefox, webkit, type Browser, type BrowserContext, type Page, type BrowserType } from 'playwright-core';
import { type BrowserAdapter, type BrowserEvent, type BrowserName, type BrowserEngine, type LogLevel, BROWSER_ENGINE } from '../types.js';
import { BROWSER_META, getExecutablePath } from './detector.js';

const ENGINE_TO_PLAYWRIGHT: Record<BrowserEngine, BrowserType> = {
  chromium: chromium,
  firefox: firefox,
  webkit: webkit,
};

export class PlaywrightAdapter implements BrowserAdapter {
  name: BrowserName;
  private url: string;
  private headless: boolean;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private handler: ((event: BrowserEvent) => void) | null = null;

  constructor(name: BrowserName, url: string, headless = false) {
    this.name = name;
    this.url = url;
    this.headless = headless;
  }

  onEvent(handler: (event: BrowserEvent) => void): void {
    this.handler = handler;
  }

  private emit(event: BrowserEvent) {
    if (this.handler) this.handler(event);
  }

  async connect(): Promise<void> {
    const browserEngine = BROWSER_ENGINE[this.name];
    const pwEngine = ENGINE_TO_PLAYWRIGHT[browserEngine];
    if (!pwEngine) {
      throw new Error(`Unsupported browser for --open: ${this.name}`);
    }

    const launchOpts: any = { headless: this.headless };

    // Launch browsers minimized
    if (!this.headless) {
      if (browserEngine === 'chromium') {
        launchOpts.args = ['--start-minimized'];
      } else if (browserEngine === 'firefox') {
        launchOpts.firefoxUserPrefs = {
          'browser.tabs.warnOnClose': false,
        };
        launchOpts.args = ['-width', '1', '-height', '1'];
      }
    }

    // For Chromium-based browsers with a known Playwright channel, use it (finds system browser automatically)
    const meta = BROWSER_META[this.name];
    if (browserEngine === 'chromium' && meta.playwrightChannel) {
      launchOpts.channel = meta.playwrightChannel;
    }

    // WebKit and Firefox-based browsers use Playwright's built-in engines — no executablePath needed
    // (CDP is removed from modern Firefox/Zen, so we use Playwright's patched Firefox)
    if (!launchOpts.channel && browserEngine === 'chromium') {
      const execPath = getExecutablePath(this.name);
      if (execPath) {
        launchOpts.executablePath = execPath;
      }
    }

    try {
      this.browser = await pwEngine.launch(launchOpts);
    } catch (err: any) {
      // Auto-install Playwright browser if missing
      if (err?.message?.includes('Executable doesn\'t exist') || err?.message?.includes('browserType.launch')) {
        const engineName = browserEngine === 'chromium' ? 'chromium' : browserEngine === 'firefox' ? 'firefox' : 'webkit';
        console.log(`  Installing Playwright ${engineName}...`);
        try {
          execSync(`npx playwright install ${engineName}`, { stdio: 'inherit' });
          this.browser = await pwEngine.launch(launchOpts);
        } catch {
          throw new Error(`Failed to install Playwright ${engineName}. Run manually: npx playwright install ${engineName}`);
        }
      } else {
        throw err;
      }
    }
    this.context = await this.browser.newContext();

    // Open the target URL
    const page = await this.context.newPage();
    this.attachToPage(page);
    await page.goto(this.url, { waitUntil: 'domcontentloaded' });

    // Listen for new pages/tabs opened later (e.g. target="_blank", window.open)
    this.context.on('page', (newPage: Page) => {
      this.attachToPage(newPage);
    });
  }

  private attachToPage(page: Page): void {
    const browser = this.name;

    // Console events
    page.on('console', async (msg) => {
      const rawType = msg.type();
      const level = mapPlaywrightLevel(rawType);

      // Resolve args to get full object representations instead of [object Object]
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

      // Format console.table as a markdown table
      if (rawType === 'table' && message) {
        const table = tryMarkdownTable(message);
        if (table) message = table;
      }

      this.emit({
        type: 'console',
        browser,
        level,
        message,
        timestamp: Date.now(),
      });
    });

    page.on('pageerror', (err) => {
      this.emit({
        type: 'console',
        browser,
        level: 'error',
        message: err.message,
        timestamp: Date.now(),
      });
    });

    // Network events
    page.on('request', (request) => {
      this.emit({
        type: 'network-request',
        browser,
        requestId: request.url() + '-' + Date.now(),
        method: request.method(),
        url: request.url(),
        headers: request.headers(),
        body: request.postData() || undefined,
        timestamp: Date.now(),
      });
    });

    page.on('response', async (response) => {
      const request = response.request();
      const timing = request.timing();
      const duration = timing.responseEnd > 0 ? Math.round(timing.responseEnd - timing.startTime) : undefined;

      let responseHeaders: Record<string, string> = {};
      try {
        responseHeaders = await response.allHeaders();
      } catch {
        // headers may not be available
      }

      let body: string | undefined;
      try {
        const contentType = responseHeaders['content-type'] || '';
        // Only read text-based bodies
        if (contentType.includes('text') || contentType.includes('json') || contentType.includes('javascript') || contentType.includes('xml')) {
          const buf = await response.body();
          const text = buf.toString('utf-8');
          body = text.length > 2000 ? text.slice(0, 2000) + '... [truncated]' : text;
        }
      } catch {
        // body not available for some responses
      }

      this.emit({
        type: 'network-response',
        browser,
        requestId: request.url() + '-response',
        status: response.status(),
        statusText: response.statusText(),
        url: response.url(),
        headers: responseHeaders,
        body,
        timing: duration,
        timestamp: Date.now(),
      });
    });
  }

  async disconnect(): Promise<void> {
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}

function mapPlaywrightLevel(type: string): LogLevel {
  switch (type) {
    case 'log': return 'log';
    case 'table': return 'log';
    case 'warning': return 'warn';
    case 'error': return 'error';
    case 'info': return 'info';
    case 'debug': return 'debug';
    default: return 'log';
  }
}

function tryMarkdownTable(jsonStr: string): string | null {
  try {
    const data = JSON.parse(jsonStr);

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
