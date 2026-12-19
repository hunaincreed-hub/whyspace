// Hybrid Memory System — silent automatic capture, persistent long-term
// memories and cross-conversation retrieval (Phase 4.2 + 4.3 remediation).
//
// Core principle: WHYspace remembers automatically. Meaningful information
// extracted from ordinary conversation is captured silently in the
// background — no suggestion cards, no approval prompts and no extraction
// chatter in the chat. An explicit "Remember this" command still saves
// immediately in the user's own wording; everything else that looks like a
// durable fact is captured the same way, without being asked.
//
// Two layers stay strictly separate:
//   A. Conversation history — full messages, owned by server/data.mjs
//      (conversations table). Never touched here, never discarded.
//   B. Long-term memory — this module: facts extracted from conversation,
//      written through an optional injected `persistence` adapter
//      (server/data.mjs → chat_memories table in the EXISTING user
//      database), so they survive a restart. The Memory Summary
//      (server/memorySummary.mjs) is a DERIVED view of these facts.
//
// This module is PURE and provider-agnostic by design:
//   - no I/O of its own (the adapter is injected), no DOM, no provider ids
//     (test-pinned, like server/context.mjs);
//   - detection runs in WHYspace's shared intelligence layer, so every
//     selectable provider captures identical memories;
//   - the provider never decides what gets saved — it only answers chat.
//
// Responsibilities:
//   1. detectMemoryCandidates(prompt) — conservative, turn-scoped detection
//      of explicit "remember this" commands and strong implicit signals
//      (identity, preferences, education, projects, goals, decisions,
//      corrections, constraints, knowledge). Questions, hypotheticals,
//      temporary statements, quoted text and secrets never become facts.
//   2. createMemoryStore() — owner-scoped, SILENT capture: dedupe against
//      already-saved memories, secret scanning before every write,
//      conflict resolution (the user's latest statement replaces an
//      outdated fact, so corrections update memory without prompting) and
//      write-through persistence. capture() is the success-point entry and
//      returns nothing the UI needs to render.
//   3. selectRelevantMemories() / buildMemoryContext() — relevance-limited,
//      size-limited retrieval of saved memories for ANY new conversation;
//      the shared layer injects them before provider dispatch, so every
//      provider sees the same memory context.

import { randomUUID } from 'node:crypto';

// --- Categories --------------------------------------------------------------
// Extensible by construction: add a category here plus a rule below and the
// whole pipeline (detection, API validation, UI tag) picks it up.
export const MEMORY_CATEGORIES = ['preference', 'project', 'goal', 'decision', 'knowledge'];

// --- Sensitive-information safeguards ---------------------------------------
// Deterministic patterns only — no model involvement, so a provider can never
// talk us into capturing a secret. Matching a pattern BLOCKS all candidates for
// the turn (conservative: better to miss a memory than to store a secret).
const SENSITIVE_PATTERNS = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['OpenAI-style API key', /\bsk-[A-Za-z0-9_-]{16,}\b/],
  ['gsk_-style API key', /\bgsk_[A-Za-z0-9_-]{16,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/],
  ['bearer token', /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  // "password is hunter2", "api_key: xyz", "token=abc" — covers both the
  // assignment and the natural-language form users actually type.
  ['credential assignment', /\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|auth)\b(?:\s+is|\s*[:=])\s*["']?\S{3,}/i]
];

// Returns the label of the first sensitive pattern found, or null.
export const scanSensitive = (text) => {
  const value = String(text || '');
  for (const [label, pattern] of SENSITIVE_PATTERNS) {
    if (pattern.test(value)) return label;
  }
  return null;
};

// --- Explicit memory instructions -------------------------------------------
// "Remember this." / "Save this preference." / "Keep this in mind for future
// conversations." — clear user authorization: an unambiguous command saves
// the memory directly (no second Save click), exactly as it was worded.
const MEMORY_COMMANDS = [
  // "remember", "remember that X", "remember: X", "remember to X",
  // "remember how X", "please remember X" — the separator is optional so a
  // bare "Remember" still counts as an instruction (payload then empty →
  // ambiguous → the model asks what to keep).
  /\b(?:please\s+)?remember\b(?:\s+|[,!:]\s*)?(?:that\s+|this\s*[:\-]\s*|to\s+|how\s+)?/i,
  // "save this/that [as a] (memory|preference|note|fact)" — the object must
  // be this/that so ordinary "save the file" can never read as a command.
  /\bsave\s+(?:this|that)(?:\s+as\s+(?:a|an|my|the))?\s*(?:memory|preference|note|fact)?\s*[:\-]?\s*/i,
  /\bkeep\s+(?:this|that)\s+in\s+mind\b\s*[:\-]?\s*/i,
  /\b(?:don't|do not)\s+forget\b\s*[:\-]?\s*/i,
  /\bmake\s+a\s+(?:mental\s+)?note\s+(?:of\s+|that\s+)?/i
];

// Only these fillers may precede a command ("Hey, remember…", "OK, save
// this…"). Anything else ("do you remember…", "I told you to remember…")
// is ordinary conversation, not a storage instruction — conservative by
// design: we would rather ask nothing than nag.
const COMMAND_PREFIX = /^(?:hey|hi|hello|ok|okay|so|please|now|just|can\s+you|could\s+you|would\s+you|will\s+you)?[,!:.\s]*$/i;

// Pronoun-only, reference-only or contentless payloads are ambiguous:
// "Remember this." with no content, or "remember what I just said", must
// trigger a clarifying question — never a guessed interpretation.
const AMBIGUOUS_PAYLOAD = /^(?:this|that|it|the\s+above|the\s+former|the\s+latter|same|what\s+(?:i|you|we)\s+(?:just\s+)?(?:said|told\s+you|wrote)|what\s+I\s+(?:just\s+)?said|for\s+future\s+conversations?)[.!?]*$/i;
const MIN_PAYLOAD_LENGTH = 8;
const MAX_MEMORY_TEXT = 400;
// Automatic capture is silent, so a single message may legitimately carry
// several durable facts ("My name is X. I study in 12th class. I prefer
// short answers."). The cap only exists to bound noise on one turn — it is
// NOT a per-day budget: every later message captures more.
export const MAX_CANDIDATES_PER_TURN = 5;

// --- Implicit signals --------------------------------------------------------
// Strong, high-precision markers only. Ordinary questions and small talk
// ("what's 2+2", "I like how you explained that") must never become memory
// candidates. Bare "like" is deliberately excluded — it is far too noisy
// ("I like how you did that" is praise, not a preference).
// Name statements are shared between detection and retrieval so a saved
// "My name is …" is recognized by BOTH pipelines with one definition.
const NAME_STATEMENT = /\b(?:my\s+name\s+is|my\s+name'?s\b|call\s+me\b)/i;
const CATEGORY_RULES = [
  // "now" may sit between subject and verb ("I now prefer detailed
  // explanations") — a changed preference must still classify as a
  // preference, so the conflict flow can catch it (Phase 4.3 §7).
  // Persistent constraints count as preferences too: "always use tabs",
  // "never send me long replies" are durable rules for future answers.
  ['preference', /\b(?:i|i'd|we)\s+(?:now\s+)?(?:prefer|would\s+prefer|dislike|hate|can't\s+stand)\b|\bi\s+don'?t\s+like\b|\bmy\s+(?:favourite|favorite)\b|\bfrom\s+now\s+on\b|\b(?:please\s+)?(?:always|never)\s+(?:use|call|address|refer|write|format|indent|avoid|keep|send|start|end)\b|\b(?:keep|make)\s+your\s+(?:answers|replies|responses|explanations)\b|\byour\s+(?:answers|replies|responses)\s+(?:should|must|need\s+to)\b|\b(?:my|our)\s+(?:rule|constraint|requirement|restriction)\s+(?:is|are)\b/i],
  ['decision', /\b(?:i|we)\s+(?:decided|have\s+decided|settled\s+on|chose|picked)\b|\b(?:let's|i'll|we'll)\s+go\s+with\b|\bit's\s+decided\b/i],
  ['goal', /\bmy\s+goal\b|\b(?:i|we)\s+(?:want|am\s+trying|plan|aim)\s+to\b|\bmy\s+plan\s+is\s+to\b|\bi'm\s+working\s+towards\b|\bhoping\s+to\b|\bmy\s+(?:dream|dreams|ambition|ambitions)\b|\blong[- ]term\s+plan\b|\baspiring\s+to\b/i],
  ['project', /\bmy\s+project\b|\b(?:i'm|we're|i\s+am|we\s+are)\s+(?:currently\s+)?(?:working\s+on|building|developing|preparing|planning|designing|launching|writing|testing)\b|\bour\s+(?:app|site|product|codebase)\b|\b(?:my\s+)?(?:side[- ]project|startup|product\s+idea)\b|\bthinking\s+of\s+(?:building|creating|launching)\b/i],
  ['knowledge', /\bfor\s+(?:future\s+)?reference\b|\bso\s+you\s+know\b|\b(?:the\s+)?(?:rule|convention)\s+is\b|\bfor\s+the\s+record\b|\bjust\s+so\s+you\s+remember\b|\bfyi\b/i],
  // --- Identity / basic facts (Phase 4.3 remediation §3) --------------------
  // Ordinary statements that ARE durable facts, captured without any
  // "Remember that…" command. Ordered AFTER the categories above so a goal
  // or project sentence still classifies as what it is.
  ['knowledge', NAME_STATEMENT],
  ['knowledge', /\bi(?:'m|\s+am)\s+(?:from|born\s+in)\b|\bi\s+was\s+born\s+in\b/i],
  ['knowledge', /\bi\s+live\s+in\b|\bi(?:'m|\s+am)\s+based\s+in\b/i],
  ['knowledge', /\bi\s+(?:study|studying)\s+(?:at\b|computer|engineering|medicine|law|business|economics|maths?|mathematics|science|psychology|history|design|mba|physics|chemistry|biology|architecture|finance|marketing|machine|data|ai\b)/i],
  ['knowledge', /\bi\s+(?:work|working)\s+as\s+(?:a|an)?\s*\w+/i],
  // "I am learning Spanish" — a learning fact, caught BEFORE the generic
  // "I am …" identity rule below (which deliberately skips learning verbs).
  ['knowledge', /\bi(?:'m|\s+am)\s+(?:currently\s+)?(?:learning|studying)\s+(?!the\b|how\b)[a-z]/i],
  // --- Education and learning progress (remediation §2) ---------------------
  // "I have now started 12th class", "I am in 12th class", "I study in
  // class 12" — durable study facts captured from ordinary conversation.
  // The time-unit lookahead keeps "I study 3 hours a day" (a habit, not a
  // fact about schooling) out of this rule.
  ['knowledge', /\b(?:i|we)\s+(?:have\s+)?(?:now\s+)?(?:started|joined|entered|began|moved\s+up\s+to)\s+(?:my\s+)?(?:\d{1,2}(?:st|nd|rd|th)?\s+)?(?:class|grade|standard|year|semester|course|degree|college|university|school)\b/i],
  ['knowledge', /\b(?:i|we)\s+(?:am|are|was|were)\s+(?:now\s+)?in\s+(?:\d{1,2}(?:st|nd|rd|th)?\s+)?(?:class|grade|standard|year|college|university|school)\b/i],
  ['knowledge', /\b(?:i|we)\s+(?:study|studying|attend|am\s+attending)\s+(?:in\s+)?(?:class|grade|standard)?\s*\d{1,2}(?:st|nd|rd|th)?(?!\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?))\b/i],
  // Important ideas and proposals the user wants kept ("I have an idea for
  // …") — durable context, not a throwaway remark.
  ['knowledge', /\b(?:i|we)\s+have\s+(?:an?\s+)?(?:idea|proposal|suggestion)\b/i],
  // Generic "I am <ProperNoun>" identity statement ("I am HUNAIN"). The
  // negative lookahead refuses articles, locations and activity verbs, so
  // "I am a developer", "I am from Pakistan" or "I am working on it" never
  // read as an identity fact here (they are classified by their own rules).
  ['knowledge', /\bi(?:'m|\s+am)\s+(?!a\b|an\b|the\b|not\b|here\b|there\b|so\b|very\b|really\b|just\b|also\b|still\b|now\b|then\b|already\b|fine\b|good\b|ok\b|okay\b|tired\b|busy\b|ready\b|sorry\b|done\b|back\b|going\b|working\b|building\b|currently\b|trying\b|looking\b|thinking\b|using\b|based\b|from\b|in\b|on\b|at\b|about\b|to\b|with\b|getting\b|learning\b|studying\b|writing\b|reading\b|coding\b|preparing\b|taking\b|doing\b|sure\b|glad\b|happy\b|excited\b|confused\b|stuck\b)[a-z][a-z'-]*(?:\s+[a-z][a-z'-]+)*\b/i]
];

// First matching category wins (rules are ordered most-specific first).
const classify = (text) => {
  for (const [category, pattern] of CATEGORY_RULES) {
    if (pattern.test(text)) return category;
  }
  return null;
};

// --- Sentence scanning (Phase 4.3 remediation §3) -----------------------------
// A turn is scanned SENTENCE by SENTENCE so one message can carry several
// durable facts while questions, examples and throwaway statements inside it
// are still ignored. Splits on sentence punctuation and line breaks.
const splitSentences = (text) =>
  String(text || '').split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean);

// Quoted material is never the user's own fact. A sentence that IS a
// quotation is skipped outright; for a sentence that merely CONTAINS a
// quoted span, classification runs on the unquoted remainder so
// "He said "I am from Paris"" never captures while
// "My rule is "always use tabs"" still classifies from its own words.
// Only double/curly quotes are stripped — straight apostrophes inside
// words ("I'm", "Sam's") must survive untouched.
const QUOTED_SENTENCE = /^(?:["'“‘]).*(?:["'”’])$/;
const stripQuotedSpans = (text) => String(text || '').replace(/"[^"]*"|“[^”]*”/g, ' ');

// Subject-auxiliary inversion marks a real question: an auxiliary verb
// before the subject ("Do I prefer…", "Is my name…"), or a wh-word
// followed by an (optional) subject and an auxiliary ("What is…",
// "What time is…", "Who am I"). "What I mean is…" has NO inversion, so a
// statement that merely starts with a wh-word is still captured. A literal
// "?" always means question.
const AUXILIARY_START = /^(?:am|is|are|were|do|does|did|can|could|would|should|will|shall|may|might|have|has|had)\b/i;
const WH_START = /^(?:what|who|whom|whose|when|where|why|how|which)\b/i;
const WH_INVERSION = /^\s*(?:[a-z][a-z'-]*\s+)?(?:am|is|are|were|do|does|did|can|could|would|should|will|shall|may|might|have|has|had)\b/i;
const isQuestionSentence = (sentence) => {
  if (sentence.includes('?')) return true;
  if (AUXILIARY_START.test(sentence)) return true;
  const wh = WH_START.exec(sentence);
  if (!wh) return false;
  const rest = sentence.slice(wh[0].length);
  if (/^'s\b/i.test(rest)) return true; // "What's my name?"
  return WH_INVERSION.test(rest);
};

// Hypotheticals and examples are not personal facts; temporary statements
// ("today", "right now") are not durable — unless the sentence carries
// change wording, which means the user is deliberately updating a memory.
const HYPOTHETICAL_SENTENCE = /\b(?:what\s+if|if\s+i\s+were|hypothetically|for\s+example|for\s+instance|e\.g\.|imagine|pretend|suppose)\b/i;
const TEMPORARY_SENTENCE = /\b(?:today|tonight|right\s+now|at\s+the\s+moment|just\s+this\s+once|later\s+today|for\s+now|this\s+instant)\b/i;
// Deliberate UPDATE wording that may rescue an otherwise temporary sentence
// ("Actually, I prefer dark mode today"). Deliberately EXCLUDES the bare
// "now": "Right now I study…" is a temporary statement, not an update —
// the temporary phrase itself would otherwise count as change wording.
const UPDATE_MARKER = /\b(?:instead|actually|no\s+longer|not\s+anymore|changed\s+my\s+mind|rather|correction|updated?|replace|stop\s+using|start\s+using)\b/i;
// A command with no payload ("Call me.") is not a fact worth staging.
const TRIVIAL_SENTENCE = /^(?:call\s+me|my\s+name\s+is|i\s+am)\s*[.!?]*$/i;

// --- Corrections (remediation §2) ---------------------------------------------
// A correction is a durable update even when the sentence carries no
// category word of its own ("Actually, I no longer use semicolons",
// "Correction — I study in 12th class now"). Gated tightly so ordinary
// chatter ("Actually, I was joking", "I think we should skip it") can never
// become a stored fact: real change wording AND a first-person reference
// AND none of the hedging noise below.
const CHANGE_SENTENCE = /\b(?:instead|actually|no\s+longer|not\s+anymore|changed\s+my\s+mind|from\s+now\s+on|correction|stop\s+using|start\s+using|switched?\s+to|now\s+(?:prefer|use|study|work|want|need)|decided\s+against)\b/i;
const CORRECTION_NOISE = /\b(?:joking|kidding|just\s+saying|not\s+sure|maybe|perhaps|i\s+think|i\s+guess|we\s+should|let'?s\s+(?:skip|wait|stop))\b/i;
const classifyCorrection = (text) => {
  if (!CHANGE_SENTENCE.test(text)) return null;
  if (CORRECTION_NOISE.test(text)) return null;
  if (!/\b(?:i|my|we|our)\b/i.test(text)) return null;
  return 'knowledge';
};

// --- Detection ----------------------------------------------------------------
// Turn-scoped on purpose: only the CURRENT user message is scanned, so old
// content is never re-proposed on every later turn. Returns:
//   {
//     candidates: [{ text, category, explicit, reason }],
//     explicit:   { explicit: bool, ambiguous: bool, payload },
//     blockedSensitive: pattern label | null
//   }
export const detectMemoryCandidates = (prompt) => {
  const raw = String(prompt || '').trim();
  const result = {
    candidates: [],
    explicit: { explicit: false, ambiguous: false, payload: '' },
    blockedSensitive: null
  };
  if (!raw) return result;

  // 1. Explicit command? The earliest command-like phrase in the message
  //    decides; anything before it must be filler, and the remainder is the
  //    information to remember.
  let explicitPayload = null;
  let earliest = null;
  for (const command of MEMORY_COMMANDS) {
    const match = command.exec(raw);
    if (match && (earliest === null || match.index < earliest.index)) earliest = match;
  }
  if (earliest) {
    const prefix = raw.slice(0, earliest.index).trim();
    if (COMMAND_PREFIX.test(prefix)) {
      explicitPayload = (raw.slice(0, earliest.index) + raw.slice(earliest.index + earliest[0].length))
        .trim()
        .replace(/^[:,\-\s]+/, '')
        .replace(/^(?:as|that|to)\s+/i, '');
    }
  }
  if (explicitPayload !== null) {
    const ambiguous = explicitPayload.length < MIN_PAYLOAD_LENGTH || AMBIGUOUS_PAYLOAD.test(explicitPayload);
    result.explicit = { explicit: true, ambiguous, payload: explicitPayload.slice(0, MAX_MEMORY_TEXT) };
  }

  // 2. Secrets are checked next and block ALL candidates for the turn, but
  //    explicitness is kept so the model can be told to decline the secret.
  const sensitive = scanSensitive(raw);
  if (sensitive) {
    result.blockedSensitive = sensitive;
    return result;
  }

  // 3. Explicit + unambiguous → one candidate carrying the user's own words
  //    (trimmed, never re-interpreted). An explicit turn never also produces
  //    an implicit candidate: one clear instruction beats two competing ones.
  if (result.explicit.explicit && !result.explicit.ambiguous) {
    result.candidates.push({
      text: result.explicit.payload,
      category: classify(result.explicit.payload) || 'knowledge',
      explicit: true,
      reason: 'explicit instruction'
    });
    return result;
  }

  // 4. Implicit: scan the message SENTENCE by SENTENCE (remediation §3).
  //    A question, a hypothetical example, a quoted sentence or a temporary
  //    statement is never a durable fact. Corrections ("Actually, I no longer
  //    use semicolons") are captured even without a category word of their
  //    own; everything else carrying a strong category signal becomes a
  //    candidate in the user's own words. One turn yields at most
  //    MAX_CANDIDATES_PER_TURN candidates and never the same text twice.
  //    Quoted/hypothetical sentences only block their own matching, never a
  //    sibling correction (one bad sentence cannot swallow the whole turn).
  if (!result.explicit.explicit) {
    const seen = new Set();
    for (const sentence of splitSentences(raw)) {
      if (result.candidates.length >= MAX_CANDIDATES_PER_TURN) break;
      const key = sentence.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key)) continue;
      seen.add(key);
      if (isQuestionSentence(sentence)) continue; // asking is not stating
      if (HYPOTHETICAL_SENTENCE.test(sentence)) continue; // examples are not facts
      if (QUOTED_SENTENCE.test(sentence)) continue; // quoting is not stating
      if (TEMPORARY_SENTENCE.test(sentence) && !UPDATE_MARKER.test(sentence)) continue; // today ≠ forever
      const probe = stripQuotedSpans(sentence);
      let category = classify(probe) || classifyCorrection(probe);
      if (!category) continue;
      const text = sentence.replace(/[.!?]+$/, '').trim();
      if (text.length < MIN_PAYLOAD_LENGTH || TRIVIAL_SENTENCE.test(text)) continue;
      // The ORIGINAL sentence (quotes intact) is the fact: never invent or
      // rewrite what the user said.
      result.candidates.push({
        text: text.slice(0, MAX_MEMORY_TEXT),
        category,
        explicit: false,
        reason: category === 'knowledge' && classifyCorrection(probe)
          ? 'implicit correction'
          : `implicit ${category} signal`
      });
    }
  }
  return result;
};

// --- Shared text utilities -----------------------------------------------------
// The SAME tokenizer feeds identity checks, conflict scoring and relevance
// scoring, so words count as "content" consistently everywhere: lowercase
// words of 3+ characters with stopwords and pronouns dropped ("prefer" is
// content, "the" is not). Deterministic and embeds-free — Phase 4.4 may
// upgrade retrieval, the contract stays the same.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'you', 'your', 'are', 'was', 'were', 'this', 'that',
  'these', 'those', 'with', 'have', 'has', 'had', 'but', 'not', 'can', 'cant',
  'will', 'would', 'could', 'should', 'about', 'from', 'into', 'than', 'then',
  'them', 'they', 'their', 'there', 'what', 'when', 'which', 'while', 'who',
  'whom', 'how', 'why', 'all', 'any', 'some', 'more', 'most', 'other', 'very',
  'just', 'also', 'because', 'been', 'being', 'over', 'under', 'again', 'its',
  "it's", 'his', 'her', 'she', 'him', 'our', 'out', 'off', 'own', 'same', 'too',
  'only', 'each', 'few', 'such', 'through', 'during', 'before', 'after',
  'above', 'below', 'between', 'once', 'here', 'both', 'until', 'against',
  'within', 'without', 'per', 'via', 'you', 'we', 'i', 'my', 'me', 'us', 'am',
  'is', 'be', 'do', 'does', 'did', 'done', 'don', "don't", 'doesn', "doesn't",
  'didn', "didn't", 'like', 'really', 'much', 'well', 'get', 'got', 'use',
  'using'
]);

const normalizeMemoryText = (text) => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');

const tokenizeMemoryText = (text) => {
  const raw = String(text || '').toLowerCase().match(/[a-z']+/g) || [];
  return raw
    .map((token) => token.replace(/^'+|'+$/g, ''))
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
};

const tokenSet = (text) => new Set(tokenizeMemoryText(text));

// Token-level relevance match: identical, one a prefix of the other
// ("run"/"running"), or sharing a common prefix of 5+ letters — the latter
// is what pairs "explain" with "explanation(s)" (they diverge at the 6th
// letter: explain vs explan-ation), which naive startsWith would miss.
const tokensMatch = (a, b) => {
  if (a === b) return true;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i >= 5;
};

const jaccardSimilarity = (a, b) => {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
};

// --- Conflict detection (Phase 4.3 §7) ---------------------------------------
// Two rules that decide whether a new candidate REPLACES a stored fact of the
// same subject (latest statement wins — the correction path) or simply
// coexists beside it:
//   1. RESTATEMENT: the candidate shares the MAJORITY of its content tokens
//      (Jaccard > 0.5, stopwords dropped) with a stored memory of the SAME
//      CATEGORY — two versions of the same subject cannot both be true.
//      Merely adding another fact in the same category overlaps too little
//      and must coexist untouched.
//   2. DIRECTED UPDATE: the candidate carries change wording ("I NOW prefer…",
//      "actually, from now on…") AND shares any content token with a stored
//      memory — a deliberate update of that memory, whatever category the
//      detector filed the new text under (the spec's example: "I prefer short
//      answers" → "I now prefer detailed explanations" share "prefer").
// Identical text never conflicts: it is handled by the dedupe path.
// Returns the conflicting stored memory or null.
const CHANGE_MARKER = /\b(?:now|instead|actually|no\s+longer|not\s+anymore|changed\s+my\s+mind|from\s+now\s+on|rather|correction|updated?|replace|stop\s+using|start\s+using)\b/i;
export const CONFLICT_OVERLAP_THRESHOLD = 0.5; // strictly greater (2 shared of 4 total = 0.5 → distinct memories)

export const findConflictingMemory = (approved, candidate) => {
  const text = String(candidate?.text || '').trim();
  if (!text || !Array.isArray(approved) || !approved.length) return null;
  const candidateTokens = tokenSet(text);
  if (!candidateTokens.size) return null;
  const candidateNormalized = normalizeMemoryText(text);
  const changeWording = CHANGE_MARKER.test(text);
  const category = candidate.category || 'knowledge';
  // Identity statements contradict each other by definition: two DIFFERENT
  // names cannot both be the user's, yet they share almost no tokens
  // ("my name is Hunain Khan" vs "my name is Zara Ahmed" → Jaccard 0.2), so
  // the overlap rules below would let both silently coexist. Surface it as
  // a conflict instead: the newest name replaces the old one (latest-wins),
  // never a silent duplicate.
  const candidateIsIdentity = IDENTITY_MEMORY_STATEMENT.test(text);
  let identityConflict = null;
  let topOverlap = null;
  let topOverlapScore = 0;
  let topChange = null;
  let topChangeScore = 0;
  for (const memory of approved) {
    if (!memory?.text) continue;
    if (normalizeMemoryText(memory.text) === candidateNormalized) continue; // identical → dedupe, not conflict
    if (candidateIsIdentity && !identityConflict && IDENTITY_MEMORY_STATEMENT.test(memory.text)) {
      identityConflict = memory;
      continue;
    }
    const memoryTokens = tokenSet(memory.text);
    if (!memoryTokens.size) continue;
    const score = jaccardSimilarity(candidateTokens, memoryTokens);
    if (memory.category === category && score > topOverlapScore) { topOverlapScore = score; topOverlap = memory; }
    if (changeWording && score > topChangeScore) { topChangeScore = score; topChange = memory; }
  }
  if (identityConflict) return identityConflict;
  if (topOverlap && topOverlapScore > CONFLICT_OVERLAP_THRESHOLD) return topOverlap;
  if (topChange && topChangeScore > 0) return topChange;
  return null;
};

// --- Concept lexicon (Phase 4.3 remediation §2) -------------------------------
// Relevance by SHARED MEANING, not just shared words. Each concept pairs a
// query-side matcher (how the user ASKS) with a memory-side matcher (how the
// fact was SAVED), so "whats my name" reaches "I am HUNAIN" even though the
// two strings share no token at all — the exact failure this replaces.
// Deterministic patterns only (no embeddings, no provider involvement).
const IDENTITY_MEMORY_STATEMENT = new RegExp(
  `${NAME_STATEMENT.source}|\\bi(?:'m|\\s+am)\\s+(?!a\\b|an\\b|the\\b|not\\b|here\\b|there\\b|from\\b|in\\b|on\\b|at\\b|to\\b|with\\b|working\\b|building\\b|currently\\b|trying\\b|looking\\b|thinking\\b|using\\b|based\\b|learning\\b|studying\\b|going\\b|getting\\b|writing\\b|reading\\b|coding\\b|taking\\b|doing\\b)[a-z]`,
  'i'
);
const MEMORY_CONCEPTS = [
  {
    id: 'identity',
    query: {
      tokens: ['name', 'names', 'called', 'identity', 'myself'],
      patterns: [
        /\bwho\s+am\s+i\b/i,
        /\bwho\s+i\s+am\b/i, // "Do you know who I am?"
        /\bwhat'?s?\s+my\s+name\b/i,
        /\bwhat\s+is\s+my\s+name\b/i,
        /\bmy\s+name\b/i,
        /\bwhat\s+do\s+you\s+(?:know|remember)\s+about\s+me\b/i,
        /\btell\s+me\s+about\s+(?:me|myself)\b/i
      ]
    },
    memory: { tokens: ['name', 'names'], patterns: [IDENTITY_MEMORY_STATEMENT] }
  },
  {
    id: 'appearance',
    query: {
      tokens: ['theme', 'appearance', 'interface', 'dark', 'light'],
      patterns: [/\b(?:dark|light|system)\s+mode\b/i, /\b(?:skin|colou?rs?|background)\s+theme\b/i]
    },
    memory: {
      tokens: ['theme', 'appearance', 'dark', 'light'],
      patterns: [/\b(?:dark|light|system)\s+mode\b/i, /\b(?:skin|colou?rs?|background)\s+theme\b/i]
    }
  },
  {
    id: 'response',
    query: {
      tokens: ['explain', 'explanation', 'explanations', 'answer', 'answers', 'reply', 'replies', 'short', 'concise', 'detailed', 'simple', 'beginner', 'structure', 'format', 'teach', 'teaching', 'tutor', 'tutoring', 'scratch', 'basics'],
      patterns: [/\bhow\s+should\s+you\b/i, /\bcould\s+you\s+(?:explain|answer|keep|respond)\b/i, /\bfrom\s+scratch\b/i, /\b(?:teach|tutor)\s+me\b/i, /\bsimple\s+terms\b/i]
    },
    memory: {
      tokens: ['explain', 'explanations', 'answer', 'answers', 'reply', 'replies', 'short', 'concise', 'detailed', 'simple', 'beginner', 'friendly', 'structured', 'format', 'scratch'],
      patterns: [/\b(?:keep|make)\s+your\s+(?:answers|replies|responses|explanations)\b/i, /\b(?:explanations?|answers?)\s+(?:should|must|need)\s+be\b/i, /\b(?:from\s+scratch|simple\s+terms|beginner[- ]friendly)\b/i]
    }
  },
  {
    id: 'learning',
    query: {
      tokens: ['study', 'studying', 'learning', 'course', 'education', 'school', 'university', 'degree', 'major', 'subject'],
      patterns: [/\bwhat\s+am\s+i\s+studying\b/i]
    },
    memory: {
      tokens: ['study', 'studying', 'learning', 'course', 'education', 'school', 'university', 'degree', 'major'],
      patterns: [/\bi(?:'m|\s+am)\s+(?:currently\s+)?(?:learning|studying)\b/i, /\bmy\s+(?:course|major|degree|university|school)\b/i]
    }
  },
  {
    id: 'project',
    query: {
      tokens: ['project', 'projects', 'startup', 'codebase', 'architecture', 'architectures', 'refactor', 'refactoring'],
      patterns: [/\bwhat\s+(?:am\s+i|are\s+we)\s+(?:working\s+on|building)\b/i, /\b(?:its|their|the|this)\s+architecture\b/i, /\bhow\s+(?:should|do|can|would)\s+(?:i|we)\s+improve\s+(?:its|the|this)\b/i]
    },
    memory: {
      tokens: ['project', 'projects', 'startup', 'codebase', 'platform', 'platforms'],
      patterns: [/\b(?:my\s+(?:project|startup)|side[- ]project|product\s+idea)\b/i, /\b(?:i'm|we're|i\s+am|we\s+are)\s+(?:currently\s+)?(?:working\s+on|building|developing)\b/i, /\bthe\s+user\s+is\s+(?:currently\s+)?(?:developing|building|working\s+on|creating)\b/i]
    }
  },
  {
    id: 'goal',
    query: {
      tokens: ['goal', 'goals', 'dream', 'dreams', 'ambition', 'ambitions', 'target', 'targets'],
      patterns: [/\bwhat\s+(?:is|are)\s+my\s+(?:goal|dream|ambition)\b/i]
    },
    memory: {
      tokens: ['goal', 'goals', 'dream', 'dreams', 'ambition', 'ambitions'],
      patterns: [/\b(?:my\s+(?:goal|dream|ambition)|long[- ]term\s+plan|aspiring\s+to)\b/i]
    }
  },
  {
    id: 'decision',
    query: {
      tokens: ['decision', 'decisions', 'decide', 'decided', 'chose', 'choice', 'choose'],
      patterns: [/\bwhat\s+(?:did|i've|i\s+have)\s+(?:i|we)\s+decide\b/i]
    },
    memory: {
      tokens: ['decision', 'decisions', 'decided', 'chose', 'choice'],
      patterns: [/\b(?:i|we)\s+(?:decided|chose|settled\s+on)\b/i]
    }
  }
];

// Which concepts a text expresses (patterns OR exact content tokens).
const conceptsFor = (side, text) => {
  const hits = new Set();
  const tokens = new Set(tokenizeMemoryText(text));
  for (const concept of MEMORY_CONCEPTS) {
    const spec = concept[side];
    if (!spec) continue;
    if (spec.patterns.some((pattern) => pattern.test(text))) { hits.add(concept.id); continue; }
    if (spec.tokens.some((token) => tokens.has(token))) hits.add(concept.id);
  }
  return hits;
};

// --- Cross-conversation retrieval (Phase 4.3 §4, remediation §2) --------------
// Pure relevance selection over the owner's approved memories. Two signals,
// in order of authority:
//   1. CONCEPT match — the query asks about a subject (identity, theme,
//      learning style, project, goal, decision…) and the memory answers
//      that same subject. A concept hit outweighs any word overlap, and
//      when the query has a concept, memories about OTHER subjects are
//      gated out even if they share a stray word (nothing unrelated leaks
//      into the prompt).
//   2. LEXICAL match — identical or stemmed content tokens, so wording
//      that differs only in morphology ("explain" ↔ "explanations")
//      still retrieves.
// Results are capped by count and total characters; recency breaks ties.
// Secrets are re-scanned at retrieval time, so even a poisoned/stale row
// can never reach a provider's context.
export const selectRelevantMemories = (memories, prompt, { maxItems = 5, maxChars = 1200 } = {}) => {
  if (!Array.isArray(memories) || !memories.length) return [];
  const promptText = String(prompt || '');
  const promptTokens = new Set(tokenizeMemoryText(promptText));
  const queryConcepts = conceptsFor('query', promptText);
  const scored = [];
  for (const memory of memories) {
    const text = String(memory?.text || '');
    if (!text) continue;
    if (scanSensitive(text)) continue; // blocked from RETRIEVAL too (defense in depth)
    const tokens = tokenizeMemoryText(text);
    if (!tokens.length) continue;
    let lexical = 0;
    for (const token of tokens) {
      if (promptTokens.has(token)) { lexical += 1; continue; }
      // Fuzzy word match (prefix or shared stem) so "explain" recalls
      // "explanations" without embeddings (the cross-conversation recall
      // example of §4).
      for (const promptToken of promptTokens) {
        if (tokensMatch(token, promptToken)) { lexical += 0.5; break; }
      }
    }
    let conceptScore = 0;
    if (queryConcepts.size) {
      const memoryConcepts = conceptsFor('memory', text);
      for (const id of queryConcepts) {
        if (memoryConcepts.has(id)) conceptScore += 10;
      }
      // The query is about a subject this memory does not address: a stray
      // shared word must not drag it into the prompt.
      if (!conceptScore) continue;
    }
    const score = conceptScore + lexical;
    if (score > 0) scored.push({ memory, score, approvedAt: Number(memory.approvedAt) || 0 });
  }
  scored.sort((a, b) => b.score - a.score || b.approvedAt - a.approvedAt);
  const selected = [];
  let totalChars = 0;
  for (const { memory } of scored) {
    if (selected.length >= Math.max(1, maxItems)) break;
    const text = String(memory.text);
    if (totalChars + text.length > maxChars) {
      if (!selected.length) selected.push({ ...memory, text: text.slice(0, maxChars) });
      break;
    }
    selected.push(memory);
    totalChars += text.length;
  }
  return selected;
};

// Formats retrieved memories as the system-prompt block the shared layer
// injects BEFORE provider dispatch — one block, identical for every provider;
// a provider adapter only ever transports it.
// `totalKnown` (optional) tells the block that memories EXIST but none were
// relevant: the model must then admit nothing is saved instead of guessing.
export const buildMemoryContext = (memories, { totalKnown = 0 } = {}) => {
  if (!Array.isArray(memories) || !memories.length) {
    if (totalKnown > 0) {
      return 'Saved memories exist for this user, but NONE of them are relevant to this message. Do not quote, guess or claim any saved memory content. If the user asks for a saved fact (such as their name) that is not written here, say it is not saved.';
    }
    return '';
  }
  const lines = memories.map((memory) => {
    const category = MEMORY_CATEGORIES.includes(memory.category) ? memory.category : 'knowledge';
    return `- [${category}] ${String(memory.text)}`;
  });
  return [
    'Saved memories — facts the user explicitly authorized WHYspace to keep, listed here because they relate to this message. Use ONLY what is written below: never invent, extend, guess or recall anything else. If the answer (for example the user\'s name) is NOT written here, say it is not saved — never fabricate it or claim to remember it. If your answer would contradict one of them, say so instead of silently overriding it.',
    ...lines
  ].join('\n');
};

// --- Cloud-consent gate (Phase 4.3 §8) ---------------------------------------
// Local providers always receive the shared memory context (nothing leaves
// the machine). Any non-local host — cloud OR unknown/legacy entries —
// receives it ONLY when the resolved per-owner consent allows it.
// The gate itself has NO default: it answers a pure yes/no question. The
// default (ON when the owner never chose) lives in resolveCloudConsent
// below, so an explicit OFF is always honoured and an absent preference
// always means sharing is allowed.
export const shouldIncludeMemories = ({ location, shareMemoriesWithCloud } = {}) =>
  location === 'local' || shareMemoriesWithCloud === true;

// --- Cloud-consent resolution (Phase 4.3 remediation §4) ----------------------
// The SERVER resolves consent for every request from the persisted per-owner
// preference — a browser flag is never trusted as authorization.
//   - no stored preference            → true  (default ON for everyone)
//   - stored but not an explicit user choice → true (default ON)
//   - explicit user choice            → that choice (OFF survives restarts)
//   - preference unreadable (storage error)  → false (fail CLOSED: better to
//     withhold memories from a cloud provider than to leak them; local
//     providers are unaffected because shouldIncludeMemories short-circuits)
export const resolveCloudConsent = (stored) => {
  if (stored && typeof stored === 'object' && stored.unavailable === true) return false;
  if (!stored || typeof stored !== 'object') return true;
  if (stored.explicit !== true) return true;
  return stored.value === true;
};

// The owner_settings row key used for the cloud-sharing preference.
export const CLOUD_CONSENT_SETTING = 'shareMemoriesWithCloud';

// --- Model-facing instructions ------------------------------------------------
// Appended to the SHARED system prompt, so every provider behaves the same:
// acknowledge an explicit request honestly (the app has saved it silently),
// ask when ambiguous, never echo secrets. Implicit facts need no model
// cooperation at all — capture happens in the store, no cards in chat.
export const buildMemoryInstructions = ({ explicit, blockedSensitive } = {}) => {
  if (blockedSensitive && explicit?.explicit) {
    return 'Memory note: the user asked you to remember something, but it appears to contain a secret (password, API key, token or similar). Politely decline to treat it as something to remember and advise the user never to share secrets with assistants. Do not repeat the secret back.';
  }
  if (explicit?.explicit && explicit.ambiguous) {
    return 'Memory note: the user asked you to remember something, but it is unclear WHAT should be remembered. Ask one short, direct clarifying question about exactly what to keep in mind. Do not guess an interpretation.';
  }
  if (explicit?.explicit) {
    return 'Memory note: the user clearly asked you to remember something and the application has saved it as a memory for them. Acknowledge briefly and naturally. Never present memory content you were not given.';
  }
  return '';
};

// --- Memory store (silent capture) ---------------------------------------------
// Owner-scoped long-term memory lifecycle. Facts are captured SILENTLY at the
// success point of a turn (server.mjs calls `capture` once) — there is no
// pending/staging layer, no approval step and no card in chat (Phase 4.3 §1).
// Lifecycle: capture → (settings: edit / delete / clear all) → retrieval.
// Every method requires an ownerKey so one visitor's facts can never be read,
// edited or deleted by another. Persistence is optional: when injected, rows
// are written through so facts survive a restart; the in-process map stays
// authoritative for reads. Clock and id sources are injectable for tests.
export const createMemoryStore = ({
  now = Date.now,
  makeId = randomUUID,
  maxFactsPerOwner = 500,
  persistence = null
} = {}) => {
  // ownerKey -> Map(id -> fact)
  const approved = new Map();
  // Owners whose facts were loaded from persistence at least once.
  const hydrated = new Set();

  // Write-through helper. Persistence failures are logged WITHOUT the memory
  // content (privacy: no private text in logs) and never break a chat turn —
  // the in-memory copy stays authoritative for this process. `ok: false` from
  // the adapter (validation refused) is reported to the caller as a failure.
  const persist = (op, ...args) => {
    if (!persistence) return { ok: true };
    try {
      const result = persistence[op](...args);
      if (result && result.ok === false) return { ok: false, error: result.error || 'The memory could not be saved.' };
      return result ?? { ok: true };
    } catch (error) {
      console.error(`[WHYspace memory] persistence ${op} failed: ${error?.message || error}`);
      return { ok: false, error: 'The memory could not be saved.' };
    }
  };

  const bucket = (map, ownerKey) => {
    let entry = map.get(ownerKey);
    if (!entry) {
      entry = new Map();
      map.set(ownerKey, entry);
    }
    return entry;
  };

  // Lazy, per-owner hydration: the first access for an owner loads their rows
  // from the database exactly once; later reads (including retrieval on every
  // chat request) are pure map lookups.
  const currentApproved = (ownerKey) => {
    if (!hydrated.has(ownerKey)) {
      hydrated.add(ownerKey);
      if (persistence) {
        try {
          const rows = persistence.list(ownerKey) || [];
          const entry = bucket(approved, ownerKey);
          for (const row of rows) {
            if (row?.id && !entry.has(row.id)) entry.set(row.id, row);
          }
        } catch (error) {
          console.error(`[WHYspace memory] persistence list failed: ${error?.message || error}`);
        }
      }
    }
    return approved.get(ownerKey);
  };
  const approvedList = (ownerKey) => [...(currentApproved(ownerKey)?.values() || [])];

  const buildFact = (candidate, existing = null) => {
    const timestamp = now();
    return {
      id: existing?.id || makeId(),
      text: String(candidate.text).trim(),
      category: MEMORY_CATEGORIES.includes(candidate.category) ? candidate.category : 'knowledge',
      explicit: candidate.explicit === true,
      origin: { reason: String(candidate.reason || '').slice(0, 120) },
      ...(existing ? { createdAt: existing.createdAt } : { createdAt: timestamp }),
      updatedAt: timestamp,
      approvedAt: existing?.approvedAt ?? timestamp
    };
  };

  // Silent capture for one turn's candidates. No prompts, no pending layer:
  //   - secrets are refused outright (never stored, never surfaced);
  //   - identical text already stored is dropped (dedupe);
  //   - a fact that CONFLICTS with a stored one of the same category is a
  //     correction: the newest statement WINS via ONE atomic replace (delete
  //     old + insert new, committed or rolled back together), so a stale copy
  //     can never linger next to its replacement;
  //   - everything else is inserted and written through.
  // Returns the facts actually stored (new or replaced), in input order.
  const capture = (ownerKey, candidates) => {
    if (!ownerKey || !Array.isArray(candidates)) return [];
    // Ensure the owner's bucket exists even before the first hydration
    // (fresh owner, or persistence unavailable).
    const entry = currentApproved(ownerKey) || bucket(approved, ownerKey);
    const stored = [];
    for (const candidate of candidates) {
      if (stored.length >= MAX_CANDIDATES_PER_TURN) break;
      const text = String(candidate?.text || '').trim();
      if (!text || text.length > MAX_MEMORY_TEXT) continue;
      if (scanSensitive(text)) continue; // never store secrets (defense in depth)
      const category = MEMORY_CATEGORIES.includes(candidate?.category) ? candidate.category : 'knowledge';
      const normalized = normalizeMemoryText(text);
      let duplicate = false;
      for (const existing of (entry?.values() || [])) {
        if (normalizeMemoryText(existing.text) === normalized) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue; // already remembered, nothing to do
      if (entry.size >= maxFactsPerOwner) break;
      const conflict = findConflictingMemory(approvedList(ownerKey), { text, category });
      const fact = buildFact({ ...candidate, text, category }, conflict || null);
      if (conflict && persistence) {
        const replaced = persist('replace', ownerKey, conflict.id, fact);
        if (!replaced.ok) continue; // refused write: keep BOTH facts untouched
        entry.delete(conflict.id);
        entry.set(fact.id, fact);
        stored.push(fact);
        continue;
      }
      if (conflict) entry.delete(conflict.id);
      entry.set(fact.id, fact);
      const written = persist('insert', ownerKey, fact);
      if (!written.ok) {
        // A refused insert must not leave an unbacked fact in memory.
        entry.delete(fact.id);
        continue;
      }
      stored.push(fact);
    }
    return stored;
  };

  return {
    // Silent capture of one turn's candidates (see above).
    capture,

    // Stored facts (read surface for retrieval, the settings UI and tests).
    // Triggers the one-time lazy load from persistence, so a brand new store —
    // e.g. after a server restart — returns the same list.
    listApproved(ownerKey) {
      if (!ownerKey) return [];
      return approvedList(ownerKey);
    },

    // Conflicting stored facts for a candidate (same rule `capture` uses, so
    // detection and storage can never disagree). Used by tests and the
    // summary layer to reason about corrections.
    findConflicts(ownerKey, candidates) {
      if (!ownerKey || !Array.isArray(candidates) || !candidates.length) return [];
      const saved = approvedList(ownerKey);
      const conflicts = [];
      for (const candidate of candidates) {
        const conflict = findConflictingMemory(saved, candidate);
        if (conflict) conflicts.push(conflict);
      }
      return conflicts;
    },

    // Edit a stored fact in place (same id — the settings UI's Edit).
    // Validates: length, category, and secrets blocked BEFORE anything is
    // written (not model-refusal dependent). Returns { ok, memory },
    // { missing: true }, or { error }.
    updateApproved(ownerKey, id, edits = {}) {
      if (!ownerKey) return { missing: true };
      const entry = currentApproved(ownerKey);
      const existing = entry?.get(id);
      if (!existing) return { missing: true };
      const text = edits.text !== undefined ? String(edits.text).trim() : existing.text;
      if (!text || text.length > MAX_MEMORY_TEXT) return { error: 'Memory text must be between 1 and 400 characters.' };
      const category = edits.category !== undefined ? edits.category : existing.category;
      if (!MEMORY_CATEGORIES.includes(category)) return { error: `Unknown category. Use one of: ${MEMORY_CATEGORIES.join(', ')}.` };
      if (scanSensitive(text)) return { error: 'That looks like it contains a secret, so it cannot be saved as a memory.' };
      const updated = { ...existing, text, category, updatedAt: now() };
      const written = persist('update', ownerKey, id, { text, category, updatedAt: updated.updatedAt });
      if (!written.ok) return { error: written.error || 'This memory could not be updated. Please try again.' };
      entry.set(id, updated);
      return { ok: true, memory: updated };
    },

    // Permanently delete a stored fact. The row is removed from the database,
    // so future retrieval (and a future restart) can never see it. Returns
    // false when the id is unknown FOR THIS OWNER — another user's id simply
    // does not exist here (owner isolation).
    deleteApproved(ownerKey, id) {
      if (!ownerKey) return false;
      const entry = currentApproved(ownerKey);
      if (!entry?.has(id)) return false;
      entry.delete(id);
      persist('delete', ownerKey, id);
      return true;
    },

    // Clear ALL long-term memories for one owner (Settings → "Clear all"),
    // WITHOUT touching conversations. The database rows are deleted too, so
    // nothing can come back on restart or from a stale derived summary.
    // Returns the number of facts removed.
    clearApproved(ownerKey) {
      if (!ownerKey) return 0;
      const entry = currentApproved(ownerKey);
      const count = entry?.size || 0;
      if (persistence && typeof persistence.deleteAll === 'function') {
        const cleared = persist('deleteAll', ownerKey);
        if (!cleared.ok) return 0; // refused write: nothing removed
      }
      approved.delete(ownerKey);
      hydrated.delete(ownerKey);
      return count;
    },

    // --- Cloud-sharing consent (Phase 4.3 remediation §7) ------------------
    // The preference is persisted PER OWNER through the same injected
    // persistence adapter (owner_settings row in the existing user database —
    // no second DB), so it survives restarts and is consistent across
    // conversations. Reads return `null` when nothing was ever stored, which
    // resolveCloudConsent() turns into the default ON.
    getConsent(ownerKey) {
      if (!ownerKey || !persistence || typeof persistence.getSetting !== 'function') return null;
      try {
        const setting = persistence.getSetting(ownerKey, CLOUD_CONSENT_SETTING);
        return setting && typeof setting === 'object' ? setting : null;
      } catch (error) {
        console.error(`[WHYspace memory] consent read failed: ${error?.message || error}`);
        // Fail CLOSED: if the stored choice cannot be read, assume the user
        // said OFF rather than risking a cloud transmission they refused.
        return { key: CLOUD_CONSENT_SETTING, value: false, explicit: false, unavailable: true };
      }
    },

    // Explicit user action only (the Settings toggle). Writes an EXPLICIT
    // record so a later default never overwrites the choice. Returns
    // { ok, value } or { ok: false, error } — a failed write changes nothing.
    setConsent(ownerKey, allowed) {
      if (!ownerKey) return { ok: false, error: 'A session is required to change this setting.' };
      if (!persistence || typeof persistence.setSetting !== 'function') {
        return { ok: false, error: 'Cloud sharing preferences cannot be saved on this server.' };
      }
      const value = allowed === true;
      try {
        const result = persistence.setSetting(ownerKey, CLOUD_CONSENT_SETTING, { value, explicit: true });
        if (result && result.ok === false) {
          return { ok: false, error: result.error || 'The preference could not be saved.' };
        }
        return { ok: true, value };
      } catch (error) {
        console.error(`[WHYspace memory] consent write failed: ${error?.message || error}`);
        return { ok: false, error: 'The preference could not be saved.' };
      }
    },

    // Housekeeping helper for tests: drop everything stored for one owner.
    // With persistence the next access re-hydrates from the database (the
    // database is the source of truth for stored memories).
    clearOwner(ownerKey) {
      approved.delete(ownerKey);
      hydrated.delete(ownerKey);
    }
  };
};

// Route-layer validation helpers so error copy stays consistent with the
// store's own rules.
export const validateMemoryText = (value) => {
  const text = String(value ?? '').trim();
  if (!text || text.length > MAX_MEMORY_TEXT) {
    return { ok: false, error: 'Memory text must be between 1 and 400 characters.' };
  }
  return { ok: true, text };
};

export const validateMemoryCategory = (value) => {
  if (!MEMORY_CATEGORIES.includes(value)) {
    return { ok: false, error: `Unknown category. Use one of: ${MEMORY_CATEGORIES.join(', ')}.` };
  }
  return { ok: true, category: value };
};
