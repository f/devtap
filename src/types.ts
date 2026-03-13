export type BrowserEngine = 'chromium' | 'firefox' | 'webkit';

// Chromium-based
// Firefox-based
// WebKit-based
export type BrowserName =
  | 'chrome' | 'edge' | 'opera' | 'brave' | 'vivaldi' | 'arc' | 'chromium'
  | 'firefox' | 'zen' | 'waterfox' | 'librewolf' | 'floorp' | 'tor'
  | 'webkit' | 'safari'
  ;

export const BROWSER_ENGINE: Record<BrowserName, BrowserEngine> = {
  // Chromium-based
  chrome: 'chromium',
  edge: 'chromium',
  opera: 'chromium',
  brave: 'chromium',
  vivaldi: 'chromium',
  arc: 'chromium',
  chromium: 'chromium',
  // Firefox-based
  firefox: 'firefox',
  zen: 'firefox',
  waterfox: 'firefox',
  librewolf: 'firefox',
  floorp: 'firefox',
  tor: 'firefox',
  // WebKit-based
  webkit: 'webkit',
  safari: 'webkit',
};

export const ALL_BROWSER_NAMES = Object.keys(BROWSER_ENGINE) as BrowserName[];

export type StreamType = 'console' | 'network';

export type LogLevel = 'log' | 'warn' | 'error' | 'info' | 'debug' | 'verbose';

export interface ConsoleEvent {
  type: 'console';
  browser: BrowserName;
  level: LogLevel;
  message: string;
  timestamp: number;
}

export interface NetworkRequestEvent {
  type: 'network-request';
  browser: BrowserName;
  requestId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timestamp: number;
}

export interface NetworkResponseEvent {
  type: 'network-response';
  browser: BrowserName;
  requestId: string;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timing?: number;
  timestamp: number;
}

export type BrowserEvent = ConsoleEvent | NetworkRequestEvent | NetworkResponseEvent;

export type OutputMode = 'default' | 'compact' | 'json' | 'llm';

export interface ConsoleReadOptions {
  browser?: string[];
  only?: StreamType;
  tail?: boolean;
  n?: number;
  host?: string[];
  status?: string;
  open?: string;
  headless?: boolean;
  chromePort: number;
  firefoxPort: number;
  compact: boolean;
  json: boolean;
  llm: boolean;
  noRedact: boolean;
}

export interface BrowserAdapter {
  name: BrowserName;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  onEvent(handler: (event: BrowserEvent) => void): void;
}
