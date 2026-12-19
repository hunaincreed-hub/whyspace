// Orbit Agents — view layer for the Orbit workspace.
// Talks only to the /api/orbit REST endpoints. Task execution happens in the
// separate local worker process, so this view just polls for progress and
// renders results. No storage of its own; the server is the source of truth.
//
// Correctness invariants (regression-tested in orbitView.test.mjs):
//   - the event timeline of an open task ACCUMULATES across polls (events are
//     merged by id, never replaced by the newest batch);
//   - details can be opened for every status, including failed and cancelled;
//   - per-task action errors appear on the task card, not in the compose form;
//   - the task list is only re-rendered when something visible changed, so an
//     open report does not flicker or lose scroll position every poll.
//
// Pure helpers are exported (and touch no DOM at module scope) so the report
// renderer and the merge logic are unit-testable under plain node --test.

import { icon } from '../ui/icons.js';
import { categorize, notifyError, notifySuccess, openErrorDialog, planNotification } from '../ui/notifications.js';
import { escapeHtml } from '../ui/escapeHtml.js';

const API_BASE = '/api/orbit';
const POLL_MS = 2500;
const MAX_TIMELINE_EVENTS = 200;
const ACTIVE_STATUSES = new Set(['queued', 'running']);
const OPENABLE_STATUSES = new Set(['planned', 'queued', 'running', 'completed', 'failed', 'cancelled']);

export { escapeHtml };

export const formatTs = (ts) => (ts ? new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

// The API returns timestamps as epoch milliseconds (numbers); older records
// and hand-written fixtures may be ISO strings. Everything that MEASURES time
// goes through this, so a numeric timestamp is never fed to Date.parse (which
// would return NaN and silently blank every duration).
export const toMs = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : NaN;
};

// Compact elapsed time for the card meta line ("3m 4s"). Returns '' for a
// missing or impossible interval so no duration is ever invented.
export const formatDuration = (from, to) => {
  const start = toMs(from);
  const end = toMs(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return '';
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

// DISPLAY title for a task card. The stored goal is never touched — this is
// presentation only, so the history reads like a list of projects instead of
// a wall of raw prompts, while the exact input stays visible in the detail
// panel. Structural, not a lookup: whitespace is folded, conversational
// filler the user typed out of habit is dropped from the FRONT only, and the
// first sentence is clamped.
export const taskTitle = (goal, max = 84) => {
  const raw = String(goal ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Untitled task';
  const withoutFiller = raw
    .replace(/^(?:please|hi|hello|hey|ok|okay|so|can you|could you|would you)[,!\s]+/i, '')
    .trim() || raw;
  const sentence = (withoutFiller.match(/^[^.!?]{1,200}[.!?]?/) || [withoutFiller])[0].trim();
  const clamp = sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
  const title = clamp.replace(/[.!?]+$/, '');
  return title.charAt(0).toUpperCase() + title.slice(1);
};

// --- Progress stages (Phase 5) ----------------------------------------------
// The backend's event types (PLANNING, FETCHING, VALIDATING …) are
// implementation detail. The user sees six plain-language stages instead.
// This is the ONLY place progress is decided: every state below comes from
// events the server really emitted, in the order it emitted them. Nothing
// advances on a timer, no percentage is ever invented, and a re-delivered
// event cannot move a run backwards (mergeEvents() has already deduplicated
// them, and the stage index only ever increases).
export const STAGES = Object.freeze([
  { id: 'understand', label: 'Understanding your request', icon: 'info', events: ['created'] },
  { id: 'approach', label: 'Creating a research approach', icon: 'sliders-horizontal', events: ['planned', 'planning', 'queued', 'started'] },
  { id: 'gather', label: 'Gathering information', icon: 'search', events: ['searching', 'searched', 'fetching', 'fetched'] },
  { id: 'review', label: 'Reviewing evidence', icon: 'file', events: ['reviewing'] },
  { id: 'prepare', label: 'Preparing your answer', icon: 'sparkles', events: ['writing'] },
  { id: 'verify', label: 'Verifying the final report', icon: 'check', events: ['validating'] }
]);

const STAGE_BY_EVENT = new Map();
for (const [index, stage] of STAGES.entries()) {
  for (const type of stage.events) STAGE_BY_EVENT.set(type, index);
}

// -1 means "this event does not place the run in a stage" (completed, failed,
// cancelled, recovered). Those change the task's STATE, not its position.
export const stageIndexFor = (type) => (STAGE_BY_EVENT.has(type) ? STAGE_BY_EVENT.get(type) : -1);

// Build the stage timeline for one task from its own events.
//   current  — index of the stage the run is in (-1 when nothing has started)
//   states   — per stage: 'done' | 'active' | 'failed' | 'stopped' | 'pending'
//   firstAt  — stage index -> timestamp of that stage's first real event
export const stageProgress = (events = [], status = '', finishedAt = null) => {
  const list = (Array.isArray(events) ? events : []).filter(Boolean);
  const firstAt = new Map();
  let current = -1;
  for (const event of [...list].sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0))) {
    const index = stageIndexFor(event.type);
    if (index < 0) continue;
    if (!firstAt.has(index)) {
      const ts = toMs(event.ts);
      firstAt.set(index, Number.isFinite(ts) ? ts : null);
    }
    if (index > current) current = index;
  }

  const states = STAGES.map((_, index) => {
    if (status === 'completed') {
      // A finished run that recorded no stage events still finished: report
      // the timeline as complete rather than leaving every step pending.
      if (current < 0) return 'done';
      return index <= current ? 'done' : 'pending';
    }
    if (index < current) return 'done';
    if (index > current) return 'pending';
    if (status === 'failed') return 'failed';
    if (status === 'cancelled') return 'stopped';
    return status === 'planned' || status === 'queued' ? (index === 0 ? 'done' : 'pending') : 'active';
  });

  return { current, states, firstAt, finishedAt: toMs(finishedAt) };
};

// Elapsed milliseconds for one stage, from real event timestamps only.
// Returns null when there is nothing to measure (a stage that has not
// started, or a task with no timestamps) — never a fabricated duration.
export const stageElapsedMs = (progress, index, now = Date.now()) => {
  const start = progress?.firstAt?.get(index);
  if (!Number.isFinite(start)) return null;
  let end = null;
  if (progress.current === index && progress.states[index] === 'active' && Number.isFinite(now)) end = now;
  for (const [key, value] of progress.firstAt) {
    if (key > index && Number.isFinite(value) && (end === null || value < end)) end = value;
  }
  if (end === null && progress.current === index && Number.isFinite(progress.finishedAt)) end = progress.finishedAt;
  if (end === null || end <= start) return progress.current === index && progress.states[index] === 'active' ? 0 : null;
  return end - start;
};

export const formatElapsed = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

// One concise line under the title: what the plan will do (its first step),
// plus the outcome counts that actually exist on the record. Nothing here is
// computed progress — a source count appears only when sources exist.
export const taskSummary = (task) => {
  if (!task) return '';
  const parts = [];
  if (task.status === 'failed') parts.push('Stopped before a report was produced');
  else if (task.status === 'cancelled') parts.push('Cancelled before completion');
  else {
    const firstStep = task.plan?.steps?.[0];
    if (firstStep) parts.push(String(firstStep).trim());
  }
  const sources = Array.isArray(task.sources) ? task.sources.length : 0;
  if (sources) parts.push(`${sources} source${sources === 1 ? '' : 's'}`);
  return parts.filter(Boolean).join(' · ');
};

// Was the first draft rejected by validation and sent back for a rewrite?
// Used to say so plainly instead of letting "Preparing your answer" quietly
// reappear after "Verifying the final report".
export const isRevising = (events = []) => {
  let firstValidation = null;
  for (const event of (Array.isArray(events) ? events : []).filter(Boolean)) {
    if (event.type === 'validating' && firstValidation === null) firstValidation = event.id ?? 0;
    if (event.type === 'writing' && firstValidation !== null && (event.id ?? 0) > firstValidation) return true;
  }
  return false;
};

// --- Live draft streaming (Phase 10) ----------------------------------------
// The streamed draft travels through the SAME event store as the timeline, as
// bounded `report_chunk` rows — no second transport. These pure helpers
// rebuild it so a refresh, a re-delivered batch, or an ?after=0 reload always
// yields exactly the same text:
//   - chunks are keyed by seq: duplicates are dropped, order is restored
//     numerically (never by arrival accidents);
//   - a newer attempt (worker crash re-run) or draft version (validation
//     rejected the draft) RESETS the buffer cleanly — replacement text is
//     never appended to a rejected draft;
//   - stale chunks from an older draft are ignored.
export const CHUNK_EVENT_TYPE = 'report_chunk';

export const reduceDraft = (previous, events) => {
  let next = previous
    ? {
        attempt: previous.attempt || 0,
        version: previous.version || 0,
        bySeq: new Map(previous.bySeq || []),
        lastChunkId: Number(previous.lastChunkId) || -1
      }
    : { attempt: 0, version: 0, bySeq: new Map(), lastChunkId: -1 };
  const isNewer = (attempt, version) => attempt > next.attempt || (attempt === next.attempt && version > next.version);

  for (const event of (Array.isArray(events) ? events : [])) {
    if (!event) continue;
    if (event.type === 'writing') {
      const attempt = Number(event.data?.attempt) || next.attempt || 1;
      const version = Number(event.data?.draft) || next.version || 1;
      if (isNewer(attempt, version)) next = { attempt, version, bySeq: new Map(), lastChunkId: -1 };
      continue;
    }
    if (event.type !== CHUNK_EVENT_TYPE) continue;
    const data = event.data || {};
    const attempt = Number(data.attempt) || next.attempt || 1;
    const version = Number(data.draft) || next.version || 1;
    const seq = Number(data.seq);
    if (!Number.isFinite(seq)) continue;
    if (attempt < next.attempt || (attempt === next.attempt && version < next.version)) continue;
    if (isNewer(attempt, version)) next = { attempt, version, bySeq: new Map(), lastChunkId: -1 };
    if (next.bySeq.has(seq)) continue; // duplicate delivery can never double text
    next.bySeq.set(seq, String(data.text ?? ''));
    const id = Number(event.id);
    if (Number.isFinite(id) && id > next.lastChunkId) next.lastChunkId = id;
  }

  next.text = [...next.bySeq.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1])
    .join('');
  return next;
};

// Identity of one assembled draft — changes ONLY when the visible text does,
// so the render key never forces a full re-render per flush.
export const draftKey = (draft) =>
  draft ? `${draft.attempt}:${draft.version}:${(draft.text || '').length}` : '';

// Provisional report states. The user must never take unverified text for a
// final answer, and NOTHING here can invent "completed": only the task status
// (set by the server after validation succeeds) produces it.
//   drafting   — text is streaming (labelled a draft);
//   verifying  — generation finished, validation is running;
//   revising   — validation rejected the draft and the replacement has not
//                arrived yet (once its text streams, back to `drafting`);
//   unverified — the run stopped (failed / cancelled / requeued) mid-draft;
//   completed  — validation passed; the saved report replaces the draft.
export const draftPhase = ({ status, events = [], draft = null } = {}) => {
  if (status === 'completed') return 'completed';
  let firstValidating = -1;
  let lastValidating = -1;
  let lastWriting = -1;
  let revisionRequested = false;
  for (const event of (Array.isArray(events) ? events : [])) {
    if (!event) continue;
    const id = Number(event.id) || 0;
    if (event.type === 'writing') {
      if (id > lastWriting) lastWriting = id;
      if (firstValidating >= 0 && id > firstValidating) revisionRequested = true;
    } else if (event.type === 'validating') {
      if (firstValidating < 0 || id < firstValidating) firstValidating = id;
      if (id > lastValidating) lastValidating = id;
    }
  }
  if (lastWriting < 0) return null; // generation has not started
  if (status !== 'running') return draft?.text ? 'unverified' : null;
  const lastChunkId = Number(draft?.lastChunkId) || -1;
  if (revisionRequested && !draft?.text) return 'revising';
  if (lastValidating > lastChunkId) return 'verifying';
  return 'drafting';
};

export const DRAFT_LABELS = Object.freeze({
  drafting: 'Drafting',
  verifying: 'Verifying',
  revising: 'Revising',
  unverified: 'Unverified draft'
});

export const DRAFT_NOTES = Object.freeze({
  drafting: 'Being written now from the retrieved evidence — not yet verified.',
  verifying: 'Generation finished. Orbit is checking the claims, citations and evidence.',
  revising: 'The previous draft did not pass verification, so Orbit is rewriting it.',
  unverified: 'This run stopped before verification finished — treat this text as unverified.'
});

// The six-stage timeline. Pure DOM builder (no module-scope side effects) so
// the detail panel can rebuild it from whatever events have arrived.
export const stageTimeline = (events = [], status = '', now = Date.now(), finishedAt = null) => {
  const progress = stageProgress(events, status, finishedAt);
  const list = document.createElement('ol');
  list.className = 'orbit-stages';
  STAGES.forEach((stage, index) => {
    const state = progress.states[index];
    const item = document.createElement('li');
    item.className = `orbit-stage orbit-stage-${state}`;
    const iconName = state === 'done' ? 'check'
      : state === 'failed' ? 'triangle-alert'
        : state === 'stopped' ? 'ban'
          : stage.icon;
    const marker = document.createElement('span');
    marker.className = 'orbit-stage-marker';
    marker.innerHTML = icon(iconName);
    item.append(marker);
    item.append(Object.assign(document.createElement('span'), { className: 'orbit-stage-label', textContent: stage.label }));

    // The active stage carries its start timestamp so the clock can tick in
    // place (updateLiveClocks) instead of forcing a full re-render each poll.
    const time = document.createElement('span');
    time.className = 'orbit-stage-time';
    const startMs = progress.firstAt.get(index);
    if (state === 'active' && Number.isFinite(startMs)) {
      time.dataset.clockStart = String(startMs);
      time.textContent = formatElapsed(Math.max(0, now - startMs));
    } else {
      time.textContent = formatElapsed(stageElapsedMs(progress, index, now));
    }
    item.append(time);
    list.append(item);
  });
  return list;
};

// Layout placeholder shown while a run has no report yet, so the report
// appearing does not shove the page around. Static bars — it is a
// placeholder, never a claim about how far the model has written.
export const reportSkeleton = () => {
  const box = document.createElement('div');
  box.className = 'orbit-report-skeleton';
  box.setAttribute('aria-hidden', 'true');
  for (const width of ['92%', '78%', '86%', '64%']) {
    const bar = document.createElement('span');
    bar.className = 'orbit-skeleton-bar';
    bar.style.width = width;
    box.append(bar);
  }
  return box;
};

export const STATUS_LABELS = {
  planned: 'Planning',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled'
};

export const statusChipClass = (status) => `orbit-chip orbit-chip-${String(status || 'unknown').replace(/[^a-z0-9_-]/gi, '')}`;

export const CLAIM_META = {
  supported: { label: 'Supported', title: 'Supported by retrieved evidence' },
  partial: { label: 'Partially supported', title: 'Partially supported by retrieved evidence' },
  not_verified: { label: 'Not verified', title: 'Not verified from available evidence' },
  gap: { label: 'Evidence gap', title: 'Stated as missing information in the report' }
};

export const claimMeta = (status) => CLAIM_META[status] || { label: String(status), title: String(status) };

// Merge two event batches by id: deduplicated, id-ordered, capped so a long
// run cannot grow the DOM without bound. History is never dropped when a poll
// returns only the newest events (`?after=` pagination from the server).
export const mergeEvents = (previous, incoming) => {
  const byId = new Map();
  for (const event of [...(previous || []), ...(incoming || [])]) {
    if (event && event.id !== undefined && !byId.has(event.id)) byId.set(event.id, event);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-MAX_TIMELINE_EVENTS);
};

// Tasks that flipped to `failed` and have not been announced yet. The caller
// seeds `announced` on first load (historical failures are card state only)
// and announces each id exactly once, so a poll loop can never re-open the
// same failure dialog. Pure: exported for orbitView.test.mjs.
export const newlyFailedTasks = (tasks = [], announced) =>
  (tasks || [])
    .filter((task) => task && task.status === 'failed' && !announced.has(task.id))
    .map((task) => task.id);

// Minimal, safe Markdown renderer for saved reports (headings, lists, tables,
// bold, italics, inline code, links, rules). HTML is escaped first, so no
// markup the model produced can execute. Beyond plain Markdown it renders the
// report's own conventions:
//   - [n] citation markers become superscript badges;
//   - *(Partially supported)* / *(Not verified from available evidence)*
//     verification notes become coloured badges;
//   - the *PARTIAL REPORT …* banner becomes a callout;
//   - the trailing _Editor note_ becomes a subdued footnote.
export const renderReportMarkdown = (markdown) => {
  const inline = (text) => escapeHtml(text)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>')
    .replace(/\[(\d[\d,\s]*)\]/g, '<sup class="orbit-cite">[$1]</sup>')
    .replace(/<em>\(Partially supported\)<\/em>/g, '<span class="orbit-marker orbit-marker-partial">(Partially supported)</span>')
    .replace(/<em>\(Not verified from available evidence\)<\/em>/g, '<span class="orbit-marker orbit-marker-not-verified">(Not verified from available evidence)</span>');

  const lines = String(markdown || '').split('\n');
  const out = [];
  let listType = null;
  let tableOpen = false;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  const closeTable = () => { if (tableOpen) { out.push('</tbody></table></div>'); tableOpen = false; } };
  const closeBlocks = () => { closeList(); closeTable(); };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) { closeBlocks(); continue; }
    if (/^#{1,4}\s/.test(trimmed)) {
      closeBlocks();
      const level = Math.min(4, trimmed.match(/^#+/)[0].length + 1);
      out.push(`<h${level}>${inline(trimmed.replace(/^#+\s/, ''))}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) { closeBlocks(); out.push('<hr />'); continue; }
    if (/^\*PARTIAL REPORT/.test(trimmed)) {
      closeBlocks();
      out.push(`<p class="orbit-partial-banner">${inline(trimmed)}</p>`);
      continue;
    }
    if (/^_Editor note/.test(trimmed)) {
      closeBlocks();
      out.push(`<p class="orbit-editor-note">${inline(trimmed)}</p>`);
      continue;
    }
    if (/^\|.*\|\s*$/.test(trimmed)) {
      closeList();
      if (/^\|[\s:|-]+\|\s*$/.test(trimmed)) continue; // separator row
      const cells = trimmed.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => inline(cell.trim()));
      if (!tableOpen) {
        out.push(`<div class="orbit-table-wrap"><table class="orbit-table"><thead><tr>${cells.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead><tbody>`);
        tableOpen = true;
      } else {
        out.push(`<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`);
      }
      continue;
    }
    const bullet = trimmed.match(/^[-*]\s+(.*)$/);
    const numbered = trimmed.match(/^\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      closeTable();
      const wanted = bullet ? 'ul' : 'ol';
      if (listType !== wanted) { closeList(); out.push(`<${wanted}>`); listType = wanted; }
      out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
      continue;
    }
    closeBlocks();
    out.push(`<p>${inline(trimmed)}</p>`);
  }
  closeBlocks();
  return out.join('\n');
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// Phase 8 — the open task survives a refresh. sessionStorage is per-tab, so
// reloading the page restores the same expanded detail (and its overview rail)
// while a brand-new tab starts clean. Guarded because the module also loads
// under node --test, and some privacy modes make storage throw.
const OPEN_TASK_KEY = 'orbit.openTaskId';
const readOpenTaskId = () => {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(OPEN_TASK_KEY) || null : null;
  } catch { return null; }
};
const writeOpenTaskId = (id) => {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (id) sessionStorage.setItem(OPEN_TASK_KEY, id);
    else sessionStorage.removeItem(OPEN_TASK_KEY);
  } catch { /* storage unavailable: the panel simply does not survive a refresh */ }
};

// Subtle blinking caret at the end of the live draft while text is actively
// arriving — a typing indicator, not decoration. It is re-placed after every
// batch (innerHTML is rebuilt from the assembled text), so it can never
// accumulate, and CSS disables the blink under prefers-reduced-motion.
const placeDraftCaret = (body) => {
  const caret = document.createElement('span');
  caret.className = 'orbit-draft-caret';
  caret.setAttribute('aria-hidden', 'true');
  let target = body.lastElementChild;
  if (!target) { body.append(caret); return; }
  if (target.tagName === 'UL' || target.tagName === 'OL') target = target.lastElementChild || target;
  if (target && /^(P|LI|H[2-5]|BLOCKQUOTE|TD|TH)$/.test(target.tagName)) target.append(caret);
  else target.after(caret);
};

// The provisional report panel: an honest state chip + note over the streamed
// text (or the skeleton until the first chunk arrives). The body element
// carries data-draft-key so updateLiveDraft() can grow it in place without
// re-rendering the surrounding detail panel.
const buildDraftPanel = (phase, draft) => {
  const panel = el('div', `orbit-draft orbit-draft-${phase}`);
  panel.dataset.phase = phase;
  const head = el('div', 'orbit-draft-head');
  head.append(el('span', 'orbit-draft-state', DRAFT_LABELS[phase] || 'Draft'));
  head.append(el('span', 'orbit-subtle orbit-draft-note', DRAFT_NOTES[phase] || ''));
  panel.append(head);
  const text = draft?.text || '';
  if (text) {
    const body = el('div', 'orbit-report orbit-draft-body');
    body.innerHTML = renderReportMarkdown(text); // escaped: model text can never execute
    panel.dataset.draftKey = draftKey(draft);
    if (phase === 'drafting') placeDraftCaret(body);
    panel.append(body);
  } else {
    panel.append(reportSkeleton());
  }
  return panel;
};

export const initOrbitView = () => {
  const section = document.querySelector('[data-view-panel="orbit"]');
  if (!section) return;

  const form = section.querySelector('#orbit-form');
  const goalEl = section.querySelector('#orbit-goal');
  const formErrorEl = section.querySelector('#orbit-form-error');
  const proposeBtn = section.querySelector('#orbit-propose');
  const planCard = section.querySelector('#orbit-plan-card');
  const planNoteEl = section.querySelector('#orbit-plan-note');
  const planStepsEl = section.querySelector('#orbit-plan-steps');
  const startBtn = section.querySelector('#orbit-start');
  const discardBtn = section.querySelector('#orbit-discard');
  const answerCard = section.querySelector('#orbit-answer-card');
  const answerReasonEl = section.querySelector('#orbit-answer-reason');
  const answerBodyEl = section.querySelector('#orbit-answer-body');
  const orbitPage = section.querySelector('.orbit-page');
  const railEl = section.querySelector('#orbit-rail');
  const overviewEl = section.querySelector('#orbit-overview');
  const tasksEl = section.querySelector('#orbit-tasks');
  const researchingEl = section.querySelector('#orbit-researching');
  const researchStepsEl = section.querySelector('#orbit-research-steps');

  const state = {
    tasks: [],
    draftTask: null,      // planned task waiting for Start
    draftPlan: null,
    directAnswer: null,   // { text, intent, model } for a non-research message
    openTaskId: readOpenTaskId(), // task with expanded detail (restored after a refresh)
    lastEventId: 0,
    eventsByTask: new Map(), // taskId -> accumulated timeline (merge by id)
    draftByTask: new Map(),  // taskId -> assembled streamed draft (reduceDraft)
    domEventCount: 0,        // event lines currently rendered for the open task
    renderKey: null,         // what the last render reflected (null = never
                             // rendered: an EMPTY first load computes to ''
                             // and must still render the empty state)
    busy: false,
    loadedOnce: false,
    listError: null,         // { message, retryable, subtle } when loading failed
    listNotifiedKey: null,   // dialog already shown for this load failure
    failedAnnounced: new Set() // failed tasks already announced via dialog
  };

  const request = async (path, options = {}) => {
    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, {
        headers: { 'Content-Type': 'application/json' },
        ...options
      });
    } catch (networkError) {
      // Network failure: explicit provenance so the shared notification
      // system classifies it as a connection problem, not an unknown error.
      const error = new Error(networkError?.message || 'The request could not reach the server.');
      error.kind = 'network';
      throw error;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || `Request failed (${response.status}).`);
      error.status = response.status;
      if (payload.code) error.code = payload.code;
      if (Array.isArray(payload.details) && payload.details.length) {
        error.details = payload.details.map((entry) => `${entry.path} — ${entry.error}`).join('; ');
      }
      throw error;
    }
    return payload;
  };

  const showFormError = (message) => {
    formErrorEl.textContent = message || '';
    formErrorEl.classList.remove('is-warning');
    formErrorEl.hidden = !message;
  };

  // One classification point for every Orbit request failure. Recoverable
  // problems (validation, task state) stay inline in the control that hit
  // them; blocking problems open the shared dialog. Server wording is only
  // echoed for statuses whose messages are written for users (400/409).
  const orbitProvenance = (error) => ({
    category: categorize({ status: error.status, code: error.code, kind: error.kind }),
    context: 'orbit',
    serverMessage: error.message,
    serverMessageUsable: error.status === 400 || error.status === 409
  });

  const planOrbitError = (error) => planNotification(orbitProvenance(error));

  // Route one Orbit failure through the shared notification system:
  // blocking categories (permission, connection, server, …) open the dialog,
  // recoverable ones are drawn by the caller's own component — the form line
  // or the task card — so the message stays in context.
  const notifyOrbitError = (error, { inline, retry } = {}) =>
    notifyError(
      { status: error.status, code: error.code, kind: error.kind, message: error.message },
      { ...orbitProvenance(error), inline, retry }
    );

  // Research goal: grows with the content up to a cap, so 3–5 lines are
  // visible without an inner scrollbar for normal goals.
  const GOAL_MAX_HEIGHT = 240;
  const autosizeGoal = () => {
    goalEl.style.height = 'auto';
    goalEl.style.height = `${Math.min(goalEl.scrollHeight, GOAL_MAX_HEIGHT)}px`;
    goalEl.style.overflowY = goalEl.scrollHeight > GOAL_MAX_HEIGHT ? 'auto' : 'hidden';
  };
  goalEl.addEventListener('input', autosizeGoal);

  // --- Draft area: exactly one of a proposed plan or a direct answer --------
  // One input box, two honest outcomes. A research intent produces a plan the
  // user approves; anything else is answered inline with no task, no plan and
  // no sources. The two are mutually exclusive so the screen can never show a
  // "Proposed plan" next to an answer that required no research.
  const INTENT_LABELS = {
    conversation: 'Conversation',
    factual: 'Quick answer',
    conceptual: 'Explanation',
    current: 'Current information',
    research: 'Research'
  };

  const renderDraftArea = () => {
    const hasPlan = Boolean(state.draftTask && state.draftPlan);
    planCard.hidden = !hasPlan;
    if (hasPlan) {
      planNoteEl.textContent = state.draftPlan.source === 'model'
        ? 'Drafted by your local model. Adjust the goal and propose again if this plan misses the point.'
        : (state.draftPlan.notes || 'Standard plan (model unavailable).');
      planStepsEl.replaceChildren(...state.draftPlan.steps.map((step) => el('li', null, step)));
    }

    const answer = state.directAnswer;
    answerCard.hidden = !answer;
    if (answer) {
      const kind = answer.intent?.kind;
      answerReasonEl.textContent = kind
        ? `Assessed as ${INTENT_LABELS[kind] || kind} — ${answer.intent.reason}`
        : '';
      // Escaped by the renderer, so nothing the model wrote can execute.
      answerBodyEl.innerHTML = renderReportMarkdown(answer.text);
    }
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (state.busy) return;
    showFormError('');
    state.busy = true;
    proposeBtn.disabled = true;
    proposeBtn.querySelector('span:last-child').textContent = 'Thinking…';
    try {
      const payload = await request('/tasks', {
        method: 'POST',
        body: JSON.stringify({ goal: goalEl.value })
      });
      if (payload.mode === 'direct') {
        // No task row exists for this input: it was answered from the model's
        // own knowledge, with no searches, no sources and no citations.
        state.draftTask = null;
        state.draftPlan = null;
        state.directAnswer = {
          text: String(payload.answer || ''),
          intent: payload.intent || null,
          model: payload.model || null
        };
        renderDraftArea();
        return;
      }
      state.directAnswer = null;
      state.draftTask = payload.task;
      state.draftPlan = payload.plan;
      renderDraftArea();
      await refreshTasks();
    } catch (error) {
      notifyOrbitError(error, {
        inline: (model) => showFormError(error.details ? `${model.message} ${error.details}` : model.message)
      });
    } finally {
      state.busy = false;
      proposeBtn.disabled = false;
      proposeBtn.querySelector('span:last-child').textContent = 'Propose plan';
    }
  });

  startBtn.addEventListener('click', async () => {
    if (!state.draftTask || state.busy) return;
    state.busy = true;
    try {
      await request(`/tasks/${state.draftTask.id}/start`, { method: 'POST' });
      state.draftTask = null;
      state.draftPlan = null;
      renderDraftArea();
      notifySuccess('Research task started.');
      await refreshTasks();
    } catch (error) {
      notifyOrbitError(error, { inline: (model) => showFormError(model.message) });
    } finally {
      state.busy = false;
    }
  });

  discardBtn.addEventListener('click', async () => {
    if (!state.draftTask || state.busy) return;
    state.busy = true;
    try {
      await request(`/tasks/${state.draftTask.id}/cancel`, { method: 'POST' });
    } catch { /* already terminal is fine */ }
    state.draftTask = null;
    state.draftPlan = null;
    renderDraftArea();
    await refreshTasks();
    state.busy = false;
  });

  // --- Task list -------------------------------------------------------------
  const eventLine = (event) => {
    const line = el('li', 'orbit-event');
    line.append(el('span', 'orbit-event-time', formatTs(event.ts)));
    line.append(el('span', 'orbit-event-type', event.type));
    line.append(el('span', 'orbit-event-message', event.message));
    return line;
  };

  const renderTaskDetail = (card, task) => {
    const detail = card.querySelector('.orbit-task-detail');
    detail.replaceChildren();
    if (state.openTaskId !== task.id) {
      detail.hidden = true;
      return;
    }
    detail.hidden = false;

    // The exact input, verbatim. The card title is only a display summary,
    // so the user's real goal must stay readable here — never rewritten.
    const goalBlock = el('div', 'orbit-detail-goal');
    goalBlock.append(el('span', 'orbit-detail-label', 'Goal'));
    goalBlock.append(el('p', 'orbit-detail-goal-text', task.goal));
    detail.append(goalBlock);

    const events = state.eventsByTask.get(task.id) || [];

    // Phase 5: six plain-language stages, derived ONLY from this task's own
    // events. This is the primary progress display; the raw backend event log
    // stays underneath, collapsed by default (Phase 7).
    const progress = stageProgress(events, task.status);
    detail.append(stageTimeline(events, task.status, Date.now(), task.finishedAt));

    // Honest validation-revision messaging: when a draft was rejected and
    // rewritten, say so instead of letting the stage quietly move backwards.
    if (progress.current >= 0 && isRevising(events)) {
      detail.append(el('p', 'orbit-revising',
        'The first draft did not pass verification, so Orbit is rewriting it with the issues listed below.'));
    }

    if (!events.length) {
      detail.append(el('p', 'orbit-subtle', 'Waiting for the first progress event…'));
    } else {
      const technical = el('details', 'orbit-technical');
      technical.append(el('summary', null, 'Technical event log'));
      const timeline = el('ol', 'orbit-events');
      for (const event of events) timeline.append(eventLine(event));
      technical.append(timeline);
      detail.append(technical);
      state.domEventCount = events.length;
    }

    // Provisional report (Phase 10): while the run is alive the draft panel
    // carries the STREAMED text under an honest state chip — Drafting /
    // Verifying / Revising — and only a completed task ever reaches the
    // final-report branch below. Before generation starts, the plain skeleton
    // keeps reserving the space exactly as before.
    const draft = state.draftByTask.get(task.id) || null;
    const phase = draftPhase({ status: task.status, events, draft });
    if (phase && phase !== 'completed') {
      detail.append(buildDraftPanel(phase, draft));
    } else if (!task.reportMarkdown && ACTIVE_STATUSES.has(task.status) && progress.current >= 0) {
      detail.append(reportSkeleton());
    }
    if (task.error) {
      detail.append(el('p', 'orbit-task-error', `Error: ${task.error}`));
    }
    if (task.reportMarkdown) {
      const reportBody = el('div', 'orbit-report');
      reportBody.innerHTML = renderReportMarkdown(task.reportMarkdown);
      detail.append(reportBody);
      // The canonical source list (title, URL, retrieval status) is appended by
      // the server inside the report itself, so it is rendered exactly once.
    }

    // Structured claim verification (Phase 1.2): each claim's evidence status,
    // computed server-side from the retrieved evidence — shown once, without
    // repeating the report's inline notes.
    if ((task.claims || []).length) {
      const counts = task.claims.reduce((acc, claim) => { acc[claim.status] = (acc[claim.status] || 0) + 1; return acc; }, {});
      const panel = el('div', 'orbit-claims');
      panel.append(el('h4', 'orbit-claims-title', 'Claim verification'));
      const summary = el('p', 'orbit-subtle orbit-claims-summary');
      summary.textContent = ['supported', 'partial', 'not_verified', 'gap']
        .filter((status) => counts[status])
        .map((status) => `${counts[status]} ${claimMeta(status).title.toLowerCase()}`)
        .join(' · ');
      if (summary.textContent) panel.append(summary);
      for (const claim of task.claims.slice(0, 60)) {
        const row = el('div', `orbit-claim orbit-claim-${claim.status}`);
        const meta = claimMeta(claim.status);
        const chip = el('span', 'orbit-chip orbit-claim-chip', meta.label);
        chip.title = meta.title;
        row.append(chip);
        const text = el('span', 'orbit-claim-text');
        text.textContent = claim.text + (claim.citations?.length ? ` [${claim.citations.join('][')}]` : ' (no citation in the report)');
        row.append(text);
        panel.append(row);
      }
      detail.append(panel);
    }
  };

  // --- Contextual overview rail (Phase 7) -----------------------------------
  // One panel that answers "what is this task and how is it going?" without
  // scrolling the report: intent, approach, status, plan, source count and
  // verification. Everything technical (ids, timestamps, raw queries, the
  // classifier's signals) sits in a collapsed disclosure at the bottom.
  const renderOverview = () => {
    const task = state.tasks.find((entry) => entry.id === state.openTaskId) || null;
    if (!task) {
      railEl.hidden = true;
      orbitPage.classList.remove('has-rail');
      overviewEl.replaceChildren();
      return;
    }

    overviewEl.replaceChildren();
    const head = el('div', 'orbit-overview-head');
    head.append(el('span', statusChipClass(task.status), STATUS_LABELS[task.status] || task.status));
    overviewEl.append(head);
    overviewEl.append(el('h3', 'orbit-overview-title', taskTitle(task.goal)));

    const rows = el('dl', 'orbit-overview-rows');
    const row = (label, value) => {
      if (value === null || value === undefined || value === '') return;
      rows.append(el('dt', null, label));
      rows.append(el('dd', null, value));
    };

    const intent = task.intent || null;
    row('Intent', intent ? `${INTENT_LABELS[intent.kind] || intent.kind} — ${intent.reason}` : '');
    row('Approach', task.plan?.source === 'model'
      ? 'Plan drafted by the model'
      : (task.plan?.notes || 'Standard plan'));
    if (task.plan?.steps?.length) {
      row('Plan', `${task.plan.steps.length} steps · ${task.plan.queries?.length || 0} search queries`);
    }

    const sources = Array.isArray(task.sources) ? task.sources.length : 0;
    row('Sources', sources ? `${sources} retrieved` : 'None yet');

    const claims = Array.isArray(task.claims) ? task.claims : [];
    if (claims.length) {
      const counts = claims.reduce((acc, claim) => { acc[claim.status] = (acc[claim.status] || 0) + 1; return acc; }, {});
      row('Verification', ['supported', 'partial', 'not_verified', 'gap']
        .filter((status) => counts[status])
        .map((status) => `${counts[status]} ${claimMeta(status).label.toLowerCase()}`)
        .join(' · '));
    }
    if (task.reportMarkdown) row('Report', `${task.reportMarkdown.length.toLocaleString()} characters`);
    overviewEl.append(rows);

    // Technical details: collapsed by default, always available.
    const technical = el('details', 'orbit-technical');
    technical.append(el('summary', null, 'Technical details'));
    const list = el('ul', 'orbit-tech-list');
    const line = (text) => list.append(el('li', null, text));
    line(`Task ${task.id}`);
    line(`Created ${formatTs(task.createdAt)}`);
    if (task.startedAt) line(`Started ${formatTs(task.startedAt)}`);
    if (task.finishedAt) line(`Finished ${formatTs(task.finishedAt)}`);
    if (task.attempt > 1) line(`Attempt ${task.attempt} of ${task.maxAttempts}`);
    if (task.plan?.queries?.length) line(`Queries: ${task.plan.queries.join(' · ')}`);
    if (intent?.signals?.length) line(`Signals: ${intent.signals.map((signal) => signal.label).join(', ')}`);
    technical.append(list);
    overviewEl.append(technical);

    railEl.hidden = false;
    orbitPage.classList.add('has-rail');
  };

  // The "Researching your question…" card exists ONLY while some task is
  // queued or running — never on the empty screen, never after a terminal
  // state. Its four steps are the task's own event-derived stage (STAGES)
  // collapsed to the four lines the card lists; nothing advances on a timer.
  const RESEARCH_STEP_FOR_STAGE = [0, 0, 1, 2, 3, 3]; // STAGES index -> step
  const updateResearching = () => {
    if (!researchingEl || !researchStepsEl) return;
    const active = state.tasks.find((task) => ACTIVE_STATUSES.has(task.status));
    if (!active) {
      researchingEl.hidden = true;
      return;
    }
    const progress = stageProgress(state.eventsByTask.get(active.id) || [], active.status);
    const step = progress.current < 0
      ? 0
      : RESEARCH_STEP_FOR_STAGE[Math.min(progress.current, RESEARCH_STEP_FOR_STAGE.length - 1)];
    researchingEl.hidden = false;
    for (const item of researchStepsEl.children) {
      const index = Number(item.dataset.step);
      item.classList.toggle('is-done', index < step);
      item.classList.toggle('is-active', index === step);
    }
  };

  const renderTasks = () => {
    updateResearching();
    renderOverview();
    tasksEl.replaceChildren();
    if (!state.loadedOnce) {
      tasksEl.append(el('p', 'orbit-subtle orbit-loading', 'Loading tasks…'));
      return;
    }
    if (state.listError && !state.tasks.length) {
      // Neutral line: the dialog (when one was warranted) already carries the
      // weight of this failure, so the empty-list note stays calm.
      const note = state.listError;
      const errorLine = el('p', note.subtle ? 'orbit-subtle' : 'orbit-task-error', note.message);
      tasksEl.append(errorLine);
      if (note.retryable !== false) {
        const retry = el('button', 'range-chip');
        retry.type = 'button';
        retry.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('rotate-ccw')}</span><span>Retry</span>`;
        retry.addEventListener('click', () => refreshTasks());
        tasksEl.append(retry);
      }
      return;
    }
    if (!state.tasks.length) {
      tasksEl.append(el('p', 'orbit-subtle', 'No research tasks yet. Describe a goal above to create one.'));
      return;
    }
    for (const task of state.tasks) {
      const card = el('article', `orbit-task orbit-task-${task.status}`);
      const head = el('div', 'orbit-task-head');
      head.append(el('span', statusChipClass(task.status), STATUS_LABELS[task.status] || task.status));
      head.append(el('h3', 'orbit-task-goal', taskTitle(task.goal)));
      card.append(head);

      // One line of substance under the title: the plan's first step (or the
      // honest outcome for a stopped task), plus counts that really exist.
      const summary = taskSummary(task);
      if (summary) card.append(el('p', 'orbit-task-summary', summary));

      const elapsed = formatDuration(task.startedAt, task.finishedAt);
      const meta = [`Created ${formatTs(task.createdAt)}`];
      if (task.startedAt) meta.push(`started ${formatTs(task.startedAt)}`);
      if (task.finishedAt) meta.push(`finished ${formatTs(task.finishedAt)}`);
      if (elapsed) meta.push(`took ${elapsed}`);
      if (task.attempt > 1) meta.push(`attempt ${task.attempt} of ${task.maxAttempts}`);
      card.append(el('p', 'orbit-subtle orbit-task-meta', meta.join(' · ')));

      // Live stage for a task that is running, read from its own events so
      // progress is visible on the card without opening the detail. Nothing
      // here advances on a timer — only the clock text does.
      const liveEvents = state.eventsByTask.get(task.id) || [];
      if (ACTIVE_STATUSES.has(task.status) && liveEvents.length) {
        const live = stageProgress(liveEvents, task.status);
        if (live.current >= 0) {
          const stage = STAGES[live.current];
          const row = el('p', 'orbit-task-stage');
          const marker = el('span', 'orbit-stage-marker');
          marker.innerHTML = icon(stage.icon);
          row.append(marker);
          row.append(el('span', 'orbit-stage-label', stage.label));
          const startMs = live.firstAt.get(live.current);
          const clock = el('span', 'orbit-stage-time');
          if (Number.isFinite(startMs)) {
            clock.dataset.clockStart = String(startMs);
            clock.textContent = formatElapsed(Math.max(0, Date.now() - startMs));
          }
          row.append(clock);
          card.append(row);
        }
      }

      const actions = el('div', 'orbit-task-actions');
      const errorLine = el('p', 'orbit-task-error orbit-card-error');
      errorLine.hidden = true;
      const cardError = (message) => {
        errorLine.textContent = message || '';
        errorLine.hidden = !message;
      };
      const detailsOpen = state.openTaskId === task.id;
      const detailsBtn = el('button', 'range-chip');
      detailsBtn.type = 'button';
      detailsBtn.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon(detailsOpen ? 'chevron-up' : 'chevron-down')}</span><span>${detailsOpen ? 'Hide details' : 'Details'}</span>`;
      detailsBtn.addEventListener('click', () => {
        const opening = state.openTaskId !== task.id;
        state.openTaskId = opening ? task.id : null;
        writeOpenTaskId(state.openTaskId);
        if (opening) {
          state.lastEventId = 0; // re-fetch the full timeline; merge dedupes
          state.domEventCount = 0;
        }
        refreshTasks();
      });
      actions.append(detailsBtn);
      if (task.status === 'planned') {
        const startTaskBtn = el('button', 'range-chip');
        startTaskBtn.type = 'button';
        startTaskBtn.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('play')}</span><span>Start</span>`;
        startTaskBtn.addEventListener('click', async () => {
          cardError('');
          try {
            await request(`/tasks/${task.id}/start`, { method: 'POST' });
            notifySuccess('Research task started.');
            await refreshTasks();
          } catch (error) {
            notifyOrbitError(error, { inline: (model) => cardError(model.message) });
          }
        });
        actions.append(startTaskBtn);
      }
      if (!['completed', 'failed', 'cancelled'].includes(task.status)) {
        const cancelBtn = el('button', 'range-chip');
        cancelBtn.type = 'button';
        cancelBtn.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('ban')}</span><span>Cancel</span>`;
        cancelBtn.addEventListener('click', async () => {
          cardError('');
          try {
            await request(`/tasks/${task.id}/cancel`, { method: 'POST' });
            await refreshTasks();
          } catch (error) {
            // Cancelling is expected; only a request that genuinely failed
            // is reported — inline on the card (the task keeps running).
            notifyOrbitError(error, { inline: (model) => cardError(model.message) });
          }
        });
        actions.append(cancelBtn);
      }
      card.append(actions);
      card.append(errorLine);
      card.append(el('div', 'orbit-task-detail'));
      tasksEl.append(card);
      renderTaskDetail(card, task);
    }
  };

  // Append only the newest events to the open task's timeline DOM, avoiding a
  // full re-render (and its flicker/scroll jump) on every poll.
  const appendNewEvents = () => {
    const timeline = tasksEl.querySelector('.orbit-task-detail:not([hidden]) .orbit-events');
    if (!timeline) return false;
    const events = state.eventsByTask.get(state.openTaskId) || [];
    if (events.length < state.domEventCount) return false;
    for (const event of events.slice(state.domEventCount)) timeline.append(eventLine(event));
    state.domEventCount = events.length;
    return true;
  };

  // Refresh only the stage clocks in place. Updating a DISPLAYED duration on
  // a timer is honest; advancing progress on a timer would not be, which is
  // why stage state itself only ever comes from server events.
  const updateLiveClocks = () => {
    for (const node of tasksEl.querySelectorAll('[data-clock-start]')) {
      const start = Number(node.dataset.clockStart);
      if (Number.isFinite(start)) node.textContent = formatElapsed(Math.max(0, Date.now() - start));
    }
  };

  // Grow the live draft IN PLACE (Phase 10): only the draft body's innerHTML
  // is replaced — with batched text, never per token — so there is no full
  // detail re-render, no flicker, and no scroll jump while the model writes.
  // The growing edge follows the view ONLY when it was already visible, so
  // reading something above the draft is never yanked downward.
  const updateLiveDraft = () => {
    const task = state.tasks.find((entry) => entry.id === state.openTaskId);
    if (!task) return;
    const draft = state.draftByTask.get(task.id);
    if (!draft?.text) return;
    const panel = tasksEl.querySelector('.orbit-task-detail:not([hidden]) .orbit-draft');
    if (!panel) return;
    const key = draftKey(draft);
    if (panel.dataset.draftKey === key) return;
    let body = panel.querySelector('.orbit-draft-body');
    const firstText = !body;
    if (firstText) {
      panel.querySelector('.orbit-report-skeleton')?.remove(); // skeleton -> live text
      body = el('div', 'orbit-report orbit-draft-body');
      panel.append(body);
    }
    const sectionRect = section.getBoundingClientRect();
    const beforeBottom = body.getBoundingClientRect().bottom;
    const followsGrowth = !firstText && beforeBottom > sectionRect.top && beforeBottom <= sectionRect.bottom + 32;

    body.innerHTML = renderReportMarkdown(draft.text);
    panel.dataset.draftKey = key;
    if (panel.dataset.phase === 'drafting') placeDraftCaret(body);

    if (followsGrowth) {
      const delta = body.getBoundingClientRect().bottom - beforeBottom;
      if (delta > 0) {
        if (section.scrollHeight - section.clientHeight > 4) section.scrollTop += delta;
        else window.scrollBy(0, delta);
      }
    }
  };

  // A task that flips to `failed` while the panel is open is worth one
  // dialog (the card keeps the detail either way). Failures that predate the
  // first load, or that happen while another view is on screen, are card
  // state only — never an unexpected popup. Announced ids are tracked in
  // state.failedAnnounced so the poll loop cannot repeat the same dialog.
  const announceFailedTasks = (ids) => {
    if (!ids.length || !section.classList.contains('active')) return;
    const id = ids[0];
    const key = `orbit-task-failed:${id}`;
    const shown = openErrorDialog({
      title: 'Research task failed',
      message: 'A research task stopped before it finished. Open its details to review what happened, or start a new task from your goal.',
      retryable: false,
      dismissible: true,
      icon: 'triangle-alert',
      key
    }, { key });
    if (shown) state.failedAnnounced.add(id);
  };

  const refreshTasks = async () => {
    let payload;
    try {
      payload = await request('/tasks');
    } catch (error) {
      // Blocking load failures (permission, connection, server) open the
      // dialog once per distinct failure, and only while Orbit is on screen —
      // the boot-time refresh must never interrupt an unrelated view.
      const plan = planOrbitError(error);
      state.listError = {
        message: plan.model?.message || 'Could not load tasks.',
        retryable: plan.model?.retryable !== false,
        subtle: plan.display === 'dialog'
      };
      if (plan.display === 'dialog' && section.classList.contains('active') && state.listNotifiedKey !== plan.model.key) {
        if (openErrorDialog(plan.model, { key: plan.model.key })) state.listNotifiedKey = plan.model.key;
      }
      renderTasks(); // keep last tasks visible; surface the error when empty
      return;
    }
    state.listError = null;
    state.listNotifiedKey = null;
    const firstLoad = !state.loadedOnce;
    state.loadedOnce = true;
    state.tasks = payload.tasks;

    // A restored (or stale) open task that is no longer in the list is
    // dropped, so the panel and its saved id never point at nothing.
    if (state.openTaskId && !state.tasks.some((task) => task.id === state.openTaskId)) {
      state.openTaskId = null;
      writeOpenTaskId(null);
    }

    const newlyFailed = newlyFailedTasks(state.tasks, state.failedAnnounced);
    if (firstLoad) {
      // Historical failures are already visible on their cards; only
      // transitions that happen from now on are announced.
      for (const task of state.tasks) if (task.status === 'failed') state.failedAnnounced.add(task.id);
    } else {
      announceFailedTasks(newlyFailed);
    }

    if (state.openTaskId && OPENABLE_STATUSES.has(state.tasks.find((task) => task.id === state.openTaskId)?.status)) {
      try {
        const detail = await request(`/tasks/${state.openTaskId}?after=${state.lastEventId}`);
        const incoming = Array.isArray(detail.events) ? detail.events : [];
        const fullReload = state.lastEventId === 0;
        if (incoming.length) state.lastEventId = incoming[incoming.length - 1].id;
        // report_chunk rows carry the live draft, not timeline entries: they
        // feed the draft accumulator (deduplicated by seq, reset per attempt
        // and draft version) and stay OUT of the event log, so a long report
        // can neither flood the timeline nor evict real progress events.
        const timeline = incoming.filter((event) => event.type !== CHUNK_EVENT_TYPE);
        state.eventsByTask.set(state.openTaskId, mergeEvents(state.eventsByTask.get(state.openTaskId) || [], timeline));
        if (incoming.length) {
          state.draftByTask.set(
            state.openTaskId,
            reduceDraft(fullReload ? null : (state.draftByTask.get(state.openTaskId) || null), incoming)
          );
        }
      } catch { /* transient — keep the accumulated timeline */ }
    }

    // Every task that is really running also gets its events, so the card can
    // name the stage it is in without being opened. mergeEvents() dedupes, so
    // re-reading from 0 can never duplicate or move progress backwards.
    // chunks=0: background cards never render draft text, so those rows stay
    // off the wire.
    const background = state.tasks.filter((task) => ACTIVE_STATUSES.has(task.status) && task.id !== state.openTaskId);
    if (background.length) {
      await Promise.all(background.map(async (task) => {
        try {
          const detail = await request(`/tasks/${task.id}?after=0&chunks=0`);
          state.eventsByTask.set(task.id, mergeEvents(state.eventsByTask.get(task.id) || [], detail.events));
        } catch { /* keep whatever is already known about this task */ }
      }));
    }

    // Re-render only when something visible changed: list composition, any
    // status/attempt stamp, the report, the claim/source set, the event
    // count behind a stage line, or the draft's provisional STATE. Heartbeats
    // touch updatedAt without changing anything visible, so they are
    // deliberately not part of the key — and the growing draft text is NOT in
    // the key either: it grows in place via updateLiveDraft(), so streaming
    // never triggers a full re-render (or a flicker) per flush. The stage
    // CLOCK is refreshed in place instead (updateLiveClocks).
    const renderKey = [
      state.openTaskId || '',
      ...state.tasks.map((task) => {
        const taskEvents = state.eventsByTask.get(task.id) || [];
        const phase = draftPhase({ status: task.status, events: taskEvents, draft: state.draftByTask.get(task.id) || null });
        return `${task.id}:${task.status}:${task.attempt}:${(task.claims || []).length}:${(task.sources || []).length}:${(task.reportMarkdown || '').length}:${task.goal.length}:${taskEvents.length}:${phase || ''}`;
      })
    ].join('|');
    if (renderKey === state.renderKey) {
      appendNewEvents();
      updateLiveClocks();
      updateLiveDraft();
      return;
    }
    state.renderKey = renderKey;
    state.domEventCount = 0;
    renderTasks();
    updateLiveClocks();
    updateLiveDraft();
  };

  // Poll cadence: the existing 2.5 s heartbeat, tightened to DRAFT_POLL_MS
  // while the OPEN task's draft is actively streaming. That keeps text
  // arriving in small batches (≤ ~0.7 s behind the model) without adding a
  // second transport on top of the event store the app already uses.
  const DRAFT_POLL_MS = 700;
  let pollTimer = null;
  const draftIsStreaming = () => {
    const task = state.tasks.find((entry) => entry.id === state.openTaskId);
    if (!task) return false;
    return draftPhase({
      status: task.status,
      events: state.eventsByTask.get(task.id) || [],
      draft: state.draftByTask.get(task.id) || null
    }) === 'drafting';
  };
  const schedulePoll = (delay) => {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(runPoll, delay);
  };
  const runPoll = async () => {
    let delay = POLL_MS;
    try {
      if (!document.hidden && section.classList.contains('active')) {
        const active = state.tasks.some((task) => ACTIVE_STATUSES.has(task.status));
        if (active || state.openTaskId || !state.loadedOnce || state.listError) {
          await refreshTasks();
          if (draftIsStreaming()) delay = DRAFT_POLL_MS;
        }
      }
    } catch { /* one bad poll must never stop the loop */ }
    finally { schedulePoll(delay); }
  };
  schedulePoll(POLL_MS);

  refreshTasks();
};
