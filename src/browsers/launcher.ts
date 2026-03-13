import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserAdapter, type BrowserEvent, type BrowserName, type BrowserEngine, BROWSER_ENGINE } from '../types.js';
import { getExecutablePath } from './detector.js';
import { FirefoxAdapter } from './firefox.js';
import { ChromeAdapter } from './chrome.js';

/**
 * Launches a Firefox-based (or Chromium-based) browser as a child process
 * with remote debugging enabled, then connects via the appropriate adapter.
 */
export class LauncherAdapter implements BrowserAdapter {
  name: BrowserName;
  private url: string;
  private port: number;
  private headless: boolean;
  private process: ChildProcess | null = null;
  private inner: BrowserAdapter | null = null;
  private handler: ((event: BrowserEvent) => void) | null = null;
  private tempProfile: string | null = null;

  constructor(name: BrowserName, url: string, port: number, headless = false) {
    this.name = name;
    this.url = url;
    this.port = port;
    this.headless = headless;
  }

  onEvent(handler: (event: BrowserEvent) => void): void {
    this.handler = handler;
  }

  private emit(event: BrowserEvent) {
    if (this.handler) this.handler(event);
  }

  async connect(): Promise<void> {
    const execPath = getExecutablePath(this.name);
    if (!execPath) {
      throw new Error(`Could not find executable for ${this.name}`);
    }

    const engine = BROWSER_ENGINE[this.name];
    const args = this.buildArgs(engine);

    // Spawn the browser process
    this.process = spawn(execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    // Wait for the debug port to become available (Firefox-based browsers need more time with fresh profiles)
    const timeout = engine === 'firefox' ? 30000 : 15000;
    await this.waitForDebugPort(this.port, timeout);

    // Connect via the appropriate adapter
    if (engine === 'firefox') {
      this.inner = new FirefoxAdapter(this.port);
      (this.inner as any).name = this.name;
    } else {
      this.inner = new ChromeAdapter(this.port, this.name);
    }

    this.inner.onEvent((event) => this.emit(event));
    await this.inner.connect();
  }

  private buildArgs(engine: BrowserEngine): string[] {
    const args: string[] = [];

    if (engine === 'firefox') {
      // Create a temporary profile so we don't conflict with an already-running instance
      this.tempProfile = mkdtempSync(join(tmpdir(), `console-read-${this.name}-`));

      // Write prefs to enable remote debugging (required for Firefox-based browsers like Zen)
      const prefs = [
        'user_pref("devtools.debugger.remote-enabled", true);',
        'user_pref("devtools.debugger.prompt-connection", false);',
        'user_pref("devtools.chrome.enabled", true);',
        // Re-enable CDP protocol (Firefox 129+ disabled it in favor of WebDriver BiDi)
        // 1 = BiDi only, 2 = CDP only, 3 = BiDi + CDP
        'user_pref("remote.active-protocols", 3);',
        'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("app.normandy.first_run", false);',
        // Zen Browser: skip welcome/setup wizard
        'user_pref("zen.welcome-screen.seen", true);',
        'user_pref("zen.watermark.enabled", false);',
        // Firefox: skip first-run pages
        'user_pref("browser.startup.homepage_override.mstone", "ignore");',
        'user_pref("startup.homepage_welcome_url", "");',
        'user_pref("startup.homepage_welcome_url.additional", "");',
        'user_pref("startup.homepage_override_url", "");',
        'user_pref("browser.aboutwelcome.enabled", false);',
      ].join('\n');
      writeFileSync(join(this.tempProfile, 'user.js'), prefs);

      args.push('-no-remote', '-profile', this.tempProfile);
      args.push('--remote-debugging-port', String(this.port));
      if (this.headless) args.push('--headless');
      if (this.url && this.url !== 'about:blank') {
        args.push(this.url);
      }
    } else {
      // Chromium-based
      args.push(`--remote-debugging-port=${this.port}`);
      if (this.headless) args.push('--headless=new');
      args.push('--no-first-run', '--no-default-browser-check');
      if (this.url && this.url !== 'about:blank') {
        args.push(this.url);
      }
    }

    return args;
  }

  private async waitForDebugPort(port: number, timeoutMs: number): Promise<void> {
    const start = Date.now();
    const interval = 500;
    const engine = BROWSER_ENGINE[this.name];

    // Firefox uses /json/list, Chrome uses /json/version
    const endpoints = engine === 'firefox'
      ? [`http://127.0.0.1:${port}/json/list`, `http://127.0.0.1:${port}/json/version`]
      : [`http://127.0.0.1:${port}/json/version`];

    while (Date.now() - start < timeoutMs) {
      // Check if process died with non-zero exit (real error)
      // exitCode 0 is OK — some browsers fork and the parent exits normally
      if (this.process?.exitCode != null && this.process.exitCode !== 0) {
        throw new Error(`Browser process exited with code ${this.process.exitCode}`);
      }

      for (const url of endpoints) {
        try {
          const res = await fetch(url);
          if (res.ok) return;
        } catch {
          // not ready yet
        }
      }

      await new Promise(r => setTimeout(r, interval));
    }

    throw new Error(`Timed out waiting for debug port ${port} (${timeoutMs}ms). Is the browser installed and does it support --remote-debugging-port?`);
  }

  async disconnect(): Promise<void> {
    if (this.inner) {
      try { await this.inner.disconnect(); } catch {}
      this.inner = null;
    }
    if (this.process) {
      this.process.kill();
      this.process = null;
    }
    if (this.tempProfile) {
      try { rmSync(this.tempProfile, { recursive: true, force: true }); } catch {}
      this.tempProfile = null;
    }
  }
}
