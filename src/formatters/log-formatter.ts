import chalk from 'chalk';
import type { BrowserEvent, BrowserName, LogLevel, OutputMode, NetworkRequestEvent, NetworkResponseEvent, ConsoleEvent } from '../types.js';
import { redactHeaders, redactBody, redactMessage } from '../redactor.js';

const BROWSER_COLORS: Record<BrowserName, (s: string) => string> = {
  // Chromium-based
  chrome: chalk.green,
  chromium: chalk.greenBright,
  edge: chalk.cyan,
  opera: chalk.red,
  brave: chalk.hex('#FB542B'),
  vivaldi: chalk.hex('#EF3939'),
  arc: chalk.hex('#6E5CE6'),
  // Firefox-based
  firefox: chalk.hex('#FF7139'),
  zen: chalk.hex('#7C5CFC'),
  waterfox: chalk.hex('#00ACED'),
  librewolf: chalk.hex('#00ACFF'),
  floorp: chalk.hex('#41B8D5'),
  tor: chalk.hex('#7D4698'),
  // WebKit-based
  webkit: chalk.blue,
  safari: chalk.blueBright,
};

const LEVEL_COLORS: Record<LogLevel, (s: string) => string> = {
  log: chalk.white,
  info: chalk.blueBright,
  warn: chalk.yellow,
  error: chalk.red,
  debug: chalk.gray,
  verbose: chalk.gray,
};

const STATUS_COLOR = (status: number): ((s: string) => string) => {
  if (status < 300) return chalk.green;
  if (status < 400) return chalk.yellow;
  return chalk.red;
};

const BROWSER_PAD = 9;
const STREAM_PAD = 9;
const PREFIX_WIDTH = BROWSER_PAD + 2 + STREAM_PAD + 2;

function getTermWidth(): number {
  return process.stdout.columns || 120;
}

function pad(s: string, len: number): string {
  return s.padEnd(len);
}

function prefix(browser: BrowserName, stream: string, colored: boolean): string {
  if (colored) {
    const bc = BROWSER_COLORS[browser] || chalk.white;
    return `${bc(`[${pad(browser, BROWSER_PAD - 2)}]`)}  ${chalk.dim(`[${pad(stream, STREAM_PAD - 2)}]`)}`;
  }
  return `[${pad(browser, BROWSER_PAD - 2)}]  [${pad(stream, STREAM_PAD - 2)}]`;
}

function pipeIndent(colored: boolean): string {
  const spaces = ' '.repeat(PREFIX_WIDTH);
  if (colored) {
    return `${spaces}${chalk.dim('│')} `;
  }
  return `${spaces}| `;
}

function wrapText(text: string, firstLineMax: number, nextLineMax: number, indent: string): string[] {
  if (text.length <= firstLineMax) return [text];

  const lines: string[] = [];
  let remaining = text;
  let max = firstLineMax;

  while (remaining.length > 0) {
    if (remaining.length <= max) {
      lines.push(remaining);
      break;
    }
    // Try to break at a space
    let breakAt = remaining.lastIndexOf(' ', max);
    if (breakAt <= 0) breakAt = max;
    lines.push(remaining.slice(0, breakAt));
    remaining = remaining.slice(breakAt).trimStart();
    max = nextLineMax;
  }

  return [lines[0], ...lines.slice(1).map(l => `${indent}${l}`)];
}

function formatHeaders(headers: Record<string, string>, colored: boolean): string {
  const indent = pipeIndent(colored);
  const contentMax = getTermWidth() - PREFIX_WIDTH - 4;
  return Object.entries(headers)
    .filter(([, v]) => v != null && v.length > 0)
    .map(([k, v]) => {
      const kv = `${k}: ${v}`;
      if (kv.length <= contentMax) return `${indent}${kv}`;
      const wrapped = wrapText(kv, contentMax, contentMax, indent);
      return wrapped.join('\n');
    })
    .join('\n');
}

export function formatConsoleEvent(event: ConsoleEvent, mode: OutputMode, redact: boolean = true): string {
  const colored = mode === 'default' || mode === 'compact';
  const message = redactMessage(event.message, redact);

  if (!message || message.trim().length === 0) return '';

  if (mode === 'json') {
    return JSON.stringify({ ...event, message });
  }

  if (mode === 'llm') {
    return `- [${event.level}] ${message}`;
  }

  const pfx = prefix(event.browser, 'console', colored);
  const levelStr = colored
    ? (LEVEL_COLORS[event.level] || chalk.white)(pad(event.level, 6))
    : pad(event.level, 6);

  const firstLine = `${pfx}  ${levelStr} `;
  const firstLineUsed = PREFIX_WIDTH + 2 + 7; // prefix + gap + level + space
  const termW = getTermWidth();
  const contentMax = termW - firstLineUsed;
  const indent = pipeIndent(colored) + ' '.repeat(7);
  const nextMax = termW - PREFIX_WIDTH - 4 - 7;

  // Multi-line messages (e.g. console.table)
  if (message.includes('\n')) {
    const msgLines = message.split('\n');
    const pipeIn = pipeIndent(colored);
    return [firstLine + msgLines[0], ...msgLines.slice(1).map(l => `${pipeIn}${l}`)].join('\n');
  }

  const wrapped = wrapText(message, contentMax, nextMax, indent);
  return [firstLine + wrapped[0], ...wrapped.slice(1)].join('\n');
}

export function formatNetworkRequestEvent(
  event: NetworkRequestEvent,
  mode: OutputMode,
  redact: boolean,
): string {
  const colored = mode === 'default' || mode === 'compact';
  const headers = redactHeaders(event.headers, redact);
  const body = redactBody(event.body, redact);

  if (mode === 'json') {
    return JSON.stringify({ ...event, headers, body });
  }

  if (mode === 'llm') {
    const lines = [`### ${event.method} ${event.url}`];
    if (Object.keys(headers).length > 0) {
      lines.push('Request Headers:');
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`  ${k}: ${v}`);
      }
    }
    if (body) {
      lines.push(`Request Body:\n  ${body}`);
    }
    return lines.join('\n');
  }

  if (mode === 'compact') {
    return `${prefix(event.browser, 'network', true)}  ${chalk.cyan('←')} ${chalk.bold(event.method)}  ${event.url}`;
  }

  const pfx = prefix(event.browser, 'network', colored);
  const lines = [
    `${pfx}  ${colored ? chalk.cyan('← REQ') : '← REQ'}  ${colored ? chalk.bold(event.method) : event.method} ${event.url}`,
  ];
  if (Object.keys(headers).length > 0) {
    lines.push(formatHeaders(headers, colored));
  }
  if (body) {
    lines.push(wrapBody(body, colored));
  }
  return lines.join('\n');
}

export function formatNetworkResponseEvent(
  event: NetworkResponseEvent,
  mode: OutputMode,
  redact: boolean,
): string {
  const colored = mode === 'default' || mode === 'compact';
  const headers = redactHeaders(event.headers, redact);
  const body = redactBody(event.body, redact);
  const timingStr = event.timing != null ? `(${event.timing}ms)` : '';

  if (mode === 'json') {
    return JSON.stringify({ ...event, headers, body });
  }

  if (mode === 'llm') {
    const lines = [`Response: ${event.status} ${event.statusText} ${timingStr}`.trim()];
    if (Object.keys(headers).length > 0) {
      lines.push('Response Headers:');
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`  ${k}: ${v}`);
      }
    }
    if (body) {
      lines.push(`Response Body:\n  ${body}`);
    }
    return lines.join('\n');
  }

  if (mode === 'compact') {
    const sc = STATUS_COLOR(event.status);
    return `${prefix(event.browser, 'network', true)}  ${chalk.magenta('→')} ${sc(String(event.status))}  ${event.url}  ${chalk.dim(timingStr)}`;
  }

  const pfx = prefix(event.browser, 'network', colored);
  const sc = colored ? STATUS_COLOR(event.status) : (s: string) => s;
  const lines = [
    `${pfx}  ${colored ? chalk.magenta('→ RES') : '→ RES'}  ${sc(`${event.status} ${event.statusText}`)} ${colored ? chalk.dim(timingStr) : timingStr}`,
  ];
  if (Object.keys(headers).length > 0) {
    lines.push(formatHeaders(headers, colored));
  }
  if (body) {
    lines.push(wrapBody(body, colored));
  }
  return lines.join('\n');
}

function wrapBody(body: string, colored: boolean): string {
  const indent = pipeIndent(colored);
  const termW = getTermWidth();
  const contentMax = termW - PREFIX_WIDTH - 4;

  // Try to pretty-print JSON
  let formatted = body;
  try {
    const parsed = JSON.parse(body);
    formatted = JSON.stringify(parsed, null, 2);
  } catch {
    // not JSON, use as-is
  }

  // Multi-line body (pretty JSON or multiline text)
  if (formatted.includes('\n')) {
    const bodyLines = formatted.split('\n');
    return [`${indent}Body:`, ...bodyLines.map(l => {
      if (l.length <= contentMax) return `${indent}  ${l}`;
      const wrapped = wrapText(l, contentMax - 2, contentMax - 2, `${indent}  `);
      return wrapped.join('\n');
    })].join('\n');
  }

  // Single-line body
  const prefixed = `Body: ${formatted}`;
  if (prefixed.length <= contentMax) return `${indent}${prefixed}`;
  const wrapped = wrapText(prefixed, contentMax, contentMax, indent);
  return wrapped.join('\n');
}

export function formatEvent(event: BrowserEvent, mode: OutputMode, redact: boolean): string {
  switch (event.type) {
    case 'console':
      return formatConsoleEvent(event, mode, redact);
    case 'network-request':
      return formatNetworkRequestEvent(event, mode, redact);
    case 'network-response':
      return formatNetworkResponseEvent(event, mode, redact);
  }
}
