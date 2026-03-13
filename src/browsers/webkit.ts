import { chromium, webkit, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { BrowserAdapter, BrowserEvent, BrowserName, LogLevel } from '../types.js';

export class WebKitAdapter implements BrowserAdapter {
  name: BrowserName = 'webkit';
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private handler: ((event: BrowserEvent) => void) | null = null;

  onEvent(handler: (event: BrowserEvent) => void): void {
    this.handler = handler;
  }

  private emit(event: BrowserEvent) {
    if (this.handler) this.handler(event);
  }

  async connect(): Promise<void> {
    this.browser = await webkit.launch({ headless: false });
    this.context = await this.browser.newContext();

    this.context.on('page', (page) => {
      this.attachToPage(page);
    });

    // Attach to the default blank page
    const pages = this.context.pages();
    for (const page of pages) {
      this.attachToPage(page);
    }

    // Open a blank page if there are no pages
    if (pages.length === 0) {
      await this.context.newPage();
    }
  }

  private attachToPage(page: Page): void {
    // Console events
    page.on('console', (msg) => {
      this.emit({
        type: 'console',
        browser: 'webkit',
        level: mapPlaywrightLevel(msg.type()),
        message: msg.text(),
        timestamp: Date.now(),
      });
    });

    page.on('pageerror', (err) => {
      this.emit({
        type: 'console',
        browser: 'webkit',
        level: 'error',
        message: err.message,
        timestamp: Date.now(),
      });
    });

    // Network events
    page.on('request', (request) => {
      const headers: Record<string, string> = {};
      const allHeaders = request.headers();
      for (const [k, v] of Object.entries(allHeaders)) {
        headers[k] = v;
      }

      this.emit({
        type: 'network-request',
        browser: 'webkit',
        requestId: request.url() + '-' + Date.now(),
        method: request.method(),
        url: request.url(),
        headers,
        body: request.postData() || undefined,
        timestamp: Date.now(),
      });
    });

    page.on('response', async (response) => {
      const request = response.request();
      const timing = request.timing();
      const duration = timing.responseEnd > 0 ? Math.round(timing.responseEnd - timing.startTime) : undefined;

      const headers: Record<string, string> = {};
      const allHeaders = await response.allHeaders();
      for (const [k, v] of Object.entries(allHeaders)) {
        headers[k] = v;
      }

      let body: string | undefined;
      try {
        const buf = await response.body();
        const text = buf.toString('utf-8');
        body = text.length > 2000 ? text.slice(0, 2000) + '... [truncated]' : text;
      } catch {
        // body not available for some responses
      }

      this.emit({
        type: 'network-response',
        browser: 'webkit',
        requestId: request.url() + '-response',
        status: response.status(),
        statusText: response.statusText(),
        url: response.url(),
        headers,
        body,
        timing: duration,
        timestamp: Date.now(),
      });
    });
  }

  async disconnect(): Promise<void> {
    if (this.context) {
      await this.context.close();
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

function mapPlaywrightLevel(type: string): LogLevel {
  switch (type) {
    case 'log': return 'log';
    case 'warning': return 'warn';
    case 'error': return 'error';
    case 'info': return 'info';
    case 'debug': return 'debug';
    default: return 'log';
  }
}
