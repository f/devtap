#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { minimatch } from 'minimatch';
import { detectBrowsers, detectInstalledBrowsers, getBrowserLaunchHint, type InstalledBrowser } from './browsers/detector.js';
import { ChromeAdapter } from './browsers/chrome.js';
import { FirefoxAdapter } from './browsers/firefox.js';
import { WebKitAdapter } from './browsers/webkit.js';
import { PlaywrightAdapter } from './browsers/playwright-adapter.js';
import { LauncherAdapter } from './browsers/launcher.js';
import { formatEvent } from './formatters/log-formatter.js';
import { type BrowserAdapter, type BrowserEvent, type BrowserName, type ConsoleReadOptions, type OutputMode, type StreamType, ALL_BROWSER_NAMES, BROWSER_ENGINE } from './types.js';
import { startMcpServer } from './mcp-server.js';

const program = new Command();

program
  .name('console-read')
  .description('Stream console logs and network activity from all browsers to your terminal')
  .version('0.1.0')
  .option('-b, --browser <browsers>', 'filter to specific browsers (comma-separated, e.g. chrome,firefox,brave,zen,opera)', commaSplit)
  .option('--only <stream>', 'filter to specific stream type (console or network)')
  .option('--tail', 'start in tail mode (show last N events then follow)')
  .option('-n <count>', 'number of recent events to show (implies --tail)', parseInt)
  .option('--host <hosts>', 'filter network by hostname (comma-separated, supports globs)', commaSplit)
  .option('--status <code>', 'filter network by status code (e.g. 200, 4xx, 5xx)')
  .option('--chrome-port <port>', 'Chrome/Edge debugging port', parseInt, 9222)
  .option('--firefox-port <port>', 'Firefox debugging port', parseInt, 6000)
  .option('--compact', 'single-line network output', false)
  .option('--json', 'JSON output (NDJSON)', false)
  .option('--llm', 'LLM-readable markdown output (no colors)', false)
  .option('--no-redact', 'disable secret redaction (secrets are redacted by default)')
  .option('--open <url>', 'launch browser(s) and navigate to URL (e.g. http://localhost:3000)')
  .option('--headless', 'run launched browsers in headless mode (use with --open)', false)
  .action(run);

program
  .command('mcp')
  .description('Start MCP (Model Context Protocol) server on stdio for AI/LLM integration')
  .action(async () => {
    await startMcpServer();
  });

function commaSplit(value: string): string[] {
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

async function run(rawOpts: Record<string, any>) {
  const opts: ConsoleReadOptions = {
    browser: rawOpts.browser,
    only: rawOpts.only as StreamType | undefined,
    tail: rawOpts.tail || rawOpts.n != null,
    n: rawOpts.n,
    host: rawOpts.host,
    status: rawOpts.status,
    open: rawOpts.open,
    headless: rawOpts.headless ?? false,
    chromePort: rawOpts.chromePort ?? 9222,
    firefoxPort: rawOpts.firefoxPort ?? 6000,
    compact: rawOpts.compact ?? false,
    json: rawOpts.json ?? false,
    llm: rawOpts.llm ?? false,
    noRedact: rawOpts.redact === false,
  };

  const mode: OutputMode = opts.json ? 'json' : opts.llm ? 'llm' : opts.compact ? 'compact' : 'default';
  const redact = !opts.noRedact;

  // Ring buffer for tail mode
  const tailBuffer: string[] = [];
  const tailSize = opts.n ?? 50;

  const isInteractive = !opts.json && !opts.llm;

  if (isInteractive) {
    console.log(chalk.bold.cyan('\n  ⚡ console-read') + chalk.dim(' — Stream browser logs to your terminal\n'));
  }

  // Interactive browser selection when --browser is not specified
  if (!opts.browser && isInteractive) {
    console.log(chalk.dim('  Scanning for installed browsers...\n'));

    const installed = await detectInstalledBrowsers();

    if (installed.length > 0) {
      const engineLabel = (e: string) =>
        e === 'chromium' ? chalk.dim(' (Chromium)') :
        e === 'firefox' ? chalk.dim(' (Firefox)') :
        chalk.dim(' (WebKit)');

      const { selected } = await inquirer.prompt<{ selected: string[] }>([{
        type: 'checkbox',
        name: 'selected',
        message: 'Select browsers to use:',
        choices: installed.map(b => ({
          name: `${b.label}${engineLabel(b.engine)}`,
          value: b.name,
          checked: b.name === 'chrome' || b.name === 'chromium',
        })),
        validate: (answer: string[]) => answer.length > 0 ? true : 'Select at least one browser.',
      }]);

      opts.browser = selected;

      // If --open wasn't specified, ask for a URL to navigate to
      if (!opts.open) {
        const { url } = await inquirer.prompt<{ url: string }>([{
          type: 'input',
          name: 'url',
          message: 'URL to open (leave blank for empty page):',
          default: '',
        }]);
        opts.open = url.trim() || 'about:blank';
      }

      console.log();
    }
  }

  const adapters: BrowserAdapter[] = [];

  if (opts.open) {
    // --open mode: launch browsers via Playwright and navigate to the URL
    const targetBrowsers = opts.browser ?? ['chrome'];

    if (!opts.json && !opts.llm) {
      console.log(chalk.dim(`  Launching browsers → ${opts.open}\n`));
    }

    let launcherPort = opts.firefoxPort;

    for (const name of targetBrowsers) {
      try {
        const browserName = name as BrowserName;
        const engine = BROWSER_ENGINE[browserName];
        let adapter: BrowserAdapter;

        // All browsers use Playwright (Firefox-based use Playwright's Firefox engine,
        // same as Safari uses Playwright's WebKit — CDP is removed from modern Firefox/Zen)
        adapter = new PlaywrightAdapter(browserName, opts.open!, opts.headless);

        adapter.onEvent((event) => {
          if (!passesFilters(event, opts)) return;
          const line = formatEvent(event, mode, redact);
          if (!line) return;
          if (opts.tail) {
            tailBuffer.push(line);
            if (tailBuffer.length > tailSize) tailBuffer.shift();
          }
          console.log(line);
        });

        if (isInteractive) {
          console.log(chalk.dim(`  Launching ${name}${opts.headless ? ' (headless)' : ''}...`));
        }

        await adapter.connect();

        if (isInteractive) {
          console.log(chalk.green(`  ✓ ${name} opened → ${opts.open}`));
        }

        adapters.push(adapter);
      } catch (err) {
        if (isInteractive) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(chalk.yellow(`  ⚠ Could not launch ${name}: ${msg}`));
          console.log(chalk.dim(`    Make sure the browser is installed.\n`));
        }
      }
    }
  } else {
    // Default mode: detect already-running browsers
    if (!opts.json && !opts.llm) {
      console.log(chalk.dim('  Detecting browsers...\n'));
    }

    const browsers = await detectBrowsers(opts.chromePort, opts.firefoxPort, opts.browser);

    if (browsers.length === 0) {
      console.error(chalk.red('  No browsers detected with debugging enabled.\n'));
      console.log(chalk.dim('  Launch a browser with debugging enabled:\n'));
      console.log(chalk.dim(`    Chrome:  `) + getBrowserLaunchHint('chrome', opts.chromePort));
      console.log(chalk.dim(`    Firefox: `) + getBrowserLaunchHint('firefox', opts.firefoxPort));
      console.log(chalk.dim(`    WebKit:  `) + getBrowserLaunchHint('webkit', 0));
      console.log(chalk.dim('\n  Or use --open <url> to launch a browser automatically.\n'));
      process.exit(1);
    }

    for (const b of browsers) {
      try {
        let adapter: BrowserAdapter;
        const engine = b.engine;

        switch (engine) {
          case 'chromium':
            adapter = new ChromeAdapter(b.port, b.name);
            break;
          case 'firefox':
            adapter = new FirefoxAdapter(b.port);
            (adapter as any).name = b.name;
            break;
          case 'webkit':
            adapter = new WebKitAdapter();
            (adapter as any).name = b.name;
            break;
          default:
            continue;
        }

        adapter.onEvent((event) => {
          if (!passesFilters(event, opts)) return;
          const line = formatEvent(event, mode, redact);
          if (!line) return;
          if (opts.tail) {
            tailBuffer.push(line);
            if (tailBuffer.length > tailSize) tailBuffer.shift();
          }
          console.log(line);
        });

        if (!opts.json && !opts.llm) {
          console.log(chalk.dim(`  Connecting to ${b.name}...`));
        }

        await adapter.connect();

        if (!opts.json && !opts.llm) {
          console.log(chalk.green(`  ✓ Connected to ${b.name}`) + (b.port ? chalk.dim(` (port ${b.port})`) : ''));
        }

        adapters.push(adapter);
      } catch (err) {
        if (!opts.json && !opts.llm) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(chalk.yellow(`  ⚠ Could not connect to ${b.name}: ${msg}`));
          console.log(chalk.dim(`    Hint: ${getBrowserLaunchHint(b.name, b.port)}\n`));
        }
      }
    }
  }

  if (adapters.length === 0) {
    console.error(chalk.red('\n  Failed to connect to any browser.\n'));
    process.exit(1);
  }

  if (!opts.json && !opts.llm) {
    console.log(chalk.dim('\n  Listening for events... (Ctrl+C to stop)\n'));
    console.log(chalk.dim('  ' + '─'.repeat(70) + '\n'));
  }

  // Graceful shutdown
  const shutdown = async () => {
    if (!opts.json && !opts.llm) {
      console.log(chalk.dim('\n\n  Disconnecting...\n'));
    }
    for (const adapter of adapters) {
      try {
        await adapter.disconnect();
      } catch {
        // ignore errors during shutdown
      }
    }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function passesFilters(event: BrowserEvent, opts: ConsoleReadOptions): boolean {
  // Stream filter
  if (opts.only) {
    if (opts.only === 'console' && event.type !== 'console') return false;
    if (opts.only === 'network' && event.type !== 'network-request' && event.type !== 'network-response') return false;
  }

  // Host filter (only applies to network events)
  if (opts.host && opts.host.length > 0) {
    if (event.type === 'network-request' || event.type === 'network-response') {
      try {
        const hostname = new URL(event.url).hostname;
        const matches = opts.host.some(pattern => {
          if (pattern.includes('*')) {
            return minimatch(hostname, pattern);
          }
          return hostname === pattern;
        });
        if (!matches) return false;
      } catch {
        return false;
      }
    }
  }

  // Status filter (only applies to network response events)
  if (opts.status && event.type === 'network-response') {
    const statusStr = String(event.status);
    const filter = opts.status;

    if (filter.includes('x') || filter.includes('X')) {
      // Pattern like 4xx, 5xx
      const pattern = filter.replace(/x/gi, '\\d');
      if (!new RegExp(`^${pattern}$`).test(statusStr)) return false;
    } else {
      if (statusStr !== filter) return false;
    }
  }

  return true;
}

program.parse();
