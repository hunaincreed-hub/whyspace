// Creator Studio — provider registry.
// Providers are plain objects behind ONE interface:
//
//   { id, label, kind, configured, requires, generate({ prompt, settings, signal }) }
//     → { bytes: Buffer, mime, ext, meta }
//
// Nothing in the Studio knows how a provider works: adding a future image or
// video provider means registering one more object here, never touching the
// router, service, store, or UI. Discovery reports booleans and env-var NAMES
// only — API keys never leave the server, in any form.
//
// Verified configuration (see the completion report): OPENAI_API_KEY is set in
// .env, so the OpenAI images adapter is registered. NO video provider
// credential exists in this environment, so video has ZERO registered
// providers and reports exactly what would need to be configured. Local
// presentation/document generation needs no credential at all.

import { buildPptx } from './pptx.mjs';
import { buildPdf } from './pdf.mjs';
import { IMAGE_MODELS, IMAGE_SIZES } from './contract.mjs';

export class ProviderError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.details = details;
  }
}

// Never let a provider error echo a credential back into a job record.
const redactSecrets = (text, secrets) => {
  let clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  for (const secret of secrets) {
    if (secret && secret.length >= 8) clean = clean.split(secret).join('[redacted]');
  }
  return clean.replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]');
};

// --- OpenAI image adapter ---------------------------------------------------
// Uses the documented images/generations endpoint. Only models/sizes from the
// contract allowlist are ever sent; the client cannot pass arbitrary values.
//
// `response_format` is NOT sent: OpenAI's current docs mark it "legacy ... for
// retired image models" and the live endpoint rejects it with
// "Unknown parameter: 'response_format'" (verified against the real API).
// The documented response carries `data[0].b64_json` (GPT image models' and
// our default path) and may instead carry `data[0].url` (URLs are valid for
// 60 minutes per the docs) — BOTH shapes are handled.
const OPENAI_IMAGES_URL = 'https://api.openai.com/v1/images/generations';

export const createOpenaiImageProvider = ({ env, fetchImpl }) => ({
  id: 'openai-image',
  label: 'OpenAI Images',
  kind: 'image',
  // OpenAI's images endpoint takes an explicit `size`, so the Studio size
  // setting really is applied for this provider.
  honorsSize: true,
  get configured() { return Boolean(env.OPENAI_API_KEY); },
  requires: ['OPENAI_API_KEY'],
  generate: async ({ prompt, settings = {}, signal }) => {
    const key = env.OPENAI_API_KEY;
    if (!key) {
      throw new ProviderError('PROVIDER_NOT_CONFIGURED', 'Image generation is not configured: OPENAI_API_KEY is missing.');
    }
    const model = IMAGE_MODELS.includes(settings.model) ? settings.model : IMAGE_MODELS[0];
    const size = IMAGE_SIZES.includes(settings.size) ? settings.size : IMAGE_SIZES[0];

    let response;
    try {
      response = await fetchImpl(OPENAI_IMAGES_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, prompt, n: 1, size }),
        signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      throw new ProviderError('PROVIDER_ERROR', `The image provider could not be reached: ${redactSecrets(error?.message, [key])}`);
    }

    if (!response.ok) {
      let detail = '';
      try {
        const payload = await response.json();
        detail = payload?.error?.message || '';
      } catch { /* non-JSON error body */ }
      throw new ProviderError(
        'PROVIDER_ERROR',
        redactSecrets(detail || `The image provider returned HTTP ${response.status}.`, [key]),
        { status: response.status }
      );
    }

    const payload = await response.json();
    const datum = payload?.data?.[0];
    let bytes = null;
    let mime = 'image/png';
    let ext = 'png';

    if (datum?.b64_json) {
      bytes = Buffer.from(datum.b64_json, 'base64');
    } else if (datum?.url) {
      // The URL comes FROM the API response (docs: valid for 60 minutes).
      // Only https URLs are followed, and the download is abortable by the
      // same cancel/timeout signal as the generation call.
      let downloadUrl;
      try { downloadUrl = new URL(datum.url); } catch { downloadUrl = null; }
      if (!downloadUrl || downloadUrl.protocol !== 'https:') {
        throw new ProviderError('PROVIDER_ERROR', 'The image provider returned an unusable image URL.');
      }
      let imageResponse;
      try {
        imageResponse = await fetchImpl(downloadUrl.href, { signal });
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        throw new ProviderError('PROVIDER_ERROR', `The generated image could not be downloaded: ${redactSecrets(error?.message, [key])}`);
      }
      if (!imageResponse.ok) {
        throw new ProviderError('PROVIDER_ERROR', `The generated image download failed (HTTP ${imageResponse.status}).`);
      }
      bytes = Buffer.from(await imageResponse.arrayBuffer());
      const contentType = String(imageResponse.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType.includes('jpeg') || contentType.includes('jpg')) { mime = 'image/jpeg'; ext = 'jpg'; }
      else if (contentType.includes('webp')) { mime = 'image/webp'; ext = 'webp'; }
    }

    if (!bytes?.length) throw new ProviderError('PROVIDER_ERROR', 'The image provider returned no image data.');
    return { bytes, mime, ext, meta: { model, size, provider: 'openai-image' } };
  }
});

// --- Cloudflare Workers AI image adapter -------------------------------------
// FLUX.1 [schnell] through Cloudflare's documented REST endpoint:
//   POST /accounts/{id}/ai/run/@cf/black-forest-labs/flux-1-schnell
// Free tier (docs: Workers AI pricing): 10,000 Neurons per day per ACCOUNT —
// shared by every user of this app — resetting 00:00 UTC. This model spends
// ~57.6 Neurons per image at the documented default of four steps
// (4 tiles x 4.80 + 4 steps x 9.60), i.e. roughly 170 images per day.
//
// The model's published input schema is EXACTLY { prompt, steps } with
// additionalProperties:false — there is NO size/width/height parameter. The
// Studio size setting is therefore accepted but never sent (an extra key
// would be rejected by the schema); the ACTUAL output geometry is measured
// from the returned bytes and reported in meta. The same schema caps prompts
// at 2048 characters, so a longer prompt fails honestly BEFORE any request.
//
// Nothing here ever falls back to another provider or model: a failure is a
// failure. Credentials stay server-side; every error is redacted.
export const CF_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const CF_API_BASE = 'https://api.cloudflare.com/client/v4/accounts';
const CF_PROMPT_MAX_CHARS = 2048;
const CF_IMAGE_STEPS = 4; // documented default; more steps cost more Neurons and cut daily volume

// Magic-byte sniffing: the bytes decide the type, never a declared header.
const sniffImageType = (bytes) => {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
};

// Real output geometry: PNG stores width/height at fixed IHDR offsets; JPEG
// carries it in the first SOF segment. Returns null when unreadable — meta
// then simply omits size rather than inventing one.
const measureImageSize = (bytes) => {
  const type = sniffImageType(bytes);
  if (type?.mime === 'image/png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (type?.mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xff) { offset += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
      offset += 2 + length;
    }
  }
  return null;
};

export const createCloudflareImageProvider = ({ env, fetchImpl }) => ({
  id: 'cloudflare-image',
  label: 'Cloudflare Workers AI',
  kind: 'image',
  // FLUX.1 Schnell's published schema has NO size/width/height parameter
  // (additionalProperties:false), so the Studio size setting is accepted but
  // never sent — the model chooses the output dimensions. The UI must say
  // so instead of pretending the selection was applied.
  honorsSize: false,
  get configured() {
    return Boolean(String(env.CF_ACCOUNT_ID ?? '').trim() && String(env.CF_WORKERS_AI_API_TOKEN ?? '').trim());
  },
  requires: ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN'],
  generate: async ({ prompt, settings = {}, signal }) => {
    const accountId = String(env.CF_ACCOUNT_ID ?? '').trim();
    const token = String(env.CF_WORKERS_AI_API_TOKEN ?? '').trim();
    if (!accountId || !token) {
      throw new ProviderError(
        'PROVIDER_NOT_CONFIGURED',
        'Image generation is not configured: CF_ACCOUNT_ID and CF_WORKERS_AI_API_TOKEN are missing. Create a free Cloudflare account (no payment method required), mint an API token with Workers AI permission, add both values to .env and restart WHYspace.'
      );
    }
    const text = String(prompt ?? '').trim();
    if (!text) throw new ProviderError('PROVIDER_ERROR', 'A prompt is required.');
    if (text.length > CF_PROMPT_MAX_CHARS) {
      throw new ProviderError(
        'PROVIDER_ERROR',
        `This prompt is ${text.length} characters; the image model accepts at most ${CF_PROMPT_MAX_CHARS}. Shorten the prompt and try again.`,
        { reason: 'prompt_too_long', promptLength: text.length, limit: CF_PROMPT_MAX_CHARS }
      );
    }
    // settings.size belongs to the Studio contract but the published schema
    // takes no geometry (additionalProperties:false), and settings.model never
    // selects a different model here — this adapter runs exactly one model.
    const body = { prompt: text, steps: CF_IMAGE_STEPS };
    const url = `${CF_API_BASE}/${encodeURIComponent(accountId)}/ai/run/${CF_IMAGE_MODEL}`;

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      const detail = redactSecrets(error?.message, [token]);
      throw new ProviderError(
        'PROVIDER_ERROR',
        `The image provider could not be reached — check the server's internet connection and try again.${detail ? ` Detail: ${detail}` : ''}`,
        { reason: 'network' }
      );
    }

    const upstreamMessages = (payload) => (Array.isArray(payload?.errors)
      ? payload.errors.map((entry) => entry?.message).filter(Boolean).join(' ')
      : '');

    let payload = null;
    if (!response.ok) {
      try { payload = await response.json(); } catch { /* non-JSON error body */ }
      const upstream = redactSecrets(upstreamMessages(payload), [token]);
      const retryAfter = response.headers?.get?.('retry-after');
      // Developer diagnostics ride along in details; the user-facing message
      // stays actionable and never contains credentials or raw payloads.
      const details = { status: response.status, ...(retryAfter ? { retryAfter } : {}), ...(upstream ? { upstream } : {}) };
      let message;
      if (response.status === 429) {
        // Cloudflare uses 429 for BOTH burst rate limits and free-tier quota
        // exhaustion and does not distinguish them in the response, so the
        // message names both possibilities — it never guesses which one.
        message = 'Cloudflare rate-limited the request, or the free daily quota is exhausted (both arrive as HTTP 429; the free allowance resets at 00:00 UTC). Try again later.';
        if (upstream) message += ` ${upstream}`;
        if (retryAfter) message += ` Retry after ${retryAfter} seconds.`;
      } else if (response.status === 401 || response.status === 403) {
        message = `Cloudflare rejected the API token (HTTP ${response.status}): the token is invalid, expired, or lacks Workers AI permission. A maintainer must update CF_ACCOUNT_ID / CF_WORKERS_AI_API_TOKEN on the server.`;
      } else if (response.status >= 500) {
        message = `Cloudflare's image service is temporarily unavailable (HTTP ${response.status}). Try again in a few minutes.`;
        if (upstream) message += ` ${upstream}`;
      } else {
        message = `Cloudflare could not run this request (HTTP ${response.status}).${upstream ? ` ${upstream}` : ''}`;
      }
      throw new ProviderError('PROVIDER_ERROR', redactSecrets(message, [token]), details);
    }

    try {
      payload = await response.json();
    } catch {
      throw new ProviderError('PROVIDER_ERROR', 'Cloudflare returned a response that is not JSON instead of an image.', { status: response.status, reason: 'non_json' });
    }

    const image = payload?.result?.image;
    if (typeof image !== 'string' || !image.trim()) {
      const upstream = redactSecrets(upstreamMessages(payload), [token]);
      throw new ProviderError(
        'PROVIDER_ERROR',
        redactSecrets(upstream || 'Cloudflare returned no image data for this prompt — try again or rephrase.', [token]),
        { reason: 'empty_image', ...(upstream ? { upstream } : {}) }
      );
    }

    const bytes = Buffer.from(image, 'base64');
    if (!bytes.length) throw new ProviderError('PROVIDER_ERROR', 'Cloudflare returned no image data for this prompt.', { reason: 'empty_image' });
    const type = sniffImageType(bytes);
    if (!type) {
      throw new ProviderError('PROVIDER_ERROR', 'Cloudflare returned data that is not a recognizable image.', { reason: 'invalid_image' });
    }

    const geometry = measureImageSize(bytes);
    const meta = { model: CF_IMAGE_MODEL, provider: 'cloudflare-image', steps: CF_IMAGE_STEPS };
    if (geometry) meta.size = `${geometry.width}x${geometry.height}`;
    return { bytes, mime: type.mime, ext: type.ext, meta };
  }
});

// --- Prompt parsing (pure, unit-tested) -------------------------------------
// Presentation outline: first non-empty line is the deck title; blank lines
// separate slides; each slide's first line is its title; "- "/"* " lines are
// bullets. This is the syntax the UI placeholder documents to the user.
export const parseOutline = (prompt) => {
  const lines = String(prompt || '').split(/\r?\n/);
  const titleIndex = lines.findIndex((line) => line.trim());
  if (titleIndex < 0) return { title: 'Presentation', slides: [] };
  const title = lines[titleIndex].replace(/^#{1,6}\s+/, '').trim() || 'Presentation';
  const rest = lines.slice(titleIndex + 1).join('\n');
  const blocks = rest.split(/\n[ \t]*\n/).map((block) => block.split(/\r?\n/).filter((line) => line.trim()));
  const slides = [];
  for (const block of blocks) {
    if (!block.length) continue;
    // A block that STARTS with a bullet has no title line of its own — the
    // whole block belongs to the deck-title slide (never consume a bullet as
    // if it were a slide title).
    const bulletFirst = /^[-*]\s+/.test(block[0].trim());
    const slideTitle = bulletFirst ? title : block[0].replace(/^#{1,6}\s+/, '').trim() || title;
    const bullets = (bulletFirst ? block : block.slice(1))
      .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
      .filter(Boolean);
    slides.push({ title: slideTitle, bullets });
  }
  if (!slides.length) slides.push({ title, bullets: [] });
  return { title, slides };
};

// Document outline: first non-empty line is the title; "# "/"## " lines are
// headings; "- "/"* " lines are bullets; consecutive plain lines form one
// paragraph; blank lines separate paragraphs.
export const parseDocument = (prompt) => {
  const lines = String(prompt || '').split(/\r?\n/);
  const titleIndex = lines.findIndex((line) => line.trim());
  if (titleIndex < 0) return { title: 'Document', blocks: [] };
  const title = lines[titleIndex].replace(/^#{1,6}\s+/, '').trim() || 'Document';
  const blocks = [{ type: 'title', text: title }];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'para', text: paragraph.join(' ') });
    paragraph = [];
  };
  for (const raw of lines.slice(titleIndex + 1)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) { flush(); blocks.push({ type: 'heading', text: heading[1].trim() }); continue; }
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) { flush(); blocks.push({ type: 'bullet', text: bullet[1].trim() }); continue; }
    paragraph.push(line);
  }
  flush();
  return { title, blocks };
};

const createLocalPresentationProvider = () => ({
  id: 'local',
  label: 'Built-in (local)',
  kind: 'presentation',
  configured: true,
  requires: [],
  generate: async ({ prompt }) => {
    const outline = parseOutline(prompt);
    const bytes = buildPptx({ title: outline.title, slides: outline.slides });
    if (!bytes.length) throw new ProviderError('PROVIDER_ERROR', 'The presentation could not be built.');
    return {
      bytes, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ext: 'pptx',
      meta: { slides: outline.slides.length, generator: 'local-ooxml', provider: 'local' }
    };
  }
});

const createLocalDocumentProvider = () => ({
  id: 'local',
  label: 'Built-in (local)',
  kind: 'document',
  configured: true,
  requires: [],
  generate: async ({ prompt }) => {
    const document = parseDocument(prompt);
    const bytes = buildPdf({ title: document.title, blocks: document.blocks });
    if (!bytes.length) throw new ProviderError('PROVIDER_ERROR', 'The document could not be built.');
    return {
      bytes, mime: 'application/pdf', ext: 'pdf',
      meta: { blocks: document.blocks.length, generator: 'local-pdf', provider: 'local' }
    };
  }
});

// --- Registry ----------------------------------------------------------------
// Video requirements name REAL providers and their conventional env vars. No
// adapter code is registered for them: an endpoint that has never been
// verified against a live credential must never pretend to exist.
export const VIDEO_REQUIREMENTS = Object.freeze([
  Object.freeze({ provider: 'Replicate', envVar: 'REPLICATE_API_TOKEN' }),
  Object.freeze({ provider: 'Stability AI', envVar: 'STABILITY_API_KEY' }),
  Object.freeze({ provider: 'fal.ai', envVar: 'FAL_KEY' })
]);

export const createProviderRegistry = ({ env = process.env, fetchImpl = globalThis.fetch } = {}) => {
  const byKind = new Map();

  const register = (provider) => {
    const list = byKind.get(provider.kind) || [];
    list.push(provider);
    byKind.set(provider.kind, list);
  };

  // Cloudflare is registered FIRST so that configuring its credentials makes
  // the FREE provider the default for new image jobs. OpenAI stays fully
  // registered and selectable through providerId — and no code path ever
  // moves a job onto a PAID provider unless it was explicitly asked for.
  register(createCloudflareImageProvider({ env, fetchImpl }));
  register(createOpenaiImageProvider({ env, fetchImpl }));
  register(createLocalPresentationProvider());
  register(createLocalDocumentProvider());
  byKind.set('video', []); // no verified video credential exists in this environment

  // Honest not-configured reporting: a job that names a provider gets THAT
  // provider's requirements; an unnamed image job lists every image
  // credential that could satisfy it. With one credential registered the
  // wording matches the original single-provider message exactly.
  const imageNotConfigured = (providers) => {
    const requires = providers.flatMap((entry) => entry.requires);
    const list = requires.length === 1 ? requires[0] : requires.join(', ');
    return {
      ok: false,
      error: 'PROVIDER_NOT_CONFIGURED',
      requires,
      message: `Image generation is not configured: ${list} ${requires.length === 1 ? 'is' : 'are'} missing from .env. Add ${requires.length === 1 ? 'it' : 'them'} and restart WHYspace.`
    };
  };

  const listProviderStatus = () => ([
    { kind: 'image', providers: byKind.get('image').map(({ id, label, configured, requires, honorsSize }) => ({ id, label, configured, requires: [...requires], ...(typeof honorsSize === 'boolean' ? { honorsSize } : {}) })) },
    { kind: 'video', providers: [], requirements: VIDEO_REQUIREMENTS.map((entry) => ({ ...entry })) },
    { kind: 'presentation', providers: byKind.get('presentation').map(({ id, label, configured, requires }) => ({ id, label, configured, requires: [...requires] })) },
    { kind: 'document', providers: byKind.get('document').map(({ id, label, configured, requires }) => ({ id, label, configured, requires: [...requires] })) }
  ]);

  const resolve = (kind, providerId = null) => {
    const providers = byKind.get(kind) || [];
    const selected = providerId
      ? providers.find((entry) => entry.id === providerId)
      : providers.find((entry) => entry.configured);
    // A named provider is either THE answer or honestly missing — it never
    // silently substitutes another provider (paid or otherwise).
    if (selected?.configured) return { ok: true, provider: selected };
    if (kind === 'video') {
      return {
        ok: false,
        error: 'PROVIDER_NOT_CONFIGURED',
        requires: VIDEO_REQUIREMENTS.map((entry) => entry.envVar),
        message: 'Video generation is not configured: no video provider credential was found. Set one of REPLICATE_API_TOKEN, STABILITY_API_KEY or FAL_KEY in .env and restart WHYspace.'
      };
    }
    if (kind === 'image') {
      return imageNotConfigured(selected ? [selected] : providers);
    }
    return {
      ok: false,
      error: 'PROVIDER_NOT_CONFIGURED',
      requires: [],
      message: `No provider is available for "${kind}".`
    };
  };

  return { listProviderStatus, resolve };
};
