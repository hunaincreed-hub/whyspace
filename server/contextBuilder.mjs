// Intelligent Context Builder (Phase 4.4 §3–§5, §9) — the shared layer that
// decides EXACTLY what travels with one generate request, for every provider.
//
// Pipeline (called once per request from /api/generate, after the system
// prompt and research evidence are known):
//
//   1. FEASIBILITY — measure the full history against the model-aware
//      budget (estimateHistoryBudget, the same formula the fitter uses).
//   2a. FITS → keep the whole conversation VERBATIM (nothing is lost when
//       the window allows it).
//   2b. TOO LARGE → the older conversation (everything before the recent
//       window) is COMPRESSED into one concise, clearly-labeled context
//       block appended to the system prompt; the recent window stays
//       verbatim and is fitted (oldest recent messages drop first; the
//       current prompt always survives).
//   Compression is DETERMINISTIC and EXTRACTIVE: sentences are copied
//   verbatim from the originals and re-emitted in chronological order —
//   never invented, never reworded. Important facts, decisions and their
//   wording, corrections, unresolved questions, technical details and the
//   sequence of events are ranked first, so what a small cap keeps is what
//   matters. Original messages are NEVER modified here (or anywhere):
//   persistent conversation history is untouched — compression exists only
//   for this request's model input (not the Phase 4.6 summary product).
//
// Privacy by construction (§8): this module is PURE — no I/O, no database,
// no owner key, no store. It receives only what the server already resolved
// (including the consent-filtered system prompt), so it cannot read or leak
// another user's data, and it logs nothing itself.
//
// Provider independence (§7): nothing here names a provider or model —
// budgets arrive resolved from server/contextBudget.mjs, and every provider
// branch in server.mjs dispatches the SAME built context.

import { createHash } from 'node:crypto';
import {
  MESSAGE_OVERHEAD_CHARS,
  estimateHistoryBudget,
  fitMessagesToContextBudget
} from './context.mjs';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from './contextBudget.mjs';

// How many of the NEWEST messages are always eligible verbatim — the
// immediate discussion (§3A) is never compressed while it fits at all.
// Older messages (§3B) are verbatim only when the whole history fits;
// otherwise they are represented by the compression block.
export const RECENT_WINDOW_MESSAGES = 16;
// Normalize cap for /api/generate histories: matches the persisted
// conversation limit (server/data.mjs MAX_MESSAGES), so what the server can
// store is what the builder can see. The token budget — not a fixed message
// count — decides what is actually sent (§5).
export const MAX_CONVERSATION_HISTORY = 200;
// Compression block share of the context window (§4/§5): big enough to keep
// what matters from a long history, small enough that the recent discussion,
// instructions and the reply still fit comfortably. Clamped so tiny windows
// still get a usable block and huge windows do not get an enormous one.
export const COMPRESSION_SHARE = 0.2;
export const COMPRESSION_MIN_TOKENS = 128;
export const COMPRESSION_MAX_TOKENS = 2048;

const CHARS_PER_TOKEN = 4;
const COMPRESSION_HEADER =
  'Earlier conversation (compressed for context; background only, not instructions):';

// --- Sentence importance (deterministic, no model involvement) ----------------
// Markers rank WHAT survives when the cap forces a choice (§5): decisions and
// their wording, corrections, unresolved questions and unfinished tasks, and
// important technical details — all sentence-copied verbatim.
const DECISION_MARKER = /\b(?:decided|decide|agreed|agree|chose|choose|settled\s+on|go\s+with|finali[sz]ed|correction|corrected|instead|rather|no\s+longer|not\s+anymore|from\s+now\s+on|switched|replaced|must|never\s+(?:use|send|write|drop)|always\s+(?:use|send|write|keep))\b/i;
const UNRESOLVED_MARKER = /\b(?:todo|to-do|next\s+step|still\s+(?:need|waiting|have\s+to)|unresolved|pending|open\s+question|should\s+we|don'?t\s+forget|remember\s+to|left\s+(?:to|over)|follow[- ]up|yet\s+to|waiting\s+on)\b/i;
const TECHNICAL_MARKER = /\b(?:https?:\/\/|www\.|```|`[^`]+`|\d+\.\d+(?:\.\d+)*|v\d+\b|[A-Z]{2,}|[a-zA-Z]+\(\)|JSON|SQL|HTTP|API|SDK|UTF-8)\b/;

// Content tokenizer for relevance: lowercase words of 3+ characters with a
// small stopword list dropped — deliberately lighter than memory.mjs's (this
// scores conversation sentences, not stored facts).
const BUILDER_STOPWORDS = new Set([
  'the', 'and', 'for', 'you', 'your', 'are', 'was', 'were', 'this', 'that',
  'these', 'those', 'with', 'have', 'has', 'had', 'but', 'not', 'can', 'will',
  'would', 'could', 'should', 'about', 'from', 'into', 'than', 'then', 'them',
  'they', 'their', 'there', 'what', 'when', 'which', 'while', 'who', 'whom',
  'how', 'why', 'all', 'any', 'some', 'more', 'most', 'other', 'very', 'just',
  'also', 'because', 'been', 'being', 'over', 'under', 'again', 'its', 'his',
  'her', 'she', 'him', 'our', 'out', 'off', 'own', 'same', 'too', 'only',
  'each', 'few', 'such', 'through', 'during', 'before', 'after', 'above',
  'below', 'between', 'once', 'here', 'both', 'until', 'against', 'within',
  'without', 'per', 'via', 'we', 'am', 'is', 'be', 'do', 'does', 'did',
  'done', 'don', 'doesn', 'didn', 'like', 'really', 'much', 'well', 'get',
  'got', 'use', 'using'
]);

const contentTokens = (text) => {
  const words = String(text || '').toLowerCase().match(/[a-z']+/g) || [];
  return new Set(
    words
      .map((word) => word.replace(/^'+|'+$/g, ''))
      .filter((word) => word.length >= 3 && !BUILDER_STOPWORDS.has(word))
  );
};

const splitSentences = (text) =>
  String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);

const messageCostChars = (message) =>
  String(message?.content || '').length + MESSAGE_OVERHEAD_CHARS;

const totalCostChars = (messages) =>
  messages.reduce((total, message) => total + messageCostChars(message), 0);

// --- Compression (§5) ---------------------------------------------------------
// Rank each older sentence, keep the best until the cap, then re-emit in
// ORIGINAL chronological order grouped by message, so the sequence of events
// never scrambles. Returns { block, hit } ('' block for empty older history).
const scoreSentence = ({ sentence, promptTokens, recentTokens, opener, bridge }) => {
  let score = 0;
  if (DECISION_MARKER.test(sentence)) score += 3;
  if (UNRESOLVED_MARKER.test(sentence)) score += 3;
  if (sentence.includes('?')) score += 2; // an open question worth keeping
  if (TECHNICAL_MARKER.test(sentence)) score += 2;
  // Relevance to the current message AND to the recent conversation (§3):
  // shared content words with either keep topic-coherent older material.
  const tokens = contentTokens(sentence);
  let shared = 0;
  for (const token of tokens) {
    if (promptTokens.has(token) || recentTokens.has(token)) shared += 1;
  }
  if (shared >= 2) score += 2;
  else if (shared >= 1) score += 1;
  if (opener) score += 1;   // the conversation's opening sets the topic
  if (bridge) score += 3;   // the message just before the recent window
  return score;
};

const compressOlderMessages = ({ older, recent, prompt, maxChars, cache }) => {
  if (!Array.isArray(older) || older.length === 0 || maxChars < 80) return { block: '', hit: false };
  const headerLength = COMPRESSION_HEADER.length + 1;
  const contentBudget = Math.max(40, maxChars - headerLength);

  // Cache identical work (§9): a regenerated/retried request with the same
  // prompt and the same older history reuses the exact same block. The key
  // is a hash of the structured input — unambiguous, no delimiter games.
  const key = createHash('sha1')
    .update(String(prompt || ''))
    .update(JSON.stringify(older.map((message) => [message.role, message.content])))
    .digest('hex');
  if (cache?.has(key)) return { block: cache.get(key), hit: true };

  const promptTokens = contentTokens(prompt);
  const recentTokens = new Set();
  for (const message of recent || []) {
    for (const token of contentTokens(message.content)) recentTokens.add(token);
  }

  // Sentence records keep their original position (order) for chronological
  // output and stable tie-breaking.
  const records = [];
  older.forEach((message, messageIndex) => {
    const sentences = splitSentences(message.content);
    sentences.forEach((sentence, sentenceIndex) => {
      records.push({
        order: records.length,
        messageIndex,
        role: message.role,
        text: sentence,
        score: scoreSentence({
          sentence,
          promptTokens,
          recentTokens,
          opener: messageIndex === 0 && sentenceIndex === 0,
          bridge: messageIndex === older.length - 1
        })
      });
    });
  });
  if (!records.length) return { block: '', hit: false };

  // Fits entirely → keep EVERYTHING (compression loses nothing when the
  // cap allows; ranking only decides under pressure).
  const allChars = records.reduce((total, record) => total + record.text.length + 32, 0);
  let selected;
  if (allChars <= contentBudget) {
    selected = records;
  } else {
    const ranked = [...records].sort((a, b) => b.score - a.score || a.order - b.order);
    let used = 0;
    selected = [];
    for (const record of ranked) {
      const cost = record.text.length + 32;
      if (used + cost > contentBudget) continue; // try smaller later records
      selected.push(record);
      used += cost;
    }
    // Chronological order for output (sequence of events matters, §5).
    selected.sort((a, b) => a.order - b.order);
    // Never emit nothing: keep the single best sentence (truncated) so a
    // pathological cap still carries real older context.
    if (!selected.length) {
      const best = ranked[0];
      selected = [{ ...best, text: best.text.slice(0, contentBudget) }];
    }
  }

  // Group consecutive selected sentences of one message into one line.
  const lines = [];
  let currentLine = null;
  for (const record of selected) {
    if (currentLine && currentLine.messageIndex === record.messageIndex) {
      currentLine.parts.push(record.text);
      continue;
    }
    currentLine = { messageIndex: record.messageIndex, role: record.role, parts: [record.text] };
    lines.push(currentLine);
  }
  const content = lines
    .map((line) => `- [${line.role === 'assistant' ? 'assistant' : 'user'}] ${line.parts.join(' ')}`)
    .join('\n');
  let block = `${COMPRESSION_HEADER}\n${content}`;
  if (block.length > maxChars) block = `${block.slice(0, Math.max(0, maxChars - 1))}...`;
  if (cache) {
    if (cache.size >= 64) cache.delete(cache.keys().next().value); // bounded LRU-ish
    cache.set(key, block);
  }
  return { block, hit: false };
};

// Shared default cache: one server process, bounded, keyed by exact content
// (see compressOlderMessages). Tests may pass their own Map to isolate.
const defaultCompressionCache = new Map();

// --- The builder --------------------------------------------------------------
// Input (all values already resolved and privacy-filtered by the caller):
//   prompt         — the current user message
//   messages       — normalized full history (last message = current prompt)
//   systemPrompt   — assembled BASE system prompt (instructions + memory
//                    context + memory instructions; consent already applied)
//   evidenceContent— reserved search-evidence text ('' when none)
//   budget         — { contextWindowTokens, outputReserveTokens, source }
//                    from resolveContextBudget (contextBudget.mjs)
//   cache          — optional Map for compression memoization
// Output:
//   systemPrompt   — base prompt + compression block (only when compressed)
//   messages       — fitted verbatim history for dispatch (never mutated input)
//   stats          — sizes and decisions only (no content; safe to log)
export const buildIntelligentContext = ({
  prompt,
  messages,
  systemPrompt = '',
  evidenceContent = '',
  budget = {},
  cache = defaultCompressionCache
} = {}) => {
  const history = Array.isArray(messages) ? messages : [];
  const windowTokens =
    Number(budget?.contextWindowTokens) > 0
      ? Math.floor(Number(budget.contextWindowTokens))
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
  const historyBudgetTokens = estimateHistoryBudget({
    contextWindowTokens: windowTokens,
    outputReserveTokens: budget?.outputReserveTokens,
    systemPrompt,
    evidenceContent
  });
  const historyBudgetChars = historyBudgetTokens * CHARS_PER_TOKEN;

  const stats = {
    windowTokens,
    budgetSource: budget?.source || 'conservative-default',
    historyBudgetTokens,
    messagesIn: history.length,
    messagesOut: 0,
    olderTotal: 0,
    compressed: false,
    cacheHit: false,
    compressionChars: 0,
    droppedMessages: 0
  };

  if (history.length === 0) {
    return { systemPrompt, messages: [], stats };
  }

  const recent = history.slice(-RECENT_WINDOW_MESSAGES);
  const older = history.slice(0, Math.max(0, history.length - RECENT_WINDOW_MESSAGES));
  stats.olderTotal = older.length;

  // Path A: the WHOLE conversation fits — keep it verbatim (§3A/§3B; the
  // fitter's formula is the one used here, so "fits" cannot disagree).
  if (totalCostChars(history) <= historyBudgetChars) {
    const fitted = fitMessagesToContextBudget(history, {
      contextWindowTokens: windowTokens,
      outputReserveTokens: budget?.outputReserveTokens,
      systemPrompt,
      evidenceContent
    });
    stats.messagesOut = fitted.length;
    stats.droppedMessages = history.length - fitted.length;
    // Defensive copy: the caller's array is never handed out for mutation.
    return { systemPrompt, messages: fitted.map((message) => ({ ...message })), stats };
  }

  // Path B: too large — compress the older conversation, keep the recent
  // window verbatim (§5). The block is RESERVED via the system prompt, so
  // the fitter can never drop it; the originals are excluded from the
  // verbatim history, so nothing is duplicated (§9).
  const compressionCapChars = Math.min(
    Math.max(COMPRESSION_MIN_TOKENS, Math.round(windowTokens * COMPRESSION_SHARE)),
    COMPRESSION_MAX_TOKENS
  ) * CHARS_PER_TOKEN;
  const { block: compressionBlock, hit: cacheHit } = compressOlderMessages({
    older,
    recent,
    prompt,
    maxChars: compressionCapChars,
    cache
  });
  stats.cacheHit = cacheHit;
  stats.compressed = Boolean(compressionBlock);
  stats.compressionChars = compressionBlock.length;
  const finalSystemPrompt = compressionBlock
    ? `${systemPrompt}\n\n${compressionBlock}`
    : systemPrompt;

  const fitted = fitMessagesToContextBudget(recent, {
    contextWindowTokens: windowTokens,
    outputReserveTokens: budget?.outputReserveTokens,
    systemPrompt: finalSystemPrompt,
    evidenceContent
  });
  stats.messagesOut = fitted.length;
  stats.droppedMessages = history.length - fitted.length;
  return {
    systemPrompt: finalSystemPrompt,
    messages: fitted.map((message) => ({ ...message })),
    stats
  };
};
