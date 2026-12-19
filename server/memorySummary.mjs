// Memory Summary (Phase 4.3 remediation §3) — an AI-generated, human-readable
// view of the owner's stored long-term memories, shown in Settings.
//
// This module is PURE and provider-agnostic by design (like server/memory.mjs):
//   - no I/O of its own — persistence (`loadSummary` / `saveSummary` /
//     `deleteSummary`) and the model call (`generate`) are injected;
//   - no provider ids, no DOM, no secrets — the prompt only ever contains the
//     owner's already-stored facts;
//   - deterministic fingerprinting, so staleness is decided by CHANGES IN THE
//     FACTS, never by re-asking the model on every message.
//
// Lifecycle:
//   facts → fingerprint → (stale?) → generate → parse → save → serve
//   user edits sections → overrides stored → dropped automatically the next
//   time the facts change (so a stale derived view can never contradict the
//   facts), and DELETED facts drop the whole cached summary
//   (handleFactsRemoved), so removed content can never resurface.

import { createHash } from 'node:crypto';

// --- Section model -----------------------------------------------------------
// Fixed, premium-order base sections; the generator may omit empty ones and
// may add extras (flexible sections), which are appended after the base set.
export const SUMMARY_SECTIONS = [
  { id: 'overview', title: 'Overview' },
  { id: 'studies', title: 'Studies and Learning' },
  { id: 'projects', title: 'Projects and Work' },
  { id: 'preferences', title: 'Preferences' },
  { id: 'goals', title: 'Goals and Plans' },
  { id: 'other', title: 'Other' }
];

export const MAX_SECTIONS = 10;
export const MAX_SECTION_TEXT = 2000;
export const MAX_SECTION_TITLE = 60;
export const MAX_FACTS_IN_PROMPT = 120;
export const SUMMARY_PROMPT_MAX_CHARS = 24_000;

// --- Prompt ------------------------------------------------------------------
// The model is asked ONLY to organize what is already stored: never to add,
// infer or embellish a fact. This is what keeps the summary honest — it is a
// rendering of stored facts, not a second memory system.
export const buildSummaryPrompt = (facts) => {
  const list = (Array.isArray(facts) ? facts : [])
    .map((fact) => String(fact?.text || '').trim())
    .filter(Boolean)
    .filter((text, index, all) => all.indexOf(text) === index)
    .slice(0, MAX_FACTS_IN_PROMPT);

  const lines = [
    'You are organizing a user\'s long-term memory into a clean, skimmable summary.',
    'Below are the ONLY facts stored about this user. Use them verbatim in meaning:',
    'do not invent, infer, expand or omit anything. If a section has no facts, leave it out.',
    '',
    'Stored facts:',
    ...list.map((text) => `- ${text}`),
    '',
    'Respond with ONLY a JSON object (no markdown fence, no commentary) of this shape:',
    '{"sections":[{"id":"overview","title":"Overview","text":"..."}]}',
    '',
    `Section ids to use (in this order, only when non-empty): ${SUMMARY_SECTIONS.map((s) => s.id).join(', ')}.`,
    'You may add extra sections with a short lowercase id when the facts demand it.',
    'Each text must be 1-3 short plain sentences, third person about the user,',
    'grouped by theme, and must be supported by the facts above.',
    `At most ${MAX_SECTIONS} sections, each at most ${MAX_SECTION_TEXT} characters.`
  ];
  return lines.join('\n').slice(0, SUMMARY_PROMPT_MAX_CHARS);
};

// --- Parsing -----------------------------------------------------------------
// Robust: tolerates a markdown fence, leading prose, an array instead of an
// object, and single-section payloads. Anything unparseable is an error the
// caller turns into "keep the last valid summary".
export const parseSummaryOutput = (raw) => {
  let text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'The summary response was empty.' };
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf('{');
  const arrayStart = text.indexOf('[');
  const end = text.lastIndexOf('}');
  const arrayEnd = text.lastIndexOf(']');
  let candidate = null;
  // An ARRAY payload contains `{` too, so whichever delimiter comes FIRST
  // decides the shape (a leading `[` beats the first `{` inside it).
  const arrayFirst = arrayStart !== -1 && arrayEnd > arrayStart && (start === -1 || arrayStart < start);
  if (arrayFirst) candidate = text.slice(arrayStart, arrayEnd + 1);
  else if (start !== -1 && end > start) candidate = text.slice(start, end + 1);
  else if (arrayStart !== -1 && arrayEnd > arrayStart) candidate = text.slice(arrayStart, arrayEnd + 1);

  let parsed;
  try {
    parsed = JSON.parse(candidate ?? text);
  } catch {
    return { ok: false, error: 'The summary response was not valid JSON.' };
  }
  const rawSections = Array.isArray(parsed) ? parsed : parsed?.sections;
  if (!Array.isArray(rawSections)) return { ok: false, error: 'The summary response had no sections.' };

  const sections = [];
  const seen = new Set();
  for (const item of rawSections) {
    if (sections.length >= MAX_SECTIONS) break;
    const id = String(item?.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    const title = String(item?.title || '').trim().slice(0, MAX_SECTION_TITLE);
    const body = String(item?.text || '').trim().slice(0, MAX_SECTION_TEXT);
    if (!id || !body) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    sections.push({ id, title: title || id, text: body });
  }
  if (!sections.length) return { ok: false, error: 'The summary response contained no usable sections.' };
  return { ok: true, sections: orderSections(sections) };
};

// Base sections first (premium fixed order), extras appended in the order the
// model produced them.
const orderSections = (sections) => {
  const base = SUMMARY_SECTIONS
    .map((baseSection) => sections.find((section) => section.id === baseSection.id))
    .filter(Boolean);
  const extras = sections.filter((section) => !SUMMARY_SECTIONS.some((baseSection) => baseSection.id === section.id));
  return [...base, ...extras];
};

// --- Fingerprint -------------------------------------------------------------
// SHA-256 over id|updatedAt|text for every fact, in a stable order. One
// character change in one fact changes the fingerprint, so the cached summary
// is regenerated exactly when (and only when) the underlying facts changed.
export const fingerprintFacts = (facts) => {
  const rows = (Array.isArray(facts) ? facts : [])
    .map((fact) => `${fact?.id ?? ''}|${fact?.updatedAt ?? fact?.createdAt ?? ''}|${String(fact?.text ?? '').trim()}`)
    .sort();
  return createHash('sha256').update(rows.join('\n')).digest('hex');
};

// Empty-state summary (no facts yet): a real object the UI can render.
const emptySummary = (now) => ({
  sections: [],
  overrides: {},
  sourceFingerprint: fingerprintFacts([]),
  generatedAt: null,
  updatedAt: now
});

// --- Service -----------------------------------------------------------------
// Injected dependencies:
//   listFacts(ownerKey)                    → stored facts (server/memory.mjs)
//   loadSummary(ownerKey) / saveSummary(ownerKey, summary) / deleteSummary(ownerKey)
//                                           → persistence (server/data.mjs)
//   generate(prompt)                       → model call (server.mjs, consent-gated)
//   now()                                  → clock (tests inject a fake)
export const createMemorySummaryService = ({
  listFacts,
  loadSummary,
  saveSummary,
  deleteSummary,
  generate,
  now = Date.now
} = {}) => {
  if (typeof listFacts !== 'function') throw new TypeError('createMemorySummaryService requires listFacts');
  if (typeof loadSummary !== 'function') throw new TypeError('createMemorySummaryService requires loadSummary');
  if (typeof saveSummary !== 'function') throw new TypeError('createMemorySummaryService requires saveSummary');
  if (typeof deleteSummary !== 'function') throw new TypeError('createMemorySummaryService requires deleteSummary');

  const read = (ownerKey) => {
    if (!ownerKey) return null;
    try {
      return loadSummary(ownerKey) || null;
    } catch (error) {
      console.error(`[WHYspace memory] summary read failed: ${error?.message || error}`);
      return null;
    }
  };
  const write = (ownerKey, summary) => {
    try {
      const result = saveSummary(ownerKey, summary);
      return !(result && result.ok === false);
    } catch (error) {
      console.error(`[WHYspace memory] summary write failed: ${error?.message || error}`);
      return false;
    }
  };

  // User section edits live in `overrides` and win over generated text.
  const merge = (summary, facts) => {
    const overrides = summary?.overrides && typeof summary.overrides === 'object' ? summary.overrides : {};
    const sections = (Array.isArray(summary?.sections) ? summary.sections : [])
      .map((section) => ({ ...section, text: overrides[section.id] ?? section.text, edited: overrides[section.id] !== undefined }));
    return {
      sections,
      generatedAt: summary?.generatedAt ?? null,
      updatedAt: summary?.updatedAt ?? null,
      sourceFingerprint: summary?.sourceFingerprint ?? fingerprintFacts(facts),
      stale: summary?.sourceFingerprint !== fingerprintFacts(facts),
      hasSummary: Boolean(summary?.generatedAt)
    };
  };

  return {
    // Read-only view for the settings screen: cached summary + `stale` flag
    // (facts changed since generation). Never calls the model. When the facts
    // are gone (deleted or cleared) any cached summary is dropped on sight so
    // removed content can never be displayed again.
    get(ownerKey) {
      const facts = listFacts(ownerKey) || [];
      const cached = read(ownerKey);
      if (!facts.length) {
        if (cached) this.handleFactsRemoved(ownerKey);
        return { ...merge(emptySummary(now()), facts), sections: [] };
      }
      if (!cached) return { ...merge(emptySummary(now()), facts), sections: [] };
      return merge(cached, facts);
    },

    // Generate or re-use the summary. Staleness is decided by the FACT
    // fingerprint, so ordinary chat turns never trigger a generation.
    // Returns { ok, summary, regenerated } on success, or
    // { ok: false, error, summary } where `summary` is the LAST VALID one
    // (the UI keeps showing it and offers Retry).
    async refresh(ownerKey, { force = false, allowGenerate = true } = {}) {
      const facts = listFacts(ownerKey) || [];
      const fingerprint = fingerprintFacts(facts);
      const cached = read(ownerKey);

      // Nothing stored any more: drop any cached summary so deleted content
      // can never come back through a stale derived view.
      if (!facts.length) {
        if (cached) {
          try { deleteSummary(ownerKey); } catch { /* already gone */ }
        }
        return { ok: true, summary: { ...merge(emptySummary(now()), facts), sections: [] }, regenerated: false };
      }

      if (cached && cached.sourceFingerprint === fingerprint && !force) {
        return { ok: true, summary: merge(cached, facts), regenerated: false };
      }
      if (!allowGenerate) {
        // Consent (or availability) forbids generation right now: serve the
        // last valid summary marked stale rather than failing the screen.
        if (cached) return { ok: true, summary: merge(cached, facts), regenerated: false };
        return { ok: true, summary: { ...merge(emptySummary(now()), facts), sections: [] }, regenerated: false };
      }
      if (typeof generate !== 'function') {
        if (cached) return { ok: true, summary: merge(cached, facts), regenerated: false };
        return { ok: false, error: 'The Memory Summary service is unavailable.', summary: null };
      }

      try {
        const output = await generate(buildSummaryPrompt(facts));
        const parsed = parseSummaryOutput(output);
        if (!parsed.ok) throw new Error(parsed.error);
        const timestamp = now();
        const stored = {
          sections: parsed.sections,
          overrides: {},
          sourceFingerprint: fingerprint,
          generatedAt: timestamp,
          updatedAt: timestamp
        };
        if (!write(ownerKey, stored)) throw new Error('The summary could not be saved.');
        return { ok: true, summary: merge(stored, facts), regenerated: true };
      } catch (error) {
        // Failure path: keep serving the last valid summary (facts unchanged
        // from its own fingerprint, so it is still truthful) + a retry flag.
        const message = error?.message || 'The summary could not be generated.';
        console.error(`[WHYspace memory] summary generation failed: ${message}`);
        return {
          ok: false,
          error: 'The Memory Summary could not be generated. Please try again.',
          summary: cached ? merge(cached, facts) : null,
          stale: true
        };
      }
    },

    // User edit of one section (Settings → Edit). Stored as an override so
    // the edit survives until the FACTS change — at which point refresh()
    // regenerates and drops it (never a stale view contradicting new facts).
    editSection(ownerKey, sectionId, text) {
      const id = String(sectionId || '').trim().toLowerCase();
      const body = String(text ?? '').trim();
      if (!ownerKey || !id) return { missing: true };
      if (!body || body.length > MAX_SECTION_TEXT) {
        return { error: `Section text must be between 1 and ${MAX_SECTION_TEXT} characters.` };
      }
      const facts = listFacts(ownerKey) || [];
      const cached = read(ownerKey);
      if (!cached) return { missing: true };
      const exists = (cached.sections || []).some((section) => section.id === id);
      if (!exists) return { missing: true };
      const overrides = { ...(cached.overrides || {}), [id]: body };
      const updated = { ...cached, overrides, updatedAt: now() };
      if (!write(ownerKey, updated)) return { error: 'The section could not be updated. Please try again.' };
      return { ok: true, summary: merge(updated, facts) };
    },

    // Facts were deleted or cleared: the cached summary is DERIVED data and
    // must go with them, so removed content can never resurface from a stale
    // summary. Called by the store's delete / clear hooks.
    handleFactsRemoved(ownerKey) {
      if (!ownerKey) return;
      try {
        deleteSummary(ownerKey);
      } catch (error) {
        console.error(`[WHYspace memory] summary delete failed: ${error?.message || error}`);
      }
    }
  };
};
