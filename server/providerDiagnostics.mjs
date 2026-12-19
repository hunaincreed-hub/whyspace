// Sanitized provider failure diagnostics (§"Safe provider diagnostics").
//
// ONE place decides what a provider failure may write to the server log.
// The rule is a WHITELIST of scalar fields — anything not listed here is
// dropped, no matter who passes it in:
//
//   * never an API key, an Authorization/x-goog-api-key header, or any
//     header bag wholesale;
//   * never a request/response body, prompt, system prompt, memory text,
//     or any conversation content;
//   * never the raw upstream message (it can embed account detail the user
//     copy must not carry — the mappers already reduce it to fixed copy).
//
// The log line is a single compact JSON object under a fixed prefix so it
// can be grepped:  [WHYspace provider] {"provider":"groq",...}
//
// Every string field is truncated to a small cap: a "reason" is a token
// such as RATE_LIMIT_EXCEEDED, not an essay — an oversized value is a
// sign something other than a reason slipped in.

const MAX_STRING = {
  provider: 40,
  model: 80,
  transport: 16,
  code: 64,
  upstreamType: 64,
  upstreamCode: 64,
  upstreamReason: 80,
  requestId: 100
};

// The complete set of fields that may appear in a diagnostic line.
// Numbers are finite-checked; strings are length-capped; `at` is generated
// here (never supplied) so a caller cannot forge or omit the timestamp.
const NUMERIC_FIELDS = [
  'httpStatus',
  'retryAfterSec',
  'remainingRequests',
  'remainingTokens',
  'resetRequests',
  'resetTokens',
  'inputTokenEstimate'
];

const STRING_FIELDS = [
  'provider',
  'model',
  'transport',   // 'stream' | 'json' | 'gate'
  'code',        // WHYspace classified code (GROQ_RATE_LIMITED, ...)
  'upstreamType',   // provider error type (rate_limit_exceeded, ...)
  'upstreamCode',   // provider error code (rate_limit_exceeded, ...)
  'upstreamReason', // Google error.details[].reason (RATE_LIMIT_EXCEEDED, ...)
  'requestId'    // x-request-id / x-goog-request-id when present
];

// Truncate + type-check one value. Returns undefined when it does not fit,
// so the key is omitted entirely instead of logging "undefined".
const scalar = (value, max) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.length) return value.slice(0, max);
  return undefined;
};

// Reduce an arbitrary object to the whitelisted diagnostic shape.
export const sanitizeProviderDiagnostic = (raw = {}) => {
  const out = { at: new Date().toISOString() };
  for (const field of STRING_FIELDS) {
    const value = scalar(raw[field], MAX_STRING[field]);
    if (value !== undefined) out[field] = value;
  }
  for (const field of NUMERIC_FIELDS) {
    const value = scalar(raw[field], 0);
    if (value !== undefined) out[field] = value;
  }
  return out;
};

// Emit one sanitized line. Returns the sanitized object so tests (and call
// sites that want to attach it elsewhere) can inspect exactly what escaped.
export const logProviderDiagnostic = (raw = {}) => {
  const safe = sanitizeProviderDiagnostic(raw);
  console.error('[WHYspace provider]', JSON.stringify(safe));
  return safe;
};
