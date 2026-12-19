// Memory Summary view (Phase 4.3 remediation §3–§5) — the Settings screen
// that turns stored long-term facts into a polished, editable summary.
//
// Behaviour:
//   - GET  /api/memory/summary        → cached summary (instant, never blocks)
//   - POST /api/memory/summary/refresh→ generate when facts changed (or forced)
//   - PATCH /api/memory/summary/sections/:id → user edits one section
//   - DELETE /api/memory/approved      → clear ALL facts (conversations stay)
//
// States rendered: empty (no facts), loading (first generation), content,
// stale-but-showing (updating in place), and failure (LAST VALID summary is
// kept on screen with a Retry action — never a blank screen).
//
// All memory text is user data: every value goes through textContent, never
// innerHTML. Nothing here is rendered inside the chat — the summary lives
// only in Settings (§1).

const SECTION_ACTIONS = [
  ['edit', 'Edit'],
];

const formatTimestamp = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return `Updated ${date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
};

export const initMemorySummaryView = ({ notifySuccess, notifyError, onFactsChanged } = {}) => {
  const root = () => document.querySelector('[data-memory-summary]');
  const sectionsEl = () => document.querySelector('[data-memory-summary-sections]');
  const loadingEl = () => document.querySelector('[data-memory-summary-loading]');
  const errorEl = () => document.querySelector('[data-memory-summary-error]');
  const errorTextEl = () => document.querySelector('[data-memory-summary-error-text]');
  const updatedEl = () => document.querySelector('[data-memory-updated]');
  const refreshEl = () => document.querySelector('[data-memory-summary-refresh]');
  const clearEl = () => document.querySelector('[data-memory-clear-all]');
  const emptyEl = () => document.querySelector('[data-memory-summary-empty]');

  const state = { summary: null, factCount: 0, busy: false, editingId: null };

  const setLoading = (loading) => {
    const box = loadingEl();
    if (box) box.hidden = !loading;
    const button = refreshEl();
    if (button) {
      button.disabled = loading || state.busy;
      button.dataset.busy = loading ? '1' : '';
    }
  };

  const showError = (message) => {
    const box = errorEl();
    const text = errorTextEl();
    if (text) text.textContent = String(message || 'The Memory Summary could not be generated.');
    if (box) box.hidden = !message;
  };

  const setUpdated = (summary) => {
    const el = updatedEl();
    if (!el) return;
    // Only a GENERATED summary has an "updated" moment to show — an empty
    // view must not pretend it was just updated.
    const label = summary?.hasSummary
      ? formatTimestamp(summary.updatedAt || summary.generatedAt)
      : '';
    el.textContent = label;
    el.hidden = !label;
  };

  const buildSection = (section) => {
    const article = document.createElement('article');
    article.className = 'memory-summary-section';
    article.dataset.summarySection = section.id;

    const head = document.createElement('div');
    head.className = 'memory-summary-section-head';
    const title = document.createElement('h5');
    title.className = 'memory-summary-section-title';
    title.textContent = String(section.title || section.id);
    head.appendChild(title);

    if (!state.editingId || state.editingId !== section.id) {
      const actions = document.createElement('div');
      actions.className = 'memory-summary-section-actions';
      for (const [action, label] of SECTION_ACTIONS) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'memory-summary-section-action';
        button.dataset.summaryAction = action;
        button.dataset.summarySectionId = section.id;
        button.textContent = label;
        actions.appendChild(button);
      }
      head.appendChild(actions);
    }
    article.appendChild(head);

    if (state.editingId === section.id) {
      const editor = document.createElement('div');
      editor.className = 'memory-summary-editor';
      const input = document.createElement('textarea');
      input.className = 'memory-summary-input';
      input.rows = 4;
      input.maxLength = 2000;
      input.value = String(section.text || '');
      input.setAttribute('aria-label', `Edit ${title.textContent}`);
      const editorActions = document.createElement('div');
      editorActions.className = 'memory-summary-section-actions';
      for (const [action, label] of [['save', 'Save'], ['cancel', 'Cancel']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'memory-summary-section-action';
        button.dataset.summaryAction = action;
        button.dataset.summarySectionId = section.id;
        button.textContent = label;
        editorActions.appendChild(button);
      }
      const error = document.createElement('p');
      error.className = 'memory-summary-section-error';
      error.hidden = true;
      error.setAttribute('role', 'status');
      editor.append(input, editorActions, error);
      article.appendChild(editor);
      queueMicrotask(() => input.focus());
      return article;
    }

    const body = document.createElement('p');
    body.className = 'memory-summary-section-text';
    body.textContent = String(section.text || '');
    article.appendChild(body);
    if (section.edited) {
      const badge = document.createElement('span');
      badge.className = 'memory-summary-section-badge';
      badge.textContent = 'Edited by you';
      article.appendChild(badge);
    }
    return article;
  };

  const renderSections = () => {
    const container = sectionsEl();
    if (!container) return;
    container.textContent = '';
    const sections = Array.isArray(state.summary?.sections) ? state.summary.sections : [];
    for (const section of sections) container.appendChild(buildSection(section));
    container.hidden = sections.length === 0;
  };

  const renderEmptyState = () => {
    const empty = emptyEl();
    if (empty) empty.hidden = state.factCount > 0;
    const container = sectionsEl();
    if (container) container.hidden = state.factCount === 0;
  };

  const applySummary = (payload, { keepEditing = false } = {}) => {
    if (!payload || typeof payload !== 'object') return;
    state.summary = payload;
    if (Number.isFinite(payload.factCount)) state.factCount = payload.factCount;
    if (!keepEditing) state.editingId = null;
    setUpdated(payload);
    renderSections();
    renderEmptyState();
  };

  // Failure path: keep the LAST VALID summary on screen, show the error bar
  // with Retry (§3). If there is nothing valid to keep, show the empty state.
  const applyFailure = (message) => {
    showError(message);
    renderSections();
    renderEmptyState();
    if (state.summary) setUpdated(state.summary);
  };

  const load = async () => {
    try {
      const response = await fetch('/api/memory/summary', { credentials: 'same-origin' });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload) throw new Error(payload?.error || 'The Memory Summary could not be loaded.');
      showError('');
      applySummary(payload);
      return payload;
    } catch (error) {
      applyFailure(error?.message || 'The Memory Summary could not be loaded.');
      return null;
    }
  };

  const refresh = async ({ force = false } = {}) => {
    if (state.busy) return;
    state.busy = true;
    const hadContent = Array.isArray(state.summary?.sections) && state.summary.sections.length > 0;
    // First generation shows the dedicated loading experience; an update of an
    // existing summary keeps it on screen (only the badge changes).
    setLoading(!hadContent);
    if (hadContent) {
      const el = updatedEl();
      if (el) {
        el.textContent = 'Updating…';
        el.hidden = false;
      }
    }
    try {
      const response = await fetch('/api/memory/summary/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || 'The Memory Summary could not be generated. Please try again.');
      }
      showError('');
      applySummary(payload);
      if (payload.regenerated && hadContent) {
        // A silent background update deserves one quiet confirmation.
        notifySuccess?.('Memory Summary updated.');
      }
    } catch (error) {
      applyFailure(error?.message);
    } finally {
      state.busy = false;
      setLoading(false);
    }
  };

  const saveSection = async (sectionId, button) => {
    const article = button?.closest('.memory-summary-section');
    const input = article?.querySelector('.memory-summary-input');
    const errorEl = article?.querySelector('.memory-summary-section-error');
    if (!input) return;
    const fail = (message) => {
      if (errorEl) {
        errorEl.textContent = String(message || 'This section could not be saved.');
        errorEl.hidden = false;
      }
    };
    button.disabled = true;
    try {
      const response = await fetch(`/api/memory/summary/sections/${encodeURIComponent(sectionId)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: input.value })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || 'This section could not be saved.');
      state.editingId = null;
      applySummary(payload, { keepEditing: false });
      notifySuccess?.('Section saved.');
    } catch (error) {
      fail(error?.message); // editor stays open with inline copy
      button.disabled = false;
    }
  };

  const clearAll = async (button) => {
    // Two-step confirmation so a stray click can never wipe memory (§5).
    if (button.dataset.armed !== '1') {
      button.dataset.armed = '1';
      button.textContent = 'Confirm clear';
      button.classList.add('is-confirming');
      window.clearTimeout(button.disarmTimer);
      button.disarmTimer = window.setTimeout(() => {
        if (!button.isConnected) return;
        button.dataset.armed = '';
        button.textContent = 'Clear all memories';
        button.classList.remove('is-confirming');
      }, 6000);
      return;
    }
    window.clearTimeout(button.disarmTimer);
    button.disabled = true;
    try {
      const response = await fetch('/api/memory/approved', {
        method: 'DELETE',
        credentials: 'same-origin'
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) throw new Error(payload.error || 'Memories could not be cleared.');
      state.summary = null;
      state.editingId = null;
      state.factCount = 0;
      showError('');
      setUpdated(null);
      renderSections();
      renderEmptyState();
      notifySuccess?.('All long-term memories cleared. Your conversations were kept.');
      onFactsChanged?.();
    } catch (error) {
      notifyError?.({ kind: 'unknown' }, { message: error?.message || 'Memories could not be cleared. Please try again.' });
    } finally {
      button.disabled = false;
      button.dataset.armed = '';
      button.textContent = 'Clear all memories';
      button.classList.remove('is-confirming');
    }
  };

  const handleClick = (event) => {
    const refreshButton = event.target.closest('[data-memory-summary-refresh]');
    if (refreshButton) {
      void refresh({ force: true });
      return;
    }
    const retryButton = event.target.closest('[data-memory-summary-retry]');
    if (retryButton) {
      void refresh({ force: true });
      return;
    }
    const clearButton = event.target.closest('[data-memory-clear-all]');
    if (clearButton) {
      void clearAll(clearButton);
      return;
    }
    const actionButton = event.target.closest('[data-summary-action]');
    if (!actionButton) return;
    const sectionId = actionButton.dataset.summarySectionId;
    const action = actionButton.dataset.summaryAction;
    if (!sectionId || !action) return;
    if (action === 'edit') {
      state.editingId = sectionId;
      renderSections();
      return;
    }
    if (action === 'cancel') {
      state.editingId = null;
      renderSections();
      return;
    }
    if (action === 'save') {
      void saveSection(sectionId, actionButton);
    }
  };

  let bound = false;
  const bind = () => {
    if (bound) return;
    const container = root();
    if (!container) return;
    container.addEventListener('click', handleClick);
    bound = true;
  };

  // Open Settings → show what exists immediately, generate only when there is
  // nothing yet or the facts changed (fingerprint) — never per chat message.
  const render = async () => {
    bind();
    const payload = await load();
    if (!payload) return;
    if (payload.factCount > 0 && !payload.hasSummary) {
      await refresh();
      return;
    }
    if (payload.factCount > 0 && payload.stale) {
      await refresh(); // facts changed since generation — bring it up to date
    }
  };

  return { render, refresh, state };
};
