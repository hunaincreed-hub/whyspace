// Creator Studio — shared job contract.
// One source of truth for job statuses, kinds, and request validation, shared
// by the store, the generation service, the router, and the browser view —
// the same shape orbit/taskContract.mjs gives to Orbit tasks.

export const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

export const TERMINAL_STATUSES = Object.freeze([
  JOB_STATUS.COMPLETED,
  JOB_STATUS.FAILED,
  JOB_STATUS.CANCELLED
]);

export const JOB_KINDS = Object.freeze({
  IMAGE: 'image',
  VIDEO: 'video',
  PRESENTATION: 'presentation',
  DOCUMENT: 'document'
});

export const JOB_KIND_LIST = Object.freeze([
  JOB_KINDS.IMAGE,
  JOB_KINDS.VIDEO,
  JOB_KINDS.PRESENTATION,
  JOB_KINDS.DOCUMENT
]);

// Generation settings are an ALLOWLIST per kind: anything a client sends
// outside these keys is dropped before it can reach a provider, so a stale or
// hostile payload can never change how a provider is called.
export const SETTINGS_ALLOWLIST = Object.freeze({
  image: Object.freeze(['size', 'model']),
  video: Object.freeze([]),
  presentation: Object.freeze([]),
  document: Object.freeze([])
});

// Standard GPT-image sizes (docs: "The standard sizes 1024x1024, 1536x1024,
// and 1024x1536 are supported by the GPT image models").
export const IMAGE_SIZES = Object.freeze(['1024x1024', '1536x1024', '1024x1536']);
// Only models verified BOTH in OpenAI's documented images/generations enum and
// against this key's GET /v1/models (dall-e-2/3 are absent for this org; the
// GPT image family is present). gpt-image-1-mini is the cheapest listed image
// model. Adding a model here is a code change, never a guess from the client.
export const IMAGE_MODELS = Object.freeze(['gpt-image-1-mini']);

export const PROMPT_MAX_CHARS = 4000;

export const isTerminal = (status) => TERMINAL_STATUSES.includes(status);

export const validatePrompt = (prompt) => {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { ok: false, error: 'A prompt is required.' };
  }
  if (prompt.length > PROMPT_MAX_CHARS) {
    return { ok: false, error: `The prompt must be at most ${PROMPT_MAX_CHARS} characters.` };
  }
  return { ok: true, prompt: prompt.trim() };
};

export const normaliseSettings = (kind, settings) => {
  const allowlist = SETTINGS_ALLOWLIST[kind];
  if (!allowlist) return { ok: false, error: `Unknown creation kind "${kind}".` };
  if (settings !== undefined && settings !== null && (typeof settings !== 'object' || Array.isArray(settings))) {
    return { ok: false, error: 'Settings must be a plain object.' };
  }
  const input = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const normalised = {};
  for (const key of allowlist) {
    if (Object.hasOwn(input, key) && input[key] != null) normalised[key] = input[key];
  }
  if (kind === JOB_KINDS.IMAGE) {
    if (normalised.size !== undefined && !IMAGE_SIZES.includes(normalised.size)) {
      return { ok: false, error: `Unsupported image size "${String(normalised.size)}".` };
    }
    if (normalised.model !== undefined && !IMAGE_MODELS.includes(normalised.model)) {
      return { ok: false, error: `Unsupported image model "${String(normalised.model)}".` };
    }
    normalised.size = normalised.size || IMAGE_SIZES[0];
    normalised.model = normalised.model || IMAGE_MODELS[0];
  }
  return { ok: true, settings: normalised };
};

export const validateJobRequest = ({ kind, prompt, settings } = {}) => {
  if (!JOB_KIND_LIST.includes(kind)) {
    return { ok: false, error: `Unknown creation kind "${String(kind)}".` };
  }
  const validPrompt = validatePrompt(prompt);
  if (!validPrompt.ok) return validPrompt;
  const validSettings = normaliseSettings(kind, settings);
  if (!validSettings.ok) return validSettings;
  return { ok: true, kind, prompt: validPrompt.prompt, settings: validSettings.settings };
};
