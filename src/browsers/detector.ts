import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { type BrowserName, type BrowserEngine, BROWSER_ENGINE } from '../types.js';

const execAsync = promisify(exec);

export interface DetectedBrowser {
  name: BrowserName;
  port: number;
  engine: BrowserEngine;
}

interface BrowserMeta {
  macApp?: string;
  macBinary?: string;
  linuxBin?: string[];
  processGrep: string[];
  versionId?: string;
  playwrightChannel?: string;
}

export const BROWSER_META: Record<BrowserName, BrowserMeta> = {
  chrome:   { macApp: 'Google Chrome',   macBinary: 'Google Chrome',   linuxBin: ['google-chrome', 'google-chrome-stable'], processGrep: ['Google Chrome', 'google-chrome'],   versionId: 'chrome',   playwrightChannel: 'chrome' },
  chromium: { macApp: 'Chromium',         macBinary: 'Chromium',         linuxBin: ['chromium', 'chromium-browser'],          processGrep: ['Chromium', 'chromium'],              versionId: 'chromium', playwrightChannel: 'chromium' },
  edge:     { macApp: 'Microsoft Edge',   macBinary: 'Microsoft Edge',   linuxBin: ['microsoft-edge', 'microsoft-edge-stable'], processGrep: ['Microsoft Edge', 'microsoft-edge'], versionId: 'edg',     playwrightChannel: 'msedge' },
  opera:    { macApp: 'Opera',            macBinary: 'Opera',            linuxBin: ['opera'],                                 processGrep: ['Opera', 'opera'],                    versionId: 'opr' },
  brave:    { macApp: 'Brave Browser',    macBinary: 'Brave Browser',    linuxBin: ['brave-browser', 'brave'],                processGrep: ['Brave Browser', 'brave'],            versionId: 'brave' },
  vivaldi:  { macApp: 'Vivaldi',          macBinary: 'Vivaldi',          linuxBin: ['vivaldi', 'vivaldi-stable'],             processGrep: ['Vivaldi', 'vivaldi'],                versionId: 'vivaldi' },
  arc:      { macApp: 'Arc',              macBinary: 'Arc',              linuxBin: [],                                        processGrep: ['Arc'],                               versionId: 'arc' },
  firefox:  { macApp: 'Firefox',          macBinary: 'firefox',          linuxBin: ['firefox'],                               processGrep: ['firefox', 'Firefox'] },
  zen:      { macApp: 'Zen',              macBinary: 'zen',              linuxBin: ['zen-browser', 'zen'],                    processGrep: ['Zen', 'zen'] },
  waterfox: { macApp: 'Waterfox',         macBinary: 'waterfox',         linuxBin: ['waterfox'],                              processGrep: ['Waterfox', 'waterfox'] },
  librewolf:{ macApp: 'LibreWolf',        macBinary: 'librewolf',        linuxBin: ['librewolf'],                             processGrep: ['LibreWolf', 'librewolf'] },
  floorp:   { macApp: 'Floorp',           macBinary: 'floorp',           linuxBin: ['floorp'],                                processGrep: ['Floorp', 'floorp'] },
  tor:      { macApp: 'Tor Browser',      macBinary: 'firefox',          linuxBin: ['tor-browser'],                           processGrep: ['Tor Browser', 'tor-browser'] },
  webkit:   { processGrep: [] },
  safari:   { macApp: 'Safari',           macBinary: 'Safari',           processGrep: ['Safari'] },
};

async function probeCDPPort(port: number): Promise<{ ok: boolean; browser?: string }> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!res.ok) return { ok: false };
    const data = await res.json() as { Browser?: string };
    return { ok: true, browser: data.Browser?.toLowerCase() };
  } catch {
    return { ok: false };
  }
}

function identifyBrowserFromVersion(version: string): BrowserName {
  const v = version.toLowerCase();
  for (const [name, meta] of Object.entries(BROWSER_META)) {
    if (meta.versionId && v.includes(meta.versionId)) return name as BrowserName;
  }
  return 'chrome';
}

async function isProcessRunning(patterns: string[]): Promise<boolean> {
  if (patterns.length === 0) return false;
  try {
    const grep = patterns.map(p => `"${p}"`).join('|');
    const { stdout } = await execAsync(`pgrep -f ${grep} || true`);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function detectBrowsers(
  chromePort: number,
  firefoxPort: number,
  browserFilter?: string[],
): Promise<DetectedBrowser[]> {
  const detected: DetectedBrowser[] = [];

  const shouldCheck = (name: BrowserName) =>
    !browserFilter || browserFilter.length === 0 || browserFilter.includes(name);

  // Scan CDP ports for any Chromium-based browser
  const cdpPorts = [chromePort, 9222, 9223, 9224, 9225, 9229];
  const checkedPorts = new Set<number>();

  for (const port of cdpPorts) {
    if (checkedPorts.has(port)) continue;
    checkedPorts.add(port);

    const probe = await probeCDPPort(port);
    if (probe.ok && probe.browser) {
      const name = identifyBrowserFromVersion(probe.browser);
      if (shouldCheck(name) && !detected.some(d => d.name === name)) {
        detected.push({ name, port, engine: 'chromium' });
      }
    }
  }

  // Check Firefox-based browsers by process
  const firefoxBrowsers: BrowserName[] = ['firefox', 'zen', 'waterfox', 'librewolf', 'floorp', 'tor'];
  for (const name of firefoxBrowsers) {
    if (!shouldCheck(name)) continue;
    const meta = BROWSER_META[name];
    if (await isProcessRunning(meta.processGrep)) {
      detected.push({ name, port: firefoxPort, engine: 'firefox' });
    }
  }

  // WebKit/Safari via Playwright
  if (shouldCheck('webkit')) {
    detected.push({ name: 'webkit', port: 0, engine: 'webkit' });
  }
  if (shouldCheck('safari') && !detected.some(d => d.name === 'safari')) {
    if (process.platform === 'darwin') {
      detected.push({ name: 'safari', port: 0, engine: 'webkit' });
    }
  }

  return detected;
}

export function getBrowserLaunchHint(browser: BrowserName, port: number): string {
  const engine = BROWSER_ENGINE[browser];
  const meta = BROWSER_META[browser];

  if (engine === 'webkit') {
    return 'Launched automatically via Playwright (--open <url>)';
  }

  if (engine === 'firefox') {
    const bin = meta.linuxBin?.[0] || browser;
    if (process.platform === 'darwin' && meta.macApp) {
      return `/Applications/${meta.macApp.replace(/ /g, '\\ ')}.app/Contents/MacOS/${meta.macApp} --remote-debugging-port ${port}`;
    }
    return `${bin} --remote-debugging-port ${port}`;
  }

  // Chromium-based
  const bin = meta.linuxBin?.[0] || browser;
  if (process.platform === 'darwin' && meta.macApp) {
    return `/Applications/${meta.macApp.replace(/ /g, '\\ ')}.app/Contents/MacOS/${meta.macApp.replace(/ /g, '\\ ')} --remote-debugging-port=${port}`;
  }
  return `${bin} --remote-debugging-port=${port}`;
}

export interface InstalledBrowser {
  name: BrowserName;
  engine: BrowserEngine;
  label: string;
}

async function isBinaryInPath(bin: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`which ${bin} 2>/dev/null || true`);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export function getExecutablePath(name: BrowserName): string | undefined {
  const meta = BROWSER_META[name];
  const isMac = process.platform === 'darwin';

  if (isMac && meta.macApp && meta.macBinary) {
    const paths = [
      `/Applications/${meta.macApp}.app/Contents/MacOS/${meta.macBinary}`,
      `${process.env.HOME}/Applications/${meta.macApp}.app/Contents/MacOS/${meta.macBinary}`,
    ];
    for (const p of paths) {
      if (existsSync(p)) return p;
    }
  }

  // On Linux, rely on PATH — Playwright will find it via `which`
  if (meta.linuxBin) {
    for (const bin of meta.linuxBin) {
      try {
        const { execSync } = require('node:child_process');
        const result = execSync(`which ${bin} 2>/dev/null`, { encoding: 'utf-8' }).trim();
        if (result) return result;
      } catch {}
    }
  }

  return undefined;
}

export async function detectInstalledBrowsers(): Promise<InstalledBrowser[]> {
  const installed: InstalledBrowser[] = [];
  const isMac = process.platform === 'darwin';
  const isLinux = process.platform === 'linux';

  for (const [name, meta] of Object.entries(BROWSER_META) as [BrowserName, typeof BROWSER_META[BrowserName]][]) {
    // Skip webkit — it's always available via Playwright
    if (name === 'webkit') {
      installed.push({ name, engine: 'webkit', label: 'WebKit (Playwright)' });
      continue;
    }

    let found = false;

    if (isMac && meta.macApp) {
      // Check /Applications and ~/Applications
      const paths = [
        `/Applications/${meta.macApp}.app`,
        `${process.env.HOME}/Applications/${meta.macApp}.app`,
      ];
      found = paths.some(p => existsSync(p));
    }

    if (!found && isLinux && meta.linuxBin) {
      for (const bin of meta.linuxBin) {
        if (await isBinaryInPath(bin)) {
          found = true;
          break;
        }
      }
    }

    if (found) {
      const engine = BROWSER_ENGINE[name];
      const label = meta.macApp || name;
      installed.push({ name, engine, label });
    }
  }

  return installed;
}
