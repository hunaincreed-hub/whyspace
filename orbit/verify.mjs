// Orbit Agents — evidence verification (distinct from citation validation).
//
// Citation validation (orbit/executor.mjs) answers: "does the cited source ID
// exist, and does this URL come from the evidence set?" — a mechanical check.
// This module answers the separate question: "does the retrieved evidence
// actually support this claim?" It reads the cited sources' evidence text
// (search snippet and/or fetched page text) and assigns one of:
//
//   supported     — Supported by retrieved evidence
//   partial       — Partially supported (evidence matches partly; claim kept
//                   with a visible "Partially supported" note)
//   not_verified  — Not verified from available evidence (labelled inline)
//   gap           — the sentence itself states missing information (recorded,
//                   never labelled)
//
// Scoring is lexical token overlap plus numeric fidelity (a claim's figures
// must appear in its evidence). It is a deterministic heuristic, not semantic
// proof: it never invents citations and never upgrades a claim without
// matching evidence text. Thresholds live in CLAIM_THRESHOLDS.

export const CLAIM_STATUS = Object.freeze({
  SUPPORTED: 'supported',
  PARTIAL: 'partial',
  NOT_VERIFIED: 'not_verified',
  GAP: 'gap'
});

export const STATUS_LABELS = Object.freeze({
  supported: 'Supported by retrieved evidence',
  partial: 'Partially supported',
  not_verified: 'Not verified from available evidence',
  gap: 'Evidence gap (stated in the report)'
});

export const CLAIM_THRESHOLDS = Object.freeze({ support: 0.4, partial: 0.15 });

const MARKER_PATTERN = /\*\((?:Not verified from available evidence|Partially supported|Unverified — no evidence attached)\)\*/;
const UNCERTAINTY_PATTERN = /(?:could not|cannot|can't|couldn't|not (?:found|confirmed|verified|clear|documented|available|covered|listed|determined|reported)|remains? (?:unverified|unclear|unknown|open)|is (?:unknown|unclear|unverified)|no (?:evidence|sources|excerpts|mention|data)|not enough evidence|additional research|unverified|did not (?:appear|find|match|cover)|does not (?:appear|include|confirm|cover|mention|state))/i;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those', 'of', 'to', 'in',
  'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'about', 'as', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'it', 'its', 'they', 'their', 'them', 'we', 'our', 'you', 'your', 'he', 'she',
  'his', 'her', 'not', 'no', 'do', 'does', 'did', 'can', 'may', 'would', 'could', 'should', 'will', 'shall',
  'have', 'has', 'had', 'also', 'such', 'any', 'all', 'some', 'most', 'more', 'other', 'there', 'here', 'when',
  'where', 'which', 'who', 'whom', 'what', 'how', 'why', 'per', 'each', 'both', 'between', 'via', 'up', 'out',
  'so', 'only', 'very', 'just', 'even', 'one', 'two', 'three'
]);

// Content tokens: lowercase words, digits kept (length 1 allowed if numeric),
// stopwords removed.
export const tokenize = (text) => String(text || '')
  .toLowerCase()
  .split(/[^a-z0-9%$]+/)
  .map((token) => token.replace(/^[%$]+|[%$]+$/g, ''))
  .filter((token) => token && (token.length >= 2 || /\d/.test(token)) && !STOPWORDS.has(token));

const evidenceTokens = (source, cache, index) => {
  if (!cache.has(index)) cache.set(index, new Set(tokenize(source.evidenceText || `${source.snippet || ''} ${source.pageText || ''}`)));
  return cache.get(index);
};

// Lexical support of a claim against one source's evidence tokens.
// Numeric fidelity: if the claim states figures that the evidence does not
// contain, the score is capped near zero — a claim's key numbers must appear.
export const supportScore = (claimTokenList, evidenceTokenSet) => {
  if (!claimTokenList.length || !evidenceTokenSet) return 0;
  const claimNumbers = claimTokenList.filter((token) => /\d/.test(token));
  const overlap = claimTokenList.filter((token) => evidenceTokenSet.has(token)).length;
  let score = overlap / claimTokenList.length;
  if (claimNumbers.length) {
    const present = claimNumbers.filter((token) => evidenceTokenSet.has(token)).length;
    if (present === 0) score = Math.min(score, 0.1);
    else score += 0.15 * (present / claimNumbers.length);
  }
  return Math.min(1, score);
};

const splitSentences = (text) => {
  // Split after terminal punctuation only when the next token starts a new
  // clause (uppercase, digit, quote, parenthesis). Leading citation markers
  // and abbreviations like "e.g." therefore do not detach claims from their
  // citations.
  const parts = String(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/);
  return parts.filter((part) => part.trim());
};

// Citation markers are pointers, not content: they are stripped before
// scoring so [2] never masquerades as the number "2" and trips the
// numeric-fidelity check.
const CITATION_MARKER_PATTERN = /\[\d[\d,\s–-]*\]/g;

const validCitationsIn = (text, count) => {
  const found = new Set();
  const pattern = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
  for (const match of String(text).matchAll(pattern)) {
    const body = match[1].trim();
    if (/^\d{1,3}(,\d{3})+$/.test(body)) continue;
    const numbers = [];
    let valid = true;
    for (const part of body.split(',')) {
      const range = part.trim().match(/^(\d+)\s*[-–]\s*(\d+)$/);
      if (range) {
        const from = Number(range[1]);
        const to = Number(range[2]);
        if (to - from > 50 || to > 50) { valid = false; break; }
        for (let n = Math.min(from, to); n <= Math.max(from, to); n += 1) numbers.push(n);
      } else if (/^\d+$/.test(part.trim())) {
        const value = Number(part);
        if (value > 50) { valid = false; break; }
        numbers.push(value);
      } else { valid = false; break; }
    }
    if (!valid || !numbers.length) continue;
    if (numbers.every((n) => n >= 1 && n <= count)) numbers.forEach((n) => found.add(n));
  }
  return [...found];
};

// Verifies every sentence in the enforced sections (Answer, Findings) against
// the retrieved evidence and returns the body with inline status notes plus a
// structured claim list for the UI. Lines starting with editorial italics and
// already-labelled sentences are left untouched (idempotent).
export const verifyClaims = (body, sources) => {
  const count = sources.length;
  const tokenCache = new Map();
  const claims = [];
  const counts = { supported: 0, partial: 0, not_verified: 0, gap: 0 };
  const stats = { labelledPartial: 0, labelledNotVerified: 0 };

  const lines = String(body || '').split('\n');
  let currentSection = null;

  const rebuilt = lines.map((line, index) => {
    if (/^#{1,4}\s/.test(line)) {
      const heading = line.replace(/^#{1,4}\s*/, '').trim().toLowerCase();
      currentSection = heading === 'answer' || heading === 'findings' ? heading : null;
      return line;
    }
    if (!currentSection) return line;
    const trimmed = line.trim();
    if (!trimmed || /^(_|\*_|---|\*\*\*)/.test(trimmed)) return line;

    // Structure → claim mapping (quality gate): numbered and bulleted list
    // items are verified exactly like prose (their prefix is preserved), and
    // table rows become one factual claim per row (cells joined; the label,
    // when needed, is placed in the last cell so the row stays a valid row).
    // An unsupported claim cannot bypass verification by moving from a
    // paragraph into a list or table. Headings, separator rows, and purely
    // structural or trivial text (fewer than two content tokens) are never
    // treated as factual claims.
    let prefix = '';
    let rowCells = null;
    let content = trimmed;
    if (/^\|.*\|$/.test(trimmed)) {
      const next = String(lines[index + 1] || '').trim();
      if (/^\|[\s:|-]+\|$/.test(next)) return line; // header row — structural text, never a claim
      if (/^\|[\s:|-]+\|$/.test(trimmed)) return line; // separator row — structural
      const cells = trimmed.slice(1, -1).split('|').map((cell) => cell.trim());
      if (!cells.filter(Boolean).length) return line;
      rowCells = cells;
      content = cells.filter(Boolean).join('; ');
    } else {
      const listItem = trimmed.match(/^((?:[-*+]|\d+[.)])\s+)(.*)$/);
      if (listItem) {
        prefix = listItem[1];
        content = listItem[2];
      }
    }

    const lineCitations = validCitationsIn(content, count);
    const sentences = rowCells ? [content] : splitSentences(content);
    if (!sentences.length) return line;

    let changed = false;
    const rebuiltLine = sentences.map((sentenceRaw) => {
      const sentence = sentenceRaw.trim();
      if (MARKER_PATTERN.test(sentence)) return sentenceRaw; // already labelled
      if (/^(\*|_)/.test(sentence)) return sentenceRaw;       // editorial italics
      if (MARKER_PATTERN.test(sentence.replace(/\s*\*\([^)]*\)\*\s*$/, ''))) return sentenceRaw;

      const tokens = tokenize(sentence.replace(CITATION_MARKER_PATTERN, ' '));
      if (tokens.length < 2) return sentenceRaw; // too little content to verify

      const ownCitations = validCitationsIn(sentence, count);
      const effective = ownCitations.length ? ownCitations : lineCitations;
      const isUncertainty = UNCERTAINTY_PATTERN.test(sentence) || /\bunverified\b/i.test(sentence);

      let best = 0;
      if (effective.length) {
        for (const id of effective) {
          const source = sources[id - 1];
          if (!source) continue;
          const evidenceSet = evidenceTokens(source, tokenCache, id - 1);
          if (!evidenceSet.size) continue;
          best = Math.max(best, supportScore(tokens, evidenceSet));
        }
      } else {
        // No citation anywhere in the line: compare against the whole corpus
        // to decide whether the evidence at least contains this claim.
        for (let index = 0; index < sources.length; index += 1) {
          const evidenceSet = evidenceTokens(sources[index], tokenCache, index);
          if (!evidenceSet.size) continue;
          best = Math.max(best, supportScore(tokens, evidenceSet));
          if (best >= CLAIM_THRESHOLDS.support) break;
        }
      }

      let status;
      if (isUncertainty && best < CLAIM_THRESHOLDS.support) {
        status = CLAIM_STATUS.GAP;
      } else if (best >= CLAIM_THRESHOLDS.support) {
        status = CLAIM_STATUS.SUPPORTED;
      } else if (best >= CLAIM_THRESHOLDS.partial) {
        status = CLAIM_STATUS.PARTIAL;
      } else {
        status = CLAIM_STATUS.NOT_VERIFIED;
      }

      claims.push({
        section: currentSection,
        text: sentence.replace(MARKER_PATTERN, '').replace(/\s*\|\s*/g, ' — ').slice(0, 240),
        status,
        citations: effective,
        score: Math.round(best * 100) / 100
      });
      counts[status] += 1;

      if (status === CLAIM_STATUS.PARTIAL) {
        stats.labelledPartial += 1;
        changed = true;
        return `${sentenceRaw.replace(/\s+$/, '')} *(Partially supported)*`;
      }
      if (status === CLAIM_STATUS.NOT_VERIFIED) {
        stats.labelledNotVerified += 1;
        changed = true;
        return `${sentenceRaw.replace(/\s+$/, '')} *(Not verified from available evidence)*`;
      }
      return sentenceRaw;
    }).join(' ');

    if (!changed) return line;
    if (rowCells) {
      // Reassemble a valid table row, placing any label in the last cell so
      // the row keeps its cell structure (a label is the only per-row change;
      // the joined cell text itself is never rewritten).
      const markerMatch = rebuiltLine.match(MARKER_PATTERN);
      if (!markerMatch) return `| ${rowCells.join(' | ')} |`;
      const cells = [...rowCells];
      cells[cells.length - 1] = `${cells[cells.length - 1]} ${markerMatch[0]}`.trim();
      return `| ${cells.join(' | ')} |`;
    }
    return `${prefix}${rebuiltLine}`;
  });

  return { body: rebuilt.join('\n'), claims, counts, stats };
};

// Aggregate one source's usable evidence text (snippet + fetched page text).
export const sourceEvidenceText = (source) =>
  [String(source?.snippet || '').trim(), String(source?.pageText || '').trim()].filter(Boolean).join('\n');
