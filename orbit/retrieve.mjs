// Orbit Agents — bounded source retrieval over HTTP/HTTPS.
//
// Fetches public research pages so the writer can use article text instead of
// search-result snippets alone. Safety and bounding rules (Phase 1.2):
//   - HTTP/HTTPS only; every redirect hop is re-validated;
//   - private, loopback, link-local, and other non-public destinations are
//     rejected (DNS + literal-IP checks) to prevent SSRF;
//   - per-page timeout, download byte cap, and extracted-text cap;
//   - only HTML/XHTML/plain-text responses are read; nothing is executed and
//     no file downloads are followed;
//   - failures return an honest reason code; the caller keeps the search
//     snippet as fallback and never pretends a page was fetched.
// Zero new dependencies: node:dns, node:net, and the built-in fetch.

import dns from 'node:dns';
import net from 'node:net';

const DEFAULT_LOOKUP = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

const stripBrackets = (hostname) => String(hostname || '').replace(/^\[/, '').replace(/\]$/, '');

const isPrivateIpv4 = (ip) => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 169 && b === 254) return true;           // link-local (incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;             // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true;                         // multicast + reserved + broadcast
  return false;
};

const isPrivateIpv6 = (ip) => {
  const lower = ip.toLowerCase();
  if (net.isIPv4(lower)) return isPrivateIpv4(lower);
  // IPv4-mapped / IPv4-compatible forms: judge the embedded IPv4 address.
  const mapped = lower.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]);
  if (lower === '::' || lower === '::1') return true;
  const head = lower.split(':')[0] || '';
  const headValue = parseInt(head || '0', 16);
  if ((headValue & 0xfe00) === 0xfc00) return true;  // fc00::/7 unique local
  if ((headValue & 0xffc0) === 0xfe80) return true;  // fe80::/10 link local
  if ((headValue & 0xff00) === 0xff00) return true;  // ff00::/8 multicast
  if (lower.startsWith('2001:db8:')) return true;    // documentation range
  return false;
};

export const isPrivateIp = (ip) => (net.isIPv6(stripBrackets(ip)) ? isPrivateIpv6(stripBrackets(ip)) : isPrivateIpv4(stripBrackets(ip)));

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.intranet', '.test', '.example', '.invalid', '.alt'];
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

export class BlockedUrlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedUrlError';
    this.code = 'blocked_private';
  }
}

// Validates that a URL is fetchable: http(s) scheme and a public destination.
// Throws BlockedUrlError otherwise. DNS resolution results are checked, which
// closes the direct-literal and direct-hostname paths; a DNS-rebinding race
// between this check and the actual fetch remains a documented limitation.
export const assertPublicUrl = async (url, { lookup = DEFAULT_LOOKUP } = {}) => {
  let parsed;
  try { parsed = new URL(String(url)); } catch {
    throw new BlockedUrlError('The URL could not be parsed.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BlockedUrlError(`Only http(s) URLs may be fetched (got ${parsed.protocol || 'none'}).`);
  }
  const hostname = stripBrackets(parsed.hostname).toLowerCase();
  if (!hostname) throw new BlockedUrlError('The URL has no hostname.');
  if (BLOCKED_HOSTS.has(hostname) || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    throw new BlockedUrlError(`Local/internal hostname "${hostname}" is not allowed.`);
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new BlockedUrlError(`Private address ${hostname} is not allowed.`);
    return parsed;
  }
  let addresses;
  try {
    addresses = await lookup(hostname);
  } catch (error) {
    const dnsError = new Error(`DNS lookup failed for ${hostname}: ${error?.message || 'not resolvable'}`);
    dnsError.code = 'dns_error';
    throw dnsError;
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (!list.length) {
    const dnsError = new Error(`DNS lookup returned no addresses for ${hostname}`);
    dnsError.code = 'dns_error';
    throw dnsError;
  }
  for (const entry of list) {
    const ip = typeof entry === 'string' ? entry : entry?.address;
    if (!ip || isPrivateIp(ip)) {
      throw new BlockedUrlError(`${hostname} resolves to non-public address ${ip || '(unknown)'} and was blocked.`);
    }
  }
  return parsed;
};

const BLOCK_TAGS = ['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'form', 'button', 'select', 'nav', 'header', 'footer', 'aside'];
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };

export const decodeEntities = (text) => String(text || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
  .replace(/&([a-z]+);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);

const safeCodePoint = (value) => {
  try { return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ' '; } catch { return ' '; }
};

// Extracts a readable title + article text from HTML. No scripts are run; site
// chrome (nav/header/footer/aside) is dropped, and <main>/<article> content is
// preferred when present. Result is bounded by maxLength.
export const htmlToText = (html, { maxLength = 6000 } = {}) => {
  const source = String(html || '');
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/\s+/g, ' ').trim()).slice(0, 200) : '';

  let region = source;
  const mainMatch = source.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) || source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch) region = mainMatch[1];
  else {
    const bodyMatch = source.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) region = bodyMatch[1];
  }

  let working = region
    .replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of BLOCK_TAGS) {
    working = working.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
    working = working.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), ' '); // stray open tags
  }
  working = working
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|ul|ol|table|figure|figcaption|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeEntities(working)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return { title, text: '' };
  const capped = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
  return { title, text: capped };
};

const READABLE_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const failure = (partial) => ({ ok: false, title: null, text: null, bytes: 0, httpStatus: null, finalUrl: null, ...partial });

// Fetches one page with hard bounds. Never throws for expected failures —
// returns { ok, reason, ... } so callers can fall back to the search snippet.
export const fetchPage = async (url, options = {}) => {
  const {
    timeoutMs = 8000,
    maxBytes = 700 * 1024,
    maxLength = 6000,
    maxRedirects = 4,
    allowPrivate = false,
    signal,
    lookup = DEFAULT_LOOKUP,
    fetchImpl = globalThis.fetch
  } = options;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  if (signal?.aborted) return failure({ url, reason: 'cancelled', error: 'Retrieval was cancelled.' });

  let current = String(url);
  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) return failure({ url, reason: 'cancelled', error: 'Retrieval was cancelled.' });
      if (Date.now() > deadline) return failure({ url, reason: 'timeout', error: `Page exceeded the ${timeoutMs} ms retrieval deadline.` });

      let parsed;
      if (allowPrivate) {
        parsed = new URL(current);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return failure({ url, reason: 'unsupported_url', error: `Only http(s) URLs may be fetched (got ${parsed.protocol}).` });
        }
      } else {
        try {
          parsed = await assertPublicUrl(current, { lookup });
        } catch (error) {
          if (error?.code === 'dns_error') return failure({ url, reason: 'dns_error', error: error.message });
          if (error instanceof BlockedUrlError) return failure({ url, reason: 'blocked_private', error: error.message });
          return failure({ url, reason: 'network_error', error: error?.message || 'URL safety check failed.' });
        }
      }

      const controller = new AbortController();
      const remaining = deadline - Date.now();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(1, remaining));
      const onAbort = () => controller.abort(signal?.reason || new Error('cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });

      let response;
      try {
        response = await fetchImpl(current, {
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'user-agent': 'WHYspace-Orbit/1.2 (local research agent; page retrieval)',
            accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8'
          }
        });
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) return failure({ url, reason: 'cancelled', error: 'Retrieval was cancelled.' });
        const timedOut = controller.signal.aborted || /timeout|abort/i.test(error?.message || '');
        return failure({ url, reason: timedOut ? 'timeout' : 'network_error', error: timedOut ? `Page exceeded the ${timeoutMs} ms retrieval deadline.` : (error?.message || 'Network error') });
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (!location) return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'http_error', error: 'Redirect without a Location header.' });
        if (hop === maxRedirects) return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'too_many_redirects', error: `More than ${maxRedirects} redirects.` });
        try {
          current = new URL(location, current).toString();
        } catch {
          return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'http_error', error: 'Redirect Location header was not a valid URL.' });
        }
        continue;
      }

      if (!response.ok) {
        return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'http_error', error: `HTTP ${response.status} ${response.statusText || ''}`.trim() });
      }

      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (contentType && !READABLE_TYPES.includes(contentType)) {
        return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'unsupported_type', error: `Content-Type "${contentType}" is not readable text.` });
      }
      const declaredLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'too_large', error: `Page declares ${declaredLength} bytes, over the ${maxBytes}-byte cap.` });
      }

      // Stream with a hard byte cap; abort as soon as the cap is crossed.
      const chunks = [];
      let received = 0;
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > maxBytes) {
            try { await reader.cancel(); } catch { /* already closed */ }
            return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'too_large', error: `Page exceeded the ${maxBytes}-byte download cap.` });
          }
          chunks.push(value);
        }
      }
      const buffer = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.byteLength; }

      const charset = (response.headers.get('content-type') || '').match(/charset=([^\s;]+)/i)?.[1]?.replace(/["']/g, '');
      const body = decodeBody(buffer, charset);

      if (contentType === 'text/plain') {
        const text = body.trim().slice(0, maxLength);
        if (text.length < 40) return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'empty_page', error: 'The page contained no usable text.' });
        return { ok: true, url, finalUrl: current, httpStatus: response.status, title: null, text, bytes: received, reason: 'fetched', durationMs: Date.now() - startedAt };
      }

      const { title, text } = htmlToText(body, { maxLength });
      if (text.length < 40) {
        return failure({ url, finalUrl: current, httpStatus: response.status, reason: 'empty_page', error: 'No readable article text could be extracted.' });
      }
      return { ok: true, url, finalUrl: current, httpStatus: response.status, title, text, bytes: received, reason: 'fetched', durationMs: Date.now() - startedAt };
    }
    return failure({ url, reason: 'too_many_redirects', error: `More than ${maxRedirects} redirects.` });
  } catch (error) {
    return failure({ url, reason: 'network_error', error: error?.message || 'Unexpected retrieval error.' });
  }
};

const decodeBody = (buffer, charset) => {
  const label = String(charset || 'utf-8').toLowerCase().replace(/["']/g, '');
  const aliases = { 'utf8': 'utf-8', 'unicode-1-1-utf-8': 'utf-8', 'iso-8859-1': 'windows-1252', 'latin1': 'windows-1252' };
  const normalized = aliases[label] || label;
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
};
