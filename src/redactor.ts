const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
  'proxy-authorization',
  'www-authenticate',
  'x-access-token',
  'x-refresh-token',
  'x-secret',
  'x-token',
]);

const SENSITIVE_BODY_KEYS = /("(?:password|secret|token|api_key|apiKey|api-key|access_token|refresh_token|client_secret|private_key)"\s*:\s*)"[^"]*"/gi;

const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

const BEARER_PATTERN = /Bearer\s+\S+/gi;

export function redactHeaders(headers: Record<string, string>, enabled: boolean): Record<string, string> {
  if (!enabled) return headers;

  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
      redacted[key] = '[REDACTED]';
    } else {
      redacted[key] = redactValue(value);
    }
  }
  return redacted;
}

export function redactBody(body: string | undefined, enabled: boolean): string | undefined {
  if (!enabled || !body) return body;

  let redacted = body;
  redacted = redacted.replace(SENSITIVE_BODY_KEYS, '$1"[REDACTED]"');
  redacted = redacted.replace(JWT_PATTERN, '[REDACTED_JWT]');
  redacted = redacted.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  return redacted;
}

function redactValue(value: string): string {
  let redacted = value;
  redacted = redacted.replace(JWT_PATTERN, '[REDACTED_JWT]');
  redacted = redacted.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  return redacted;
}

export function redactMessage(message: string, enabled: boolean): string {
  if (!enabled) return message;

  let redacted = message;
  redacted = redacted.replace(JWT_PATTERN, '[REDACTED_JWT]');
  redacted = redacted.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  redacted = redacted.replace(SENSITIVE_BODY_KEYS, '$1"[REDACTED]"');
  return redacted;
}
