// Intelligent context budgeting (Phase 4.4 §4) — the ONE place that decides
// how many input tokens a request may use for the selected provider AND model.
//
// Why a separate module: every provider has a different context window, and
// hardcoding one universal limit either overflows small models or wastes big
// ones. Budgets are resolved PER REQUEST from the highest-trust source
// available, in this priority order:
//
//   1. VERIFIED CONFIGURATION — local providers: the window WHYspace itself
//      sets upstream (Ollama num_ctx) IS the model's real limit. What we
//      configure is what the model receives, so it is trusted above any
//      metadata table.
//   2. MODEL METADATA — a conservative per-model table below. Entries are
//      USABLE input budgets, deliberately far BELOW advertised maxima:
//      a model's marketed maximum is not its practical usable input budget
//      (tokenizer slop, provider-side framing and system text consume real
//      space, and some providers cap below the advertised figure).
//   3. PROVIDER REGISTRY — the conservative per-provider floor carried on
//      server.mjs's registry entry (e.g. the smallest active window for a
//      provider family when no per-model fact is known).
//   4. CONSERVATIVE DEFAULT — when nothing is known: a small window that
//      virtually every selectable model can honor. Unknown must never mean
//      optimistic.
//
// The table is configuration, not logic: add an entry when a model's usable
// window is known and verified. Nothing here names a provider for ROUTING
// purposes — patterns match MODEL ids only; the caller still resolves the
// provider from its own registry.

// Fallback when no source carries a usable number (legacy/future registry
// entries, arbitrary model names): the smallest window we can honor safely.
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 4096;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 1024;

// Conservative USABLE input budgets per model id (NOT advertised maxima).
// Format: { pattern, contextWindowTokens, outputReserveTokens }.
// Update an entry only from verified model documentation, and always keep the
// budget at or below what the model can actually accept in practice.
const MODEL_CONTEXT_WINDOWS = [
  // Groq's gpt-oss family advertises 131072; budget HALF so framing,
  // slop and a generous reply reserve can never overflow the window.
  { pattern: /^openai\/gpt-oss-(?:20b|120b)$/i, contextWindowTokens: 65536, outputReserveTokens: 4096 },
  // OpenAI / OpenRouter default model (128k advertised → conservative half).
  { pattern: /^openai\/gpt-4o-mini$/i, contextWindowTokens: 65536, outputReserveTokens: 4096 },
  // Gemini flash-lite: its listing exposes no window, so budget the same
  // conservative floor the registry uses for the family — never a guess
  // that could overflow a small model.
  { pattern: /^gemini-[\w.-]*flash-lite$/i, contextWindowTokens: 32768, outputReserveTokens: 2048 },
  // Other Gemini models: well above the flash-lite floor, still far below
  // the advertised maximum.
  { pattern: /^gemini-/i, contextWindowTokens: 65536, outputReserveTokens: 4096 }
];

const positiveInt = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
};

// Resolve the budget for ONE request.
//   input : { location, contextWindowTokens, outputReserveTokens, model }
//           — the registry entry's fields plus the model the USER selected.
//   output: { contextWindowTokens, outputReserveTokens, source }
//           — `source` names the winning tier (verified-configuration |
//             model-metadata | provider-registry | conservative-default) so
//             tests and diagnostics can assert WHERE a budget came from.
// Invalid or missing inputs never throw: they fall through to the next
// tier, ending at the conservative default.
export const resolveContextBudget = ({
  location,
  contextWindowTokens,
  outputReserveTokens,
  model
} = {}) => {
  const registryWindow = positiveInt(contextWindowTokens);
  const registryOutput = positiveInt(outputReserveTokens);

  // Tier 1: verified configuration — a local window we SET upstream.
  if (location === 'local' && registryWindow > 0) {
    return {
      contextWindowTokens: registryWindow,
      outputReserveTokens: registryOutput || DEFAULT_OUTPUT_RESERVE_TOKENS,
      source: 'verified-configuration'
    };
  }

  // Tier 2: model metadata for the SELECTED model id.
  const modelId = String(model || '').trim();
  if (modelId) {
    const entry = MODEL_CONTEXT_WINDOWS.find((candidate) => candidate.pattern.test(modelId));
    if (entry) {
      return {
        contextWindowTokens: entry.contextWindowTokens,
        outputReserveTokens: entry.outputReserveTokens || registryOutput || DEFAULT_OUTPUT_RESERVE_TOKENS,
        source: 'model-metadata'
      };
    }
  }

  // Tier 3: the provider registry's conservative floor.
  if (registryWindow > 0) {
    return {
      contextWindowTokens: registryWindow,
      outputReserveTokens: registryOutput || DEFAULT_OUTPUT_RESERVE_TOKENS,
      source: 'provider-registry'
    };
  }

  // Tier 4: nothing is known — budget small.
  return {
    contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    outputReserveTokens: DEFAULT_OUTPUT_RESERVE_TOKENS,
    source: 'conservative-default'
  };
};
