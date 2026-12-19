// Per-provider model selection helpers: the ONE validation rule for model
// names, the per-owner storage keys, and the pure rules that turn a provider's
// model listing plus the user's stored choice into picker options.
//
// This module is DOM-free and I/O-free so `node --test` can cover the rules
// that matter most:
//   - a stored value that is not a plausible model name is ignored (it is
//     never sent upstream, and never silently replaced by another name),
//   - the user's selection is ALWAYS present in the list, flagged honestly
//     when it is missing from the current listing, and
//   - nothing here ever invents a selection: with no stored choice the
//     provider's configured default is what will run.

// Must stay in sync with MODEL_NAME_PATTERN/MODEL_NAME_MAX in
// server/aiProviders.mjs — the browser pre-checks, the server enforces.
export const MODEL_NAME_MAX = 120;
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/;

export const isSelectableModelName = (value) => {
  const name = String(value ?? '').trim();
  return name.length > 0 && name.length <= MODEL_NAME_MAX && MODEL_NAME_PATTERN.test(name);
};

// Same key shape as the theme and provider preferences: one value per
// provider per signed-in owner (or guest), stored in this browser only.
// The value is a model name — never a secret, never a key.
export const modelStorageKey = (providerId, ownerKey) =>
  `whyspace-ai-model:${String(providerId || 'ollama')}:${String(ownerKey || 'guest')}`;

export const readStoredModel = (storage, key) => {
  try {
    const value = storage?.getItem(key);
    return isSelectableModelName(value) ? String(value).trim() : '';
  } catch {
    return '';
  }
};

export const writeStoredModel = (storage, key, value) => {
  if (!isSelectableModelName(value)) return false;
  try {
    storage?.setItem(key, String(value).trim());
    return true;
  } catch {
    return false; // private mode / quota: the choice stays session-only
  }
};

// What the listing means for a provider, in the settings UI's own words.
// The cloud host is named per provider (Gemini models live on Google's cloud,
// Groq models on Groq's) — never a generic "the cloud" and never the wrong
// host. Unknown hosts fall back to an honest generic label.
const CLOUD_HOST_LABELS = Object.freeze({
  gemini: 'Hosted by Google Gemini',
  groq: 'Hosted by Groq'
});
export const modelLocationLabel = (location, providerId = '') => {
  if (location === 'cloud') {
    return Object.prototype.hasOwnProperty.call(CLOUD_HOST_LABELS, providerId)
      ? CLOUD_HOST_LABELS[providerId]
      : 'Hosted by the cloud provider';
  }
  if (location === 'local') return 'Installed on this computer';
  return 'Models for this provider';
};

// Verified availability of a model, carried through from the server's
// snapshot (server/gemini.mjs GEMINI_MODEL_STATUS → `availability` on each
// listing entry / `modelStatus` on a health answer). Only states the user
// can ACT on get a suffix:
//   QUOTA_EXHAUSTED         → "free quota used up"    (429, wait or switch)
//   TEMPORARILY_UNAVAILABLE → "temporarily unavailable" (503/500/timeout)
//   UNSUPPORTED             → "not offered"           (confirmed 404)
//   NOT_LISTED              → "not in the current model list"
// WORKING and UNVERIFIED stay clean: an unverified model is never CLAIMED
// available, it is simply not annotated — and providers that carry no
// availability field (Ollama, Groq) render exactly as before.
const MODEL_AVAILABILITY_LABELS = Object.freeze({
  QUOTA_EXHAUSTED: 'free quota used up',
  TEMPORARILY_UNAVAILABLE: 'temporarily unavailable',
  UNSUPPORTED: 'not offered',
  NOT_LISTED: 'not in the current model list'
});
export const modelAvailabilityLabel = (availability) => (
  Object.prototype.hasOwnProperty.call(MODEL_AVAILABILITY_LABELS, availability)
    ? MODEL_AVAILABILITY_LABELS[availability]
    : ''
);
// The exact suffix appended to a picker option (empty string = no change).
export const modelAvailabilitySuffix = (availability) => {
  const label = modelAvailabilityLabel(availability);
  return label ? ` — ${label}` : '';
};

// Build the picker options for ONE provider from its listing.
//
//   options  – unique, in listing order, then any stored/default name that is
//              missing from the listing so the current selection can never
//              vanish from the control;
//   active   – what the control should show: the stored selection, else the
//              provider's configured default (what the server would run), else
//              the first listed model, else nothing;
//   listed   – whether a value appears in the current listing (the UI renders
//              "not in the current list" for false — it never drops the row);
//   selectionMissing – the stored selection is not in this listing: a warning
//              the UI shows, never a reason to change the selection.
export const buildModelOptions = ({ models = [], selected = '', defaultModel = '' } = {}) => {
  const names = [];
  const availabilityByName = new Map();
  for (const entry of models) {
    const name = String(entry?.name ?? entry ?? '').trim();
    if (isSelectableModelName(name) && !names.includes(name)) {
      names.push(name);
      // Availability is metadata, never a filter: an annotated model still
      // appears (the suffix says why it may not work); a provider without
      // the field simply carries null.
      if (entry && typeof entry === 'object' && typeof entry.availability === 'string') {
        availabilityByName.set(name, entry.availability);
      }
    }
  }
  const stored = isSelectableModelName(selected) ? String(selected).trim() : '';
  const fallback = isSelectableModelName(defaultModel) ? String(defaultModel).trim() : '';

  const values = [...names];
  for (const extra of [stored, fallback]) {
    if (extra && !values.includes(extra)) values.push(extra);
  }

  const options = values.map((value) => ({
    value,
    listed: names.includes(value),
    isDefault: Boolean(fallback) && value === fallback,
    isSelected: Boolean(stored) && value === stored,
    availability: availabilityByName.get(value) ?? null
  }));

  const active = stored || fallback || names[0] || '';
  return {
    options,
    active,
    selectionMissing: Boolean(stored) && !names.includes(stored),
    empty: names.length === 0
  };
};

// --- Composer model selector (pure rules) -----------------------------------
// Grouping, status derivation and chip copy for the in-chat selector. Same
// contract as the rest of this module: DOM-free, I/O-free, and it NEVER
// invents a fact. Every status below is derived from data the server already
// reports (GET /api/ai/health, GET /api/ai/models) — a model is "available"
// only because a probe said so, never because a name appeared in a list.

// The status vocabulary the selector may show. It maps 1:1 onto the states
// the spec demands, in the module's own words:
//   available        configured AND the health probe answered ONLINE
//   not-configured   no credential/daemon config for this provider
//   auth-failed      the provider rejected the credential (401/403)
//   rate-limited     provider asked us to wait (429 / free quota used up)
//   unavailable      reachable config, but the provider is offline/right now
//   model-missing    local model not installed on this machine
//   unknown          no probe has run yet — never dressed up as "available"
export const MODEL_STATUS = Object.freeze({
  AVAILABLE: 'available',
  NOT_CONFIGURED: 'not-configured',
  AUTH_FAILED: 'auth-failed',
  RATE_LIMITED: 'rate-limited',
  UNAVAILABLE: 'unavailable',
  NOT_OFFERED: 'not-offered',
  MODEL_MISSING: 'model-missing',
  UNKNOWN: 'unknown'
});

// Short, honest labels — no capability claims, no performance words.
const MODEL_STATUS_LABELS = Object.freeze({
  [MODEL_STATUS.AVAILABLE]: 'Available',
  [MODEL_STATUS.NOT_CONFIGURED]: 'Not configured',
  [MODEL_STATUS.AUTH_FAILED]: 'Auth failed',
  [MODEL_STATUS.RATE_LIMITED]: 'Rate limited',
  [MODEL_STATUS.UNAVAILABLE]: 'Temporarily unavailable',
  [MODEL_STATUS.NOT_OFFERED]: 'Not offered',
  [MODEL_STATUS.MODEL_MISSING]: 'Not installed',
  [MODEL_STATUS.UNKNOWN]: 'Status unknown'
});
export const modelStatusLabel = (status) => (
  Object.prototype.hasOwnProperty.call(MODEL_STATUS_LABELS, status)
    ? MODEL_STATUS_LABELS[status]
    : MODEL_STATUS_LABELS[MODEL_STATUS.UNKNOWN]
);

// Tone drives the CSS `data-tone` attribute only (ok / warn / error / muted).
export const modelStatusTone = (status) => {
  if (status === MODEL_STATUS.AVAILABLE) return 'ok';
  if (status === MODEL_STATUS.UNKNOWN) return 'muted';
  if (status === MODEL_STATUS.NOT_CONFIGURED || status === MODEL_STATUS.MODEL_MISSING || status === MODEL_STATUS.NOT_OFFERED) return 'warn';
  return 'error';
};

// Health codes → status. Prefix matching keeps this honest for codes added
// later (any *_UNAUTHORIZED is an auth failure, whatever provider owns it).
const CODE_STATUS_RULES = [
  ['AI_PROVIDER_NOT_CONFIGURED', MODEL_STATUS.NOT_CONFIGURED],
  ['OLLAMA_MODEL_NOT_FOUND', MODEL_STATUS.MODEL_MISSING]
];
const codeStatus = (code) => {
  const value = String(code || '').trim();
  if (!value) return null;
  for (const [exact, status] of CODE_STATUS_RULES) if (value === exact) return status;
  if (value.endsWith('UNAUTHORIZED')) return MODEL_STATUS.AUTH_FAILED;
  if (value.endsWith('RATE_LIMITED')) return MODEL_STATUS.RATE_LIMITED;
  if (value.endsWith('MODEL_NOT_FOUND')) return MODEL_STATUS.MODEL_MISSING;
  if (value.endsWith('OFFLINE') || value.endsWith('UNAVAILABLE') || value.endsWith('TIMEOUT')) return MODEL_STATUS.UNAVAILABLE;
  return null;
};

// The ONE derivation: a health answer (+ optional listing annotation) → a
// status the selector may display.
//
//   health       – GET /api/ai/health payload (or null when never probed);
//                  `modelStatus` (when the probe named a model) is treated as
//                  the model-specific availability;
//   availability – the model's verified listing annotation, if any
//                  (GEMINI_MODEL_STATUS snapshot: QUOTA_EXHAUSTED etc.).
//
// Precedence: an explicit health CODE wins first (it is the live, classified
// answer — not configured, auth failed, rate limited, offline, not
// installed), then the model-specific availability (a snapshot QUOTA on one
// model is not erased by a provider-level ONLINE probe), then the health
// status word, then "unknown". A listing alone is what a PROVIDER publishes,
// not proof this account can use it, so it is never rendered as "available".
export const deriveModelStatus = (input = {}) => {
  const { health = null, availability = null } = input || {};
  const fromCode = codeStatus(health?.code);
  if (fromCode) return fromCode;
  const effective = typeof health?.modelStatus === 'string' && health.modelStatus ? health.modelStatus : availability;
  if (effective === 'QUOTA_EXHAUSTED') return MODEL_STATUS.RATE_LIMITED;
  if (effective === 'TEMPORARILY_UNAVAILABLE') return MODEL_STATUS.UNAVAILABLE;
  if (effective === 'UNSUPPORTED') return MODEL_STATUS.NOT_OFFERED;
  if (String(health?.status || '').toUpperCase() === 'ONLINE') return MODEL_STATUS.AVAILABLE;
  if (String(health?.status || '').toUpperCase() === 'OFFLINE') return MODEL_STATUS.UNAVAILABLE;
  return MODEL_STATUS.UNKNOWN;
};

// Group flat model listings by provider, preserving the caller's order (the
// server's registry order) and dropping nothing a caller sent: an empty
// provider stays visible so its group header can explain WHY (offline, not
// configured) instead of the model silently vanishing.
export const groupModelsByProvider = (listings = []) => {
  const groups = [];
  const index = new Map();
  for (const listing of Array.isArray(listings) ? listings : []) {
    if (!listing || typeof listing !== 'object') continue;
    const providerId = String(listing.providerId || '').trim();
    if (!providerId) continue;
    let group = index.get(providerId);
    if (!group) {
      group = {
        providerId,
        providerLabel: String(listing.providerLabel || providerId),
        location: listing.location || null,
        defaultModel: String(listing.defaultModel || ''),
        keyEnv: listing.keyEnv || null,
        discovery: listing.discovery || 'UNSUPPORTED',
        providerStatus: listing.status || null,
        providerCode: listing.code || null,
        providerMessage: listing.message || null,
        models: []
      };
      index.set(providerId, group);
      groups.push(group);
    }
    const models = Array.isArray(listing.models) ? listing.models : [];
    for (const entry of models) {
      const name = String(entry?.name ?? entry ?? '').trim();
      if (!isSelectableModelName(name)) continue;
      if (group.models.some((existing) => existing.name === name)) continue;
      group.models.push({
        name,
        availability: typeof entry?.availability === 'string' ? entry.availability : null,
        capabilities: Array.isArray(entry?.capabilities) ? entry.capabilities.filter((cap) => typeof cap === 'string' && cap) : [],
        size: typeof entry?.size === 'number' ? entry.size : null,
        parameterSize: typeof entry?.parameterSize === 'string' ? entry.parameterSize : null,
        quantization: typeof entry?.quantization === 'string' ? entry.quantization : null
      });
    }
    group.count = group.models.length;
  }
  return groups;
};

// Capability copy from VERIFIED listing data only. Unknown keys fall back to
// a title-cased rendering of the string the server actually sent — that is
// formatting, not invention. Nothing is ever added that the listing did not
// carry.
const CAPABILITY_LABELS = Object.freeze({
  'text-generation': 'Text',
  thinking: 'Thinking',
  vision: 'Vision',
  tools: 'Tools'
});
export const capabilitySummary = (capabilities = []) => {
  const list = Array.isArray(capabilities) ? capabilities : [];
  const labels = list
    .filter((cap) => typeof cap === 'string' && cap.trim())
    .map((cap) => (Object.prototype.hasOwnProperty.call(CAPABILITY_LABELS, cap) ? CAPABILITY_LABELS[cap] : cap.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())))
    .filter(Boolean);
  return [...new Set(labels)].join(' · ');
};

// The composer chip's text: the selected model, else the provider's
// configured default (what WOULD run), else the provider name. Never a
// capability claim, never a status — the status lives in the dropdown.
export const modelChipLabel = ({ model = '', defaultModel = '', providerLabel = '' } = {}) => {
  const selected = isSelectableModelName(model) ? String(model).trim() : '';
  const fallback = isSelectableModelName(defaultModel) ? String(defaultModel).trim() : '';
  return selected || fallback || String(providerLabel || '').trim() || 'Select model';
};

// The composer chip's SHORT badge: the version/size token inside the selected
// model's name (llama-3.3-70b… → "3.3", gemma3 → "3"), else the name's first
// word, else the full label (provider name / "Select model"). The full name
// stays available via modelChipLabel for the chip's title/aria — this is only
// the compact visual text that keeps the chip inside its slot next to send.
export const modelChipBadge = ({ model = '', defaultModel = '', providerLabel = '' } = {}) => {
  const label = modelChipLabel({ model, defaultModel, providerLabel });
  const selected = isSelectableModelName(model) ? String(model).trim() : '';
  const fallback = isSelectableModelName(defaultModel) ? String(defaultModel).trim() : '';
  if (!selected && !fallback) return label; // provider name or the prompt
  const version = label.match(/\d+(?:\.\d+)+|\d+/);
  if (version) return version[0];
  const head = label.split(/[^A-Za-z0-9]+/).find(Boolean) || label;
  return head.slice(0, 12);
};

// Per-conversation memory: which provider + model THIS conversation used.
// The conversations table has a single TEXT `model` column, so the pair is
// recorded as `provider|model` (a shape no model name can contain — `|` is
// outside MODEL_NAME_PATTERN). Legacy rows hold a bare model name: they
// decode with an EMPTY provider, and the caller keeps its current selection
// rather than guessing which provider that old name belonged to.
//
// Nothing here mutates anything: encode/decode are pure so `node --test` can
// pin the round-trip and the legacy behaviour.
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const encodeConversationSelection = ({ provider = '', model = '' } = {}) => {
  const providerId = String(provider ?? '').trim();
  const knownProvider = PROVIDER_ID_PATTERN.test(providerId) ? providerId : '';
  const modelName = isSelectableModelName(model) ? String(model).trim() : '';
  if (!knownProvider && !modelName) return '';
  if (!knownProvider) return modelName;   // model only: caller keeps its provider
  return `${knownProvider}|${modelName}`; // model may be '' = provider's default
};

export const decodeConversationSelection = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return { provider: '', model: '' };
  const separator = raw.indexOf('|');
  if (separator === -1) {
    // Legacy plain model name: no provider recorded, so report none.
    return { provider: '', model: isSelectableModelName(raw) ? raw : '' };
  }
  const provider = raw.slice(0, separator);
  const model = raw.slice(separator + 1);
  return {
    provider: PROVIDER_ID_PATTERN.test(provider) ? provider : '',
    model: isSelectableModelName(model) ? model : ''
  };
};
