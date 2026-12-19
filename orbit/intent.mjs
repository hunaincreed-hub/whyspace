// Orbit Agents — intent assessment (Phase 4).
//
// WHY THIS EXISTS
// Before this module, `validateGoal` only checked LENGTH (10..1000 chars) and
// the router went straight to `proposePlan`. "Hi how are you?" is 15 chars, so
// a greeting became a multi-minute research run: 4 search queries, up to 12
// sources, page downloads, citations and a report. That is the single biggest
// cause of the noise visible in the UI.
//
// HOW IT DECIDES (deliberately NOT a list of example prompts)
// The classifier extracts STRUCTURAL signals from the utterance and scores
// them in a fixed priority order. It never matches whole example sentences
// from a spec; the only closed vocabularies are small linguistic classes
// (greeting/thanks/farewell words, interrogative auxiliaries, recency terms,
// evidence-request terms). Those are word CLASSES, not task phrases.
//
//   1. conversation  — short, social, no world-question, no task signal
//   2. current       — recency is required to answer correctly
//   3. research      — explicit investigation / source / evidence comparison
//   4. conceptual    — explanation requested, answerable from knowledge
//   5. factual       — definitional or short-answer question
//   6. factual(low)  — nothing matched: LEAST intrusive reasonable default
//
// The tie-break rule from the spec is encoded in step 6: when intent is
// ambiguous Orbit must NOT launch extensive research automatically.
//
// IMPLICIT OVERRIDES THAT BEAT EVERYTHING ELSE
//   - "research/investigate … with sources", "cite", "deep research",
//     "latest/current", multi-source comparisons -> research (steps 2-3).
//   - An explicit research request is therefore honoured even when the topic
//     looks trivial, which is the behaviour the spec demands.

export const INTENT = Object.freeze({
  CONVERSATION: 'conversation',
  FACTUAL: 'factual',
  CONCEPTUAL: 'conceptual',
  CURRENT: 'current',
  RESEARCH: 'research'
});

// Which kinds actually need web research. `current` and `research` do;
// conversation/factual/conceptual are answered from the model's own knowledge.
const NEEDS_RESEARCH = new Set([INTENT.CURRENT, INTENT.RESEARCH]);

// --- Signal vocabularies (word classes, not example prompts) ---------------

// Social-function words. Time greetings are matched as PHRASES ("good
// morning") so that a bare "morning" inside "What happened this morning?"
// cannot be mistaken for a greeting.
const SOCIAL_WORDS = new Set([
  'hi', 'hello', 'hey', 'hiya', 'howdy', 'yo', 'greetings', 'salutations',
  'thanks', 'thank', 'thx', 'ty', 'cheers', 'appreciate', 'grateful',
  'bye', 'goodbye', 'farewell', 'welcome', 'cya', 'later'
]);
const SOCIAL_PHRASES = [
  'good morning', 'good afternoon', 'good evening', 'good night',
  'good day', 'have a nice day', 'take care'
];

// Wellbeing-exchange formulas: fixed social conventions that happen to be
// interrogative but ask about the INTERLOCUTOR, not about the world.
const WELLBEING_FORMULAS = [
  /\bhow(?:'|’)?s it going\b/,
  /\bhow(?:'|’)?s it hanging\b/,
  /\bhow are (?:you|things|ya)\b/,
  /\bhow do you do\b/,
  /\bhow have you been\b/,
  /\bhow(?:'|’)?s your (?:day|life)\b/,
  /\bwhat(?:'|’)?s up\b/,
  /\bwhat(?:'|’)?s new\b/,
  /\bwhat(?:'|’)?s happening\b/,
  /\bhow(?:'|’)?s everything\b/,
  /\bhow (?:is|are) everything\b/,
  /\bhow (?:is|are) things\b/
];

// A WORLD question asks about the subject matter. `how` is excluded from the
// bare-wh list because "how are you" is social, then re-added as
// "how + auxiliary" (how does / how do heat pumps work) with a negative
// lookahead so the wellbeing form stays social.
const WORLD_QUESTION = new RegExp(
  '\\b(?:what|who|when|where|which|why)\\b' +
  '|\\bhow\\s+(?:do|does|did|is|are|can|could|will|would|has|have|did)\\s+(?!you\\b|i\\b|things\\b|ya\\b)'
);

// Recency: the answer is only correct with fresh information.
const RECENCY_WORDS = new Set([
  'latest', 'current', 'currently', 'recent', 'recently', 'today', 'now',
  'news', 'update', 'updates', 'updated', 'developments', 'happening',
  'state-of-the-art', 'cutting-edge', 'trending', 'breaking', 'ongoing',
  'this-week', 'this-month', 'this-year', 'newest', 'newest'
]);
const RECENCY_YEARS = /\b20(?:2[4-9]|3\d)\b/;

// Explicit investigation / evidence request. Split into two classes so the
// report can say WHICH signal fired.
const INVESTIGATION_WORDS = new Set([
  'research', 'investigate', 'investigation', 'deep-dive', 'in-depth',
  'survey', 'review', 'literature-review', 'meta-analysis'
]);
const EVIDENCE_WORDS = new Set([
  'sources', 'source', 'citations', 'citation', 'cite', 'cited', 'references',
  'reference', 'bibliography', 'peer-reviewed', 'peerreviewed', 'credible',
  'reputable', 'evidence', 'studies', 'study', 'literature', 'data',
  'independent', 'primary', 'scholarly', 'according'
]);
// Comparison only becomes research when it is paired with an evidence request;
// a bare textbook comparison ("mitosis vs meiosis") stays answerable directly.
const COMPARISON_WORDS = new Set([
  'compare', 'comparison', 'versus', 'contrast', 'difference', 'differences'
]);

// Explanation request -> conceptual (structured answer, no forced research).
const EXPLANATION_WORDS = new Set([
  'explain', 'explanation', 'understand', 'understanding', 'intuitively',
  'intuition', 'grasp', 'clarify', 'clarify', 'breakdown', 'walkthrough',
  'simplify', 'simple', 'eli5'
]);
const EXPLANATION_PATTERNS = [
  /\bwhy (?:do|does|did|is|are|can|would)\b/,
  /\bhow (?:do|does|did) .{0,40} work\b/,
  /\bin (?:plain |simple )?terms\b/,
  /\bhelp me (?:understand|grasp|learn)\b/,
  /\bwalk (?:me )?through\b/,
  /\bstep (?:me )?through\b/,
  /\btake me through\b/
];

// An explicit research REQUEST, as opposed to the word "research" appearing
// in a topic. Covers the imperative ("research this"), the procedural ("do
// some research", "conduct research"), and the compound ("deep research",
// "research report"). Used to decide whether an explanation/definition may
// stay on the direct-answer path.
const RESEARCH_FRAMES = [
  /^(?:please\s+)?(?:do\s+)?research\b/,
  /\b(?:deep|in-depth|further|more|original|full)\s+research\b/,
  /\bresearch\s+(?:this|that|these|those|the\s+topic|into|on|about)\b/,
  /\b(?:do|doing|did|conduct|conducting|carry\s+out|needs?|requires?|wants?|seeking|looking\s+for)\s+(?:some\s+|the\s+|a\s+)?(?:bit\s+of\s+)?research\b/,
  /\bresearch\s+(?:report|project|paper|question|task)\b/
];

// Definitional / short-answer question -> factual.
const DEFINITION_PATTERNS = [
  /\bwhat (?:is|are|was|were)\b/,
  /\bwho (?:is|are|was|were)\b/,
  /\bwhen (?:is|are|was|were|did|do)\b/,
  /\bwhere (?:is|are|was|were)\b/,
  /\bwhich (?:is|are|was|were)\b/,
  /\bhow many\b/, /\bhow much\b/, /\bhow long\b/, /\bhow far\b/,
  /\bdefine\b/, /\bdefinition of\b/, /\bmeaning of\b/, /\bstand for\b/
];

// A DELIVERABLE request: the user wants an ARTEFACT produced — a summary,
// report, outline or brief. Producing an artefact is work to perform (gather
// material, structure it, write it), not a one-line conversational answer, so
// it becomes a task even when no source or citation word appears. Like every
// other signal here this is a word class (output-request verbs and artefact
// nouns), not a list of example prompts.
const DELIVERABLE_PATTERNS = [
  // "Summarise …", "summarize this", "summarised", "a summary of …"
  /\bsummari[sz](?:e|ed|es|ing|ation|ations)\b/,
  /\bsummar(?:y|ies)\b/,
  // "write / draft / compile / produce a report|summary|outline|brief|overview"
  /\b(?:write|draft|compile|produce|prepare|assemble|put\s+together)\s+(?:me\s+)?(?:a|an|the)?\s*(?:short\s+|brief\s+|concise\s+|detailed\s+|full\s+)*(?:report|summary|outline|brief|briefing|overview|synthesis|abstract)\b/,
  // "report on …", "outline of …"
  /\b(?:report|outline|overview|briefing)\s+(?:on|of)\b/,
  // "give / send / provide me a summary|report|overview"
  /\b(?:give|send|provide)\s+(?:me\s+)?(?:a|an|the)?\s*(?:summary|report|overview|outline|briefing|synthesis)\b/
];

// --- Extraction -------------------------------------------------------------

const tokensOf = (text) => String(text || '').toLowerCase().match(/[a-z0-9'-]+/g) || [];

const hasAny = (tokens, vocabulary) => tokens.some((token) => vocabulary.has(token));

const matched = (tokens, vocabulary) => [...new Set(tokens.filter((token) => vocabulary.has(token)))];

const matchedPhrases = (text, phrases) => phrases.filter((phrase) => text.includes(phrase));

const matchedPatterns = (text, patterns) => patterns.filter((pattern) => pattern.test(text)).map((pattern) => String(pattern));

// --- Assessment -------------------------------------------------------------

export const assessIntent = (goal) => {
  const text = String(goal || '').trim().toLowerCase();
  const tokens = tokensOf(text);
  const wordCount = tokens.length;

  const evidence = matched(tokens, EVIDENCE_WORDS);
  const investigation = matched(tokens, INVESTIGATION_WORDS);
  const comparison = matched(tokens, COMPARISON_WORDS);
  const recencyWords = matched(tokens, RECENCY_WORDS);
  const years = text.match(RECENCY_YEARS) || [];
  const explanationWords = matched(tokens, EXPLANATION_WORDS);
  const explanationPhrases = matchedPatterns(text, EXPLANATION_PATTERNS);
  const definitionHits = DEFINITION_PATTERNS.filter((pattern) => pattern.test(text)).map(String);
  const deliverable = DELIVERABLE_PATTERNS.filter((pattern) => pattern.test(text)).map(String);
  const wellbeing = WELLBEING_FORMULAS.find((pattern) => pattern.test(text)) || null;
  const socialWords = matched(tokens, SOCIAL_WORDS);
  const socialPhrases = matchedPhrases(text, SOCIAL_PHRASES);
  // A wellbeing formula ("What's up?", "How's everything?") is interrogative
  // but asks about the interlocutor, so it must not count as a world question.
  const worldQuestion = !wellbeing && WORLD_QUESTION.test(text);

  // A "task signal" is anything that says the user wants work done. Its
  // presence disqualifies an utterance from being mere conversation.
  const taskSignals = [
    ...evidence, ...investigation, ...comparison,
    ...recencyWords, ...years.map(String),
    ...explanationWords, ...explanationPhrases,
    ...definitionHits, ...deliverable
  ];

  // An explicit "do some research / research this / deep research" frame is
  // a request in its own right; a bare mention of the WORD "research" inside
  // an explanation ("Explain the research methodology") is not.
  const researchFrame = RESEARCH_FRAMES.some((pattern) => pattern.test(text));

  const signals = [];
  const push = (label, values) => { if (values.length) signals.push({ label, values: values.slice(0, 6) }); };
  push('social', [...socialWords, ...socialPhrases]);
  if (wellbeing) push('wellbeing', [String(wellbeing)]);
  push('recency', [...recencyWords, ...years.map(String)]);
  push('investigation', investigation);
  push('evidence', evidence);
  push('comparison', comparison);
  push('explanation', [...explanationWords, ...explanationPhrases]);
  push('definition', definitionHits);
  push('deliverable', deliverable);
  if (researchFrame) push('research-request', ['yes']);
  if (worldQuestion) push('world-question', ['yes']);

  const build = (kind, confidence, reason) => ({
    kind,
    needsResearch: NEEDS_RESEARCH.has(kind),
    confidence,
    reason,
    signals,
    wordCount
  });

  const wantsExplanation = explanationWords.length > 0 || explanationPhrases.length > 0;

  // 1) Conversation: short + social + no world question + no task signal.
  //    "Thank you for the detailed report." is still conversation (thanks,
  //    no task signal), while "Thanks, compare these with sources" is not
  //    (the evidence signal disqualifies it).
  const isSocial = Boolean(wellbeing) || socialWords.length > 0 || socialPhrases.length > 0;
  if (isSocial && !worldQuestion && !taskSignals.length && wordCount <= 12) {
    return build(
      INTENT.CONVERSATION,
      'high',
      wellbeing ? 'a wellbeing exchange, not a request for information' : 'a short social message with no task to perform'
    );
  }

  // 2) Recency: the answer is only correct with fresh information. This beats
  //    every framing below, because "Explain the latest developments" still
  //    needs current facts.
  if (recencyWords.length || years.length) {
    return build(
      INTENT.CURRENT,
      'high',
      'the question depends on information that changes over time'
    );
  }

  // 3) An evidence/source request is always research.
  if (evidence.length) {
    return build(INTENT.RESEARCH, 'high', 'the answer is asked for with sources or citations');
  }

  // 4) Knowledge-answer override: an explanation or definition that merely
  //    CONTAINS research vocabulary stays on the direct path. Only an
  //    explicit "do research" frame can pull it back to research.
  if ((wantsExplanation || definitionHits.length) && !researchFrame) {
    return wantsExplanation
      ? build(INTENT.CONCEPTUAL, 'high', 'a structured explanation, not a search task')
      : build(INTENT.FACTUAL, 'high', 'a direct question with a knowable answer');
  }

  // 5) Explicit research/investigation request.
  if (investigation.length || researchFrame) {
    return build(INTENT.RESEARCH, 'high', 'an explicit research or investigation request');
  }

  // 5b) A produced deliverable ("Summarise …", "write a report on …") is work
  //     rather than a quick answer, so it becomes a task. It sits AFTER the
  //     knowledge-answer override on purpose: "explain/define … and summarise
  //     …" is still primarily a question, and questions stay direct.
  if (deliverable.length) {
    return build(INTENT.RESEARCH, 'medium', 'the user asked for a produced deliverable (a summary, report or outline)');
  }

  // 6) Conceptual / factual fallthrough for anything still unclassified.
  if (wantsExplanation) {
    return build(INTENT.CONCEPTUAL, 'high', 'a structured explanation, not a search task');
  }
  if (definitionHits.length || worldQuestion) {
    return build(INTENT.FACTUAL, 'high', 'a direct question with a knowable answer');
  }

  // 7) A genuine multi-part comparison deserves real sources even without an
  //    explicit citation request.
  if (comparison.length && wordCount >= 8) {
    return build(INTENT.RESEARCH, 'medium', 'a multi-part comparison across sources');
  }

  // 8) Ambiguous: least intrusive reasonable approach. Never launch research
  //    just because we could not tell what was meant.
  if (wordCount <= 12) {
    return build(INTENT.FACTUAL, 'low', 'a short message with no research signal; answered directly');
  }
  return build(INTENT.CONCEPTUAL, 'low', 'no research signal detected; explained directly');
};

// System prompt for the DIRECT (non-research) answer path. It must never
// invent research: no citations, no source claims, no pretending to have
// searched the web.
export const DIRECT_ANSWER_SYSTEM_PROMPT = `You are Orbit, a helpful assistant answering directly from your own knowledge.

The user's message was assessed as NOT needing web research. Answer it now.

Rules:
- Answer naturally and briefly: one short paragraph, or a few sentences when the question genuinely needs structure.
- Do NOT mention research, searching, sources, citations, or the web.
- Do NOT append a source list, a references section, or citation markers like [1].
- Do NOT invent studies, statistics, dates, or quotes. If something is genuinely uncertain or time-sensitive, say so plainly in one clause.
- Never claim you looked something up. You did not.
- Match the tone of the message: a greeting gets a warm sentence, a definition gets a clear definition.`;

export const isResearchIntent = (intent) => Boolean(intent && NEEDS_RESEARCH.has(intent.kind));
