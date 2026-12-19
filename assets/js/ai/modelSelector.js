// In-chat model selector (composer chip + popover).
//
// Scope: it ONLY switches, inspects and tests. Provider credentials and model
// lists stay in Settings → AI (the footer deep-links there). Nothing here
// invents a fact — every status comes from GET /api/ai/health +
// GET /api/ai/models, every capability string comes from the server's own
// listing, and a test is a REAL request to the REAL configured provider
// (POST /api/ai/test) that only the user can start.
import {
  MODEL_STATUS,
  capabilitySummary,
  deriveModelStatus,
  groupModelsByProvider,
  modelAvailabilityLabel,
  modelChipBadge,
  modelChipLabel,
  modelLocationLabel,
  modelStatusLabel,
  modelStatusTone
} from './modelSelection.js';
import { PROVIDER_IDS } from './modelProvider.js';
import { icon } from '../ui/icons.js';
import { escapeHtml } from '../ui/escapeHtml.js';

// Same sample prompt the server defaults to, sent explicitly so the UI can
// show exactly what was asked (never a hidden request).
const SAMPLE_PROMPT = 'Explain the difference between mass and weight in simple terms.';
const LIST_FETCH_FAILED = "WHYspace couldn’t load this provider’s models. Check the connection, then reopen this menu.";

// Provider → brand mark shown on the composer chip (logo + model number
// instead of the full model name). Unknown providers fall back to `sparkles`.
const CHIP_BRAND_ICONS = Object.freeze({
  ollama: 'brand-ollama',
  gemini: 'brand-gemini',
  groq: 'brand-groq'
});

// The availability annotation ("free quota used up", …) is only appended
// when it ADDS a reason the status line doesn't already carry:
//   - never when the status says the model is unavailable/not offered —
//     repeating the same fact ("Temporarily unavailable · … · temporarily
//     unavailable") is noise;
//   - never when the status says "Available" — a contradictory suffix
//     ("Available · … · free quota used up") is worse than none;
//   - always for "Rate limited", where it explains WHY (quota vs. throttle).
const availabilityNote = (status, label) => {
  if (!label) return '';
  if (status === MODEL_STATUS.AVAILABLE
    || status === MODEL_STATUS.UNAVAILABLE
    || status === MODEL_STATUS.NOT_OFFERED) return '';
  return label;
};

export function initModelSelector({
  root = document,
  getSelection,
  applySelection,
  openSettings,
  providerLabels = {}
} = {}) {
  const selectorRoot = root.querySelector('[data-model-select-root]');
  const chip = selectorRoot?.querySelector('[data-model-chip]');
  const chipLabel = selectorRoot?.querySelector('[data-model-chip-label]');
  const chipBrand = selectorRoot?.querySelector('[data-model-chip-brand]');
  const chipTone = selectorRoot?.querySelector('[data-model-chip-tone]');
  const menu = selectorRoot?.querySelector('[data-model-menu]');
  if (!selectorRoot || !chip || !chipLabel || !menu) return null;

  const state = {
    groups: [],           // provider → models, registry order (groupModelsByProvider)
    health: new Map(),    // providerId → /api/ai/health payload (or null)
    listings: new Map(),  // providerId → /api/ai/models payload (or null)
    loading: false,
    loaded: false,
    open: false,
    activeIndex: 0,
    optionKeys: [],       // "provider|model" in rendered order
    detail: null,         // { providerId, model } when the info panel is open
    test: { busy: false, key: '', phase: '', message: '', reply: '' },
    focusAfterRender: ''  // CSS selector to refocus after an innerHTML rebuild
  };

  const selectionOf = () => {
    const current = typeof getSelection === 'function' ? getSelection() : {};
    return {
      provider: String(current.provider || 'ollama'),
      model: String(current.model || ''),
      providerLabel: String(current.providerLabel || providerLabels[current.provider] || current.provider || ''),
      defaultModel: String(current.defaultModel || '')
    };
  };

  const fetchJson = async (url) => {
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      const payload = await response.json().catch(() => null);
      return payload && typeof payload === 'object' ? payload : null;
    } catch {
      return null;
    }
  };

  const selectedKeyFor = (current) => {
    const fallback = String(state.listings.get(current.provider)?.defaultModel || current.defaultModel || '');
    return `${current.provider}|${current.model || fallback}`;
  };

  // --- data: health + listing for every provider, in parallel ---------------
  // Failures are kept as data (the group renders its own honest message) —
  // never thrown, never dressed up as an empty healthy list.
  const loadData = async ({ force = false } = {}) => {
    if (state.loading) return;
    if (state.loaded && !force) return;
    state.loading = true;
    if (!state.loaded && state.open) renderMenu();

    await Promise.all(PROVIDER_IDS.map(async (providerId) => {
      const [health, listing] = await Promise.all([
        fetchJson(`/api/ai/health?provider=${encodeURIComponent(providerId)}`),
        fetchJson(`/api/ai/models?provider=${encodeURIComponent(providerId)}`)
      ]);
      state.health.set(providerId, health);
      state.listings.set(providerId, listing);
    }));

    // A provider whose fetch failed must NOT vanish from the menu: it keeps
    // its group with an honest message and zero models.
    const listings = PROVIDER_IDS.map((providerId) => state.listings.get(providerId) || {
      providerId,
      providerLabel: providerLabels[providerId] || providerId,
      models: [],
      status: 'OFFLINE',
      code: 'AI_PROVIDER_UNAVAILABLE',
      message: LIST_FETCH_FAILED
    });
    state.groups = groupModelsByProvider(listings);
    state.loading = false;
    state.loaded = true;
    renderMenu();
    syncChip();
  };

  // --- status (server data only) -------------------------------------------
  const statusFor = (providerId, model) => {
    const health = state.health.get(providerId) || null;
    const listing = state.listings.get(providerId) || null;
    const entry = (Array.isArray(listing?.models) ? listing.models : [])
      .find((item) => String(item?.name ?? '') === String(model ?? ''));
    // `modelStatus` on a health answer describes the ONE model the probe
    // named (usually the provider's default), not every row in the group.
    // Passing it through for other models would let one model's probe paint
    // the whole list — e.g. every row "Available" while the listing says a
    // model's free quota is used up. So it is only honoured when the probe
    // actually named THIS model; otherwise the row's own listing annotation
    // decides. The provider-level status/code still applies to every row:
    // that is the truth about the provider itself (not configured, auth
    // failed, offline…) and never changes per model.
    const probedThisModel = Boolean(health) && String(health.model ?? '') === String(model ?? '');
    const scopedHealth = !health
      ? null
      : (probedThisModel ? health : { ...health, modelStatus: undefined });
    return deriveModelStatus({ health: scopedHealth, availability: entry?.availability ?? null });
  };

  // --- chip -----------------------------------------------------------------
  const syncChip = () => {
    const current = selectionOf();
    const listing = state.listings.get(current.provider) || null;
    const defaultModel = String(listing?.defaultModel || current.defaultModel || '');
    const label = modelChipLabel({ model: current.model, defaultModel, providerLabel: current.providerLabel });
    // Visual text is the short badge (logo + model number); the FULL name
    // stays on the button's title/aria-label so nothing is lost to a reader.
    chipLabel.textContent = modelChipBadge({ model: current.model, defaultModel, providerLabel: current.providerLabel });
    if (chipBrand) chipBrand.innerHTML = icon(CHIP_BRAND_ICONS[current.provider] || 'sparkles');
    const fullText = `Model for this conversation: ${label}. Choose another model.`;
    chip.title = fullText;
    chip.setAttribute('aria-label', fullText);
    if (chipTone) chipTone.dataset.tone = modelStatusTone(statusFor(current.provider, current.model || defaultModel));
  };

  // --- rendering ------------------------------------------------------------
  const optionRow = (providerId, name, selectedKey) => {
    const key = `${providerId}|${name}`;
    const status = statusFor(providerId, name);
    const tone = modelStatusTone(status);
    const capabilities = capabilitySummary(
      (state.listings.get(providerId)?.models || []).find((item) => String(item?.name ?? '') === name)?.capabilities
    );
    const availability = availabilityNote(status, modelAvailabilityLabel(
      (state.listings.get(providerId)?.models || []).find((item) => String(item?.name ?? '') === name)?.availability
    ));
    const selected = key === selectedKey;
    state.optionKeys.push(key);
    return `<div class="model-row" role="presentation">
      <button type="button" class="model-option" role="option" aria-selected="${selected}"
        data-model-option data-provider="${escapeHtml(providerId)}" data-model="${escapeHtml(name)}" tabindex="-1">
        <span class="model-option-dot" data-tone="${tone}" aria-hidden="true"></span>
        <span class="model-option-body">
          <span class="model-option-name">${escapeHtml(name)}</span>
          <span class="model-option-meta">${escapeHtml(modelStatusLabel(status))}${capabilities ? ` · ${escapeHtml(capabilities)}` : ''}${availability ? ` · ${escapeHtml(availability)}` : ''}</span>
        </span>
        ${selected ? `<span class="model-option-check" aria-hidden="true">${icon('check')}</span>` : ''}
      </button>
      <button type="button" class="model-option-info" data-model-info
        data-provider="${escapeHtml(providerId)}" data-model="${escapeHtml(name)}" tabindex="-1"
        aria-label="About ${escapeHtml(name)}" title="About this model">
        <span aria-hidden="true">${icon('info')}</span>
      </button>
    </div>`;
  };

  const renderList = () => {
    const current = selectionOf();
    const selectedKey = selectedKeyFor(current);
    state.optionKeys = [];
    const sections = state.groups.map((group) => {
      const location = modelLocationLabel(group.location, group.providerId);
      const rows = group.models.map((entry) => optionRow(group.providerId, entry.name, selectedKey)).join('');
      const note = group.models.length
        ? `${escapeHtml(location)} · ${group.models.length} model${group.models.length === 1 ? '' : 's'}`
        : escapeHtml(group.providerMessage || 'No models listed right now.');
      // A provider with no listed models still shows WHY (offline / not
      // configured / discovery unsupported) instead of silently vanishing.
      const empty = group.models.length
        ? ''
        : `<p class="model-group-empty" data-tone="${group.providerCode ? 'warn' : 'muted'}">${note}</p>`;
      return `<section class="model-group" role="group" aria-label="${escapeHtml(group.providerLabel)}">
        <header class="model-group-head">
          <span class="model-group-name">${escapeHtml(group.providerLabel)}</span>
          <span class="model-group-meta">${group.models.length ? note : (group.location === 'local' ? 'Local' : 'Cloud')}</span>
        </header>
        ${rows}${empty}
      </section>`;
    }).join('');
    return `<div class="model-menu-scroll" id="model-listbox" role="listbox" aria-label="Models for this conversation">
      ${sections || '<p class="model-menu-empty">No providers available.</p>'}
    </div>`;
  };

  const renderDetail = () => {
    const { providerId, model } = state.detail;
    const listing = state.listings.get(providerId) || null;
    const group = state.groups.find((item) => item.providerId === providerId);
    const entry = (Array.isArray(listing?.models) ? listing.models : [])
      .find((item) => String(item?.name ?? '') === model);
    const status = statusFor(providerId, model);
    const current = selectionOf();
    const activeModel = current.model || String(listing?.defaultModel || '');
    const isCurrent = current.provider === providerId && activeModel === model;

    const facts = [
      ['Provider', group?.providerLabel || listing?.providerLabel || providerId],
      ['Model id', model],
      ['Runs on', modelLocationLabel(group?.location ?? listing?.location, providerId)],
      ['Status', modelStatusLabel(status)],
      ...(capabilitySummary(entry?.capabilities) ? [['Capabilities', capabilitySummary(entry?.capabilities)]] : []),
      ...(availabilityNote(status, modelAvailabilityLabel(entry?.availability))
        ? [['Availability', availabilityNote(status, modelAvailabilityLabel(entry.availability))]] : []),
      ...(entry?.parameterSize ? [['Size', entry.parameterSize]] : []),
      ...(entry?.quantization ? [['Quantization', entry.quantization]] : [])
    ];

    return `<div class="model-detail" role="group" aria-label="About ${escapeHtml(model)}">
      <div class="model-detail-head">
        <button type="button" class="model-menu-link" data-model-detail-back>
          <span class="chip-icon" aria-hidden="true">${icon('chevron-right')}</span><span>Back</span>
        </button>
        <span class="model-detail-title">${escapeHtml(model)}</span>
      </div>
      <dl class="model-detail-facts">
        ${facts.map(([label, value]) => `<div class="model-detail-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
      </dl>
      ${listing?.note ? `<p class="model-detail-note">${escapeHtml(listing.note)}</p>` : ''}
      <div class="model-detail-actions">
        <button type="button" class="glass-button model-detail-use" data-model-use
          data-provider="${escapeHtml(providerId)}" data-model="${escapeHtml(model)}"${isCurrent ? ' disabled' : ''}>
          <span class="chip-icon" aria-hidden="true">${icon('check')}</span>
          <span>${isCurrent ? 'Currently selected' : 'Use this model'}</span>
        </button>
      </div>
    </div>`;
  };

  const renderTest = () => {
    const { busy, key, phase, message, reply } = state.test;
    if (!phase) return '';
    const [providerId, model] = [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)];
    return `<div class="model-test" data-phase="${escapeHtml(phase)}" role="status" aria-live="polite">
      <div class="model-test-line">
        ${busy
          ? '<span class="model-menu-spinner" aria-hidden="true"></span>'
          : `<span class="model-test-icon" aria-hidden="true">${icon(phase === 'ok' ? 'check' : 'triangle-alert')}</span>`}
        <span class="model-test-text">${escapeHtml(message)}</span>
      </div>
      ${phase === 'ok' && reply ? `<p class="model-test-reply">${escapeHtml(reply)}</p>` : ''}
      ${busy ? '' : `<button type="button" class="model-menu-link" data-model-test
        data-provider="${escapeHtml(providerId)}" data-model="${escapeHtml(model)}">
        <span class="chip-icon" aria-hidden="true">${icon('rotate-ccw')}</span><span>Test again</span>
      </button>`}
    </div>`;
  };

  const renderFooter = () => `<footer class="model-menu-foot">
    <button type="button" class="model-menu-link" data-model-active-detail>
      <span class="chip-icon" aria-hidden="true">${icon('info')}</span><span>Details</span>
    </button>
    <button type="button" class="model-menu-link" data-model-active-test${state.test.busy ? ' disabled' : ''}>
      <span class="chip-icon" aria-hidden="true">${icon('play')}</span><span>Test model</span>
    </button>
    <button type="button" class="model-menu-link model-menu-settings" data-model-settings>
      <span class="chip-icon" aria-hidden="true">${icon('settings')}</span><span>Settings</span>
    </button>
  </footer>`;

  // --- viewport fit -------------------------------------------------------
  // The menu anchors ABOVE the composer, so it can never be taller than the
  // space that is actually there: in the empty state the composer sits
  // mid-screen, and on a short window a full list would run off the TOP of
  // the viewport (the options nearest the composer would be the ones cut
  // off). The height is therefore clamped to the free space, and when there
  // is clearly more room below the composer the menu flips under it instead.
  // On mobile the shell is already fixed to the viewport bottom, so only the
  // height is clamped there and the anchoring CSS is left alone.
  const fitMenu = () => {
    if (!state.open || menu.hidden) return;
    menu.style.maxHeight = '';
    menu.style.top = '';
    menu.style.bottom = '';
    const want = Math.min(window.innerHeight * 0.64, 520);
    const floor = 180;
    const gap = 12;
    const rect = chip.getBoundingClientRect();
    // Never run under the app top bar: in the empty state the composer sits
    // mid-screen, so a full-height menu would otherwise reach y=8 and slide
    // beneath the header (the header paints over the first group).
    const topbar = selectorRoot.ownerDocument.querySelector('.topbar');
    const topInset = topbar && topbar.offsetParent !== null
      ? Math.max(0, topbar.getBoundingClientRect().bottom) + 8
      : 8;
    if (getComputedStyle(menu).position === 'fixed') {
      // The composer carries a transform, so `fixed` resolves against the
      // COMPOSER rather than the viewport: the mobile rule's `bottom: 88px`
      // is then measured from the composer's own bottom edge and a tall list
      // runs off the TOP of the screen (y=-67 on a 390x780 device). Clamp to
      // the space that is genuinely visible above the anchor instead.
      const anchor = menu.getBoundingClientRect().bottom;
      const space = anchor - topInset;
      if (space >= floor) {
        menu.style.maxHeight = `${Math.max(floor, Math.min(want, space))}px`;
        return;
      }
      // Not enough room above the anchor (short viewport / open keyboard):
      // pin the top under the header so the menu stays fully on screen and
      // scrollable rather than half off the top edge.
      const form = menu.closest('form');
      const formTop = form ? form.getBoundingClientRect().top : 0;
      menu.style.top = `${Math.max(0, topInset - formTop)}px`;
      menu.style.bottom = 'auto';
      menu.style.maxHeight = `${Math.max(floor, Math.min(want, window.innerHeight - topInset - 8))}px`;
      return;
    }
    const above = rect.top - gap - topInset;
    const below = window.innerHeight - rect.bottom - gap - 8;
    if (above >= Math.min(want, 260) || above >= below) {
      menu.style.maxHeight = `${Math.max(floor, Math.min(want, above))}px`;
      return;
    }
    menu.style.top = `calc(100% + ${gap}px)`;
    menu.style.bottom = 'auto';
    menu.style.maxHeight = `${Math.max(floor, Math.min(want, below))}px`;
  };

  const renderMenu = () => {
    if (!state.loaded && state.loading) {
      menu.innerHTML = `<div class="model-menu-empty" role="status">
        <span class="model-menu-spinner" aria-hidden="true"></span>
        <span>Checking available models…</span></div>`;
      fitMenu();
      return;
    }
    menu.innerHTML = `${state.detail ? renderDetail() : renderList()}${renderTest()}${renderFooter()}`;
    fitMenu();

    // Roving tabindex: exactly one option is tabbable; arrows move it.
    const options = [...menu.querySelectorAll('[data-model-option]')];
    if (options.length) {
      const current = selectionOf();
      const selected = state.optionKeys.indexOf(selectedKeyFor(current));
      if (state.activeIndex >= options.length) state.activeIndex = options.length - 1;
      if (state.activeIndex < 0) state.activeIndex = selected >= 0 ? selected : 0;
      options.forEach((option, index) => { option.tabIndex = index === state.activeIndex ? 0 : -1; });
    }

    if (state.focusAfterRender) {
      const target = menu.querySelector(state.focusAfterRender);
      state.focusAfterRender = '';
      target?.focus();
    }
  };

  // --- open / close ---------------------------------------------------------
  const openMenu = () => {
    if (state.open) return;
    state.open = true;
    menu.hidden = false;
    chip.setAttribute('aria-expanded', 'true');
    selectorRoot.classList.add('is-open');
    renderMenu();
    void loadData();
    const options = [...menu.querySelectorAll('[data-model-option]')];
    const current = selectionOf();
    const selected = state.optionKeys.indexOf(selectedKeyFor(current));
    state.activeIndex = selected >= 0 ? selected : 0;
    options.forEach((option, index) => { option.tabIndex = index === state.activeIndex ? 0 : -1; });
    (options[state.activeIndex] || menu.querySelector('button') || chip).focus();
  };

  const closeMenu = ({ restoreFocus = true } = {}) => {
    if (!state.open) return;
    state.open = false;
    menu.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    selectorRoot.classList.remove('is-open');
    state.detail = null;
    if (restoreFocus && document.activeElement && menu.contains(document.activeElement)) chip.focus();
    else if (restoreFocus) chip.focus();
  };

  // --- selection (switches THIS conversation only; never touches history,
  // drafts or the conversation list) -----------------------------------------
  const selectOption = (providerId, model) => {
    if (typeof applySelection === 'function') applySelection({ provider: providerId, model });
    syncChip();
    closeMenu();
  };

  // --- test model: explicit, one at a time, real request --------------------
  const runTest = async (providerId, model) => {
    if (state.test.busy) return;                       // never stack test calls
    const key = `${providerId}|${model}`;
    state.test = { busy: true, key, phase: 'running', message: `Testing ${model} with a sample prompt…`, reply: '' };
    state.focusAfterRender = '[data-model-test]';
    renderMenu();

    let payload = null;
    try {
      const response = await fetch('/api/ai/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: providerId, model, prompt: SAMPLE_PROMPT })
      });
      payload = await response.json().catch(() => null);
    } catch {
      payload = null;
    }

    if (payload && typeof payload === 'object' && payload.ok) {
      const seconds = Number.isFinite(payload.durationMs) ? ` in ${(payload.durationMs / 1000).toFixed(1)}s` : '';
      state.test = {
        busy: false,
        key,
        phase: 'ok',
        message: `${model} replied${seconds}.`,
        reply: String(payload.reply || '').slice(0, 240)
      };
      // The test was a REAL request: refresh health so the status dots reflect
      // what actually just happened — never the other way around.
      const health = await fetchJson(`/api/ai/health?provider=${encodeURIComponent(providerId)}&model=${encodeURIComponent(model)}`);
      if (health) state.health.set(providerId, health);
    } else {
      state.test = {
        busy: false,
        key,
        phase: 'error',
        // Server-authored, classified copy (no secrets, no upstream text).
        message: String(payload?.message || 'The test request failed. Check this provider in Settings → AI.'),
        reply: ''
      };
    }
    state.focusAfterRender = '[data-model-test]';
    renderMenu();
    syncChip();
  };

  // --- events ---------------------------------------------------------------
  chip.addEventListener('click', () => {
    if (state.open) closeMenu();
    else openMenu();
  });
  chip.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!state.open) openMenu();
    }
  });

  menu.addEventListener('click', (event) => {
    const option = event.target.closest('[data-model-option]');
    if (option) { selectOption(option.dataset.provider, option.dataset.model); return; }

    const info = event.target.closest('[data-model-info]');
    if (info) {
      state.detail = { providerId: info.dataset.provider, model: info.dataset.model };
      state.focusAfterRender = '[data-model-detail-back]';
      renderMenu();
      return;
    }

    if (event.target.closest('[data-model-detail-back]')) {
      const back = state.detail;
      state.detail = null;
      state.focusAfterRender = back
        ? `[data-model-info][data-model="${CSS.escape(back.model)}"]`
        : '';
      renderMenu();
      return;
    }

    // Footer "Details" / "Test model" act on the ACTIVE option (hover or
    // arrow-key focus) — resolved at click time, never from stale markup.
    const activeTarget = () => {
      const key = state.optionKeys[state.activeIndex] || '';
      const separator = key.indexOf('|');
      return separator > 0 ? { providerId: key.slice(0, separator), model: key.slice(separator + 1) } : null;
    };
    if (event.target.closest('[data-model-active-detail]')) {
      const target = activeTarget();
      if (!target) return;
      state.detail = target;
      state.focusAfterRender = '[data-model-detail-back]';
      renderMenu();
      return;
    }
    if (event.target.closest('[data-model-active-test]')) {
      const target = activeTarget();
      if (target && !state.test.busy) void runTest(target.providerId, target.model);
      return;
    }

    const use = event.target.closest('[data-model-use]');
    if (use && !use.disabled) { selectOption(use.dataset.provider, use.dataset.model); return; }

    const test = event.target.closest('[data-model-test]');
    if (test && !test.disabled) { void runTest(test.dataset.provider, test.dataset.model); return; }

    if (event.target.closest('[data-model-settings]')) {
      closeMenu();
      if (typeof openSettings === 'function') openSettings();
    }
  });

  // Hover follows the pointer so the footer's Details/Test always describe the
  // row the user is looking at (keyboard uses arrows instead). The footer
  // resolves the active row at click time, so only the roving tabindex moves.
  menu.addEventListener('pointerover', (event) => {
    if (state.detail) return;
    const option = event.target.closest('[data-model-option]');
    if (!option) return;
    const options = [...menu.querySelectorAll('[data-model-option]')];
    const index = options.indexOf(option);
    if (index >= 0 && index !== state.activeIndex) {
      state.activeIndex = index;
      options.forEach((item, i) => { item.tabIndex = i === index ? 0 : -1; });
    }
  });

  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      closeMenu();
      return;
    }
    // Non-modal popover: keep Tab inside while it is open.
    if (event.key === 'Tab') {
      const focusable = [...menu.querySelectorAll('button:not([disabled])')];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      return;
    }
    if (state.detail) return;
    const options = [...menu.querySelectorAll('[data-model-option]')];
    if (!options.length) return;
    let next = state.activeIndex;
    if (event.key === 'ArrowDown') next = Math.min(state.activeIndex + 1, options.length - 1);
    else if (event.key === 'ArrowUp') next = Math.max(state.activeIndex - 1, 0);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = options.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      if (document.activeElement === options[state.activeIndex]) {
        event.preventDefault();
        selectOption(options[state.activeIndex].dataset.provider, options[state.activeIndex].dataset.model);
      }
      return;
    } else return;
    event.preventDefault();
    state.activeIndex = next;
    options.forEach((option, index) => { option.tabIndex = index === next ? 0 : -1; });
    options[next].focus();
  });

  // Outside click closes; the chip's own click runs first (it is inside the
  // selector root), so a chip click never double-toggles.
  // A click that re-renders the menu (footer "Details"/"Test model", the info
  // buttons) detaches its own target from the DOM before the event reaches
  // `document`, so `contains()` would report false and wrongly close the menu.
  // A detached target therefore means "the menu re-rendered because of an
  // inside click" — never treat it as outside.
  document.addEventListener('click', (event) => {
    if (!state.open || !event.target.isConnected) return;
    if (selectorRoot.contains(event.target)) return;
    closeMenu({ restoreFocus: false });
  });

  // Escape while open must NOT also close the sidebar or leave Settings:
  // capture on window fires before app.js's bubble-phase handler, and
  // stopPropagation keeps that handler from ever seeing the key.
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !state.open) return;
    event.stopPropagation();
    closeMenu();
  }, true);

  window.addEventListener('resize', () => {
    if (state.open) closeMenu({ restoreFocus: false });
  });

  syncChip();
  void loadData();   // warm the data so the first open is instant
  return {
    refresh() {
      syncChip();
      if (state.open) renderMenu();
    },
    async reload() {
      await loadData({ force: true });
      syncChip();
      if (state.open) renderMenu();
    },
    close: closeMenu,
    isOpen: () => state.open
  };
}
