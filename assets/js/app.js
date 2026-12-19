import { ModelProvider } from './ai/modelProvider.js';
import { buildModelOptions, decodeConversationSelection, encodeConversationSelection, isSelectableModelName, modelAvailabilityLabel, modelAvailabilitySuffix, modelLocationLabel, modelStorageKey, readStoredModel, writeStoredModel } from './ai/modelSelection.js';
import { initModelSelector } from './ai/modelSelector.js';
import { ChatController } from './ai/chatController.js';
import { ChatView } from './ui/chatView.js';
import { initMemorySummaryView } from './ui/memorySummaryView.js';
import { initOrbitView } from './orbit/orbitView.js';
import { initStudioView } from './studio/studioView.js';
import { icon, mountIconSprite } from './ui/icons.js';
import { notifyError, notifySuccess } from './ui/notifications.js';

mountIconSprite();

const root = document.querySelector('.main-panel');
const appShell = document.querySelector('.app-shell');
const sidebar = document.querySelector('.sidebar');
const authDialog = document.querySelector('#auth-dialog');
const historyConfirmation = document.querySelector('#history-confirmation');

let sidebarOpen = !window.matchMedia('(max-width: 900px)').matches;
let pendingDelete = null;
let themeStorageKey = 'whyspace-theme:guest';
// Provider preference follows the SAME per-owner settings pattern as the
// theme: one key per signed-in owner (or guest), stored in this browser only.
// It holds an id like 'ollama' / 'gemini' / 'groq' — never any secret.
let providerStorageKey = 'whyspace-ai-provider:guest';
// Saved-memory cloud-sharing consent follows the SAME per-owner settings
// pattern as provider and theme: one key per owner, stored in this browser
// only. Value '1' = the user allows saved memories to accompany requests to
// CLOUD providers; anything else (default) = memories never leave this
// device's server for cloud AI. The value is a plain flag — never memory
// content, never a secret.
let memoryShareStorageKey = 'whyspace-share-memory-cloud:guest';
// Model selections use that identical mechanism, one key PER PROVIDER, so each
// side keeps its own choice when the user switches between them. Values are
// plain model names (validated before they are stored, read, or sent).
let modelStorageOwner = 'guest';
const selectedModels = { ollama: '', gemini: '', groq: '' };
const modelKeyFor = (providerId) => modelStorageKey(providerId, modelStorageOwner);
// Display labels for every selectable provider. Keys match the server registry
// ids exactly; values are what the user sees in Settings and in the status line.
const PROVIDER_LABELS = { ollama: 'Local AI', gemini: 'Gemini', groq: 'Groq' };
// The composer's model selector instance (assets/js/ai/modelSelector.js).
// Declared here so every write path — composer, Settings, history restore —
// can refresh the chip; null until initModelSelector() returns.
let modelSelectorApi = null;
// Notification contexts (assets/js/ui/notifications.js): each cloud provider
// gets its own copy so the dialog can name ITS env var and ITS cloud host.
const NOTIFICATION_CONTEXTS = { ollama: 'ai', gemini: 'ai-gemini', groq: 'ai-groq' };
// Privacy truth per provider, shown in Settings. Local never leaves the
// machine; each cloud provider names the ACTUAL host that receives the
// prompt and any explicitly included context — no vague "the cloud".
const PROVIDER_PRIVACY = {
  ollama: 'Local AI runs on this computer and does not send your conversations to the cloud.',
  gemini: 'Gemini sends your prompt and any context you explicitly include to Google’s cloud service.',
  groq: 'Groq sends your prompt and any context you explicitly include to Groq’s cloud service.'
};

const setTheme = (theme) => {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(themeStorageKey, theme);
  document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
    button.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`);
  });
};

const initialiseTheme = () => {
  const savedTheme = localStorage.getItem(themeStorageKey);
  const preferredTheme = 'dark';
  setTheme(savedTheme || preferredTheme);
};

const setSidebarState = (nextState) => {
  sidebarOpen = Boolean(nextState);
  const isMobile = window.matchMedia('(max-width: 900px)').matches;
  sidebar?.classList.toggle('is-open', isMobile && sidebarOpen);
  appShell?.classList.toggle('sidebar-visible', isMobile && sidebarOpen);
  appShell?.classList.toggle('sidebar-collapsed', !sidebarOpen && !isMobile);

  const openButtons = document.querySelectorAll('[data-sidebar-open]');
  const closeButtons = document.querySelectorAll('[data-sidebar-close]');

  // Topbar hamburger: mobile only (the sidebar strip is off-canvas there).
  // On desktop the strip is always visible, so the panel button below is
  // the one and only toggle — no duplicate control in the header.
  openButtons.forEach((button) => {
    button.hidden = isMobile ? sidebarOpen : true;
    button.setAttribute('aria-expanded', String(sidebarOpen));
    button.setAttribute('aria-label', 'Open sidebar');
    button.title = 'Open sidebar';
  });

  // Panel button (top of the strip): collapse when open, expand when the
  // rail is collapsed — icon and label follow the action it will perform.
  closeButtons.forEach((button) => {
    button.hidden = isMobile && !sidebarOpen;
    button.setAttribute('aria-expanded', String(sidebarOpen));
    const label = sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar';
    button.setAttribute('aria-label', label);
    button.title = label;
    const slot = button.querySelector('[data-icon-slot]');
    if (slot) slot.innerHTML = icon(sidebarOpen ? 'panel-left-close' : 'panel-left-open');
  });
};

const openSidebar = () => setSidebarState(true);
const closeSidebar = () => setSidebarState(false);

const hideDeleteConfirmation = () => {
  if (!historyConfirmation) return;
  historyConfirmation.hidden = true;
  pendingDelete = null;
};

const showDeleteConfirmation = ({ mode, conversationId = null, anchor }) => {
  if (!historyConfirmation) return;
  pendingDelete = { mode, conversationId };
  historyConfirmation.hidden = false;

  const title = historyConfirmation.querySelector('[data-confirm-title]');
  const description = historyConfirmation.querySelector('[data-confirm-description]');
  const action = historyConfirmation.querySelector('[data-confirm-action]');

  if (title) title.textContent = mode === 'all' ? 'Delete all conversations?' : 'Delete this conversation?';
  if (description) description.textContent = mode === 'all' ? 'All saved conversations will be removed.' : 'This conversation will be permanently deleted.';
  if (action) {
    const actionLabel = mode === 'all' ? 'Delete all' : 'Delete';
    action.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('trash-2')}</span><span>${actionLabel}</span>`;
  }

  if (anchor) {
    const card = historyConfirmation.querySelector('.history-confirmation-card');
    if (card) {
      const rect = anchor.getBoundingClientRect();
      const cardWidth = card.offsetWidth || 260;
      const cardHeight = card.offsetHeight || 130;
      const left = Math.min(window.innerWidth - cardWidth - 16, Math.max(16, rect.left + rect.width / 2 - cardWidth / 2));
      const top = Math.max(16, rect.top - cardHeight - 12);
      card.style.left = `${left}px`;
      card.style.top = `${top}px`;
    }
  }
};

if (root) {
  const modelProvider = new ModelProvider();
  const chatController = new ChatController({ modelProvider });
  let authSession = { user: null, guest: false, storageKey: null };
  let orbitInitialised = false;
  let studioInitialised = false;

  const renderProfile = () => {
    const user = authSession.user;
    const name = user?.name || 'Guest';
    const email = user?.email || 'Private guest session';
    const initial = name.trim().charAt(0).toUpperCase() || 'G';
    document.querySelectorAll('[data-profile-name]').forEach((element) => { element.textContent = name; });
    document.querySelectorAll('[data-profile-email]').forEach((element) => { element.textContent = email; });
    document.querySelectorAll('[data-profile-initial]').forEach((element) => { element.textContent = initial; });
    const summary = document.querySelector('[data-account-summary]');
    if (summary) summary.textContent = user ? `${name}\n${email}` : 'Guest session — conversations stay private to this browser session.';
    const logout = document.querySelector('#auth-logout');
    if (logout) logout.hidden = !user;
  };

  const fetchSession = async ({ ensureGuest = true } = {}) => {
    let response = await fetch('/api/auth/me', { credentials: 'same-origin' });
    let session = response.ok ? await response.json() : { user: null, guest: false, storageKey: null };
    if (ensureGuest && !session.storageKey) {
      await fetch('/api/auth/guest', { method: 'POST', credentials: 'same-origin' });
      response = await fetch('/api/auth/me', { credentials: 'same-origin' });
      session = response.ok ? await response.json() : session;
    }
    return session;
  };

  // Load the signed-in owner's conversations through the shared notification
  // system: a failed load opens one dialog whose "Try again" re-runs this
  // exact load (and re-notifies only if it fails again). Rendering happens
  // either way, so the local history stays visible while the server copy is
  // unavailable.
  const loadConversationsWithNotice = async () => {
    const loaded = await chatController.setOwner(authSession.storageKey);
    renderHistory();
    if (!loaded) {
      notifyError(chatController.lastLoadError || { kind: 'network' }, {
        context: 'conversations',
        serverMessageUsable: false,
        retry: loadConversationsWithNotice
      });
    }
    return loaded;
  };

  // Settings > AI model: list what the SELECTED provider offers, mark the
  // current selection, and allow an explicit refresh. The listing is
  // advisory — it NEVER rewrites a stored selection, and a provider that
  // cannot be listed reports its own classified message instead of an empty
  // list pretending to be healthy. Feedback goes through the shared
  // notification system as INLINE copy: the note sits directly under the
  // model select, next to the control the user just used (see
  // planNotification()).
  const renderModelSettings = async ({ refresh = false } = {}) => {
    const select = document.querySelector('[data-model-select]');
    const note = document.querySelector('[data-model-note]');
    const caption = document.querySelector('[data-model-caption]');
    const refreshButton = document.querySelector('[data-model-refresh]');
    if (!select) return;

    const providerId = modelProvider.provider;
    const label = PROVIDER_LABELS[providerId] || providerId;
    // Notification context per provider, so each cloud failure gets its own
    // wording (and its own env-var hint) in the shared notification system.
    const context = NOTIFICATION_CONTEXTS[providerId] || 'ai';
    const selected = selectedModels[providerId] || '';

    const setNote = (text, state = null) => {
      if (!note) return;
      note.textContent = text || '';
      if (state) note.dataset.state = state;
      else delete note.dataset.state;
    };
    const notifyInline = (message) => notifyError(
      { intent: 'warning', message },
      { context, message, inline: (model) => setNote(model.message, 'warning') }
    );
    const showOnly = (value) => {
      const options = [];
      if (value) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        options.push(option);
      } else {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = 'Model list unavailable';
        options.push(option);
      }
      select.replaceChildren(...options);
      if (value) select.value = value;
      select.disabled = true;
    };

    select.disabled = true;
    if (refreshButton) refreshButton.disabled = true;
    const loading = document.createElement('option');
    loading.value = '';
    loading.textContent = 'Loading models…';
    select.replaceChildren(loading);
    setNote('');
    if (caption) caption.textContent = `Reading the model list for ${label}…`;

    let payload = null;
    try {
      const response = await fetch(
        `/api/ai/models?provider=${encodeURIComponent(providerId)}${refresh ? '&refresh=1' : ''}`,
        { credentials: 'same-origin' }
      );
      payload = await response.json();
    } catch {
      payload = null;
    }
    // A newer provider selection supersedes this render (the newer render owns
    // the control from here on).
    if (!select.isConnected || modelProvider.provider !== providerId) return;
    if (refreshButton) refreshButton.disabled = false;

    if (!payload || typeof payload !== 'object') {
      const message = 'WHYspace couldn’t load the model list. Check your connection, then try again.';
      showOnly(selected);
      if (caption) caption.textContent = label;
      setNote(message, 'warning');
      notifyInline(message);
      return;
    }

    if (payload.discovery === 'UNSUPPORTED') {
      showOnly(selected);
      if (caption) caption.textContent = label;
      setNote(String(payload.message || 'Model discovery isn’t available for this provider.'), 'warning');
      notifyInline(String(payload.message || 'Model discovery isn’t available for this provider.'));
      return;
    }

    if (payload.status !== 'ONLINE') {
      // Keep the selection visible (so the user still knows what would run)
      // and state plainly why the list is missing. Nothing is swapped.
      showOnly(selected || String(payload.defaultModel || ''));
      if (caption) caption.textContent = label;
      const message = String(payload.message || 'The model list is unavailable right now.');
      setNote(message, 'warning');
      notifyInline(message);
      return;
    }

    const built = buildModelOptions({
      models: Array.isArray(payload.models) ? payload.models : [],
      selected,
      defaultModel: payload.defaultModel
    });
    if (!built.options.length) {
      select.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: 'No models available' }));
      select.disabled = true;
    } else {
      select.replaceChildren(...built.options.map((option) => {
        const element = document.createElement('option');
        element.value = option.value;
        // Availability is shown as an honest suffix on the model name itself
        // (quota used up / temporarily unavailable / not offered), so a model
        // that cannot be used right now is never presented as usable. A
        // selection missing from the current listing keeps its existing
        // "not in the current list" flag.
        element.textContent = option.listed
          ? `${option.value}${modelAvailabilitySuffix(option.availability)}`
          : `${option.value} — not in the current list`;
        return element;
      }));
      select.value = built.active;
      select.disabled = false;
    }

    const count = Number(payload.count) || 0;
    if (caption) {
      caption.textContent = count
        ? `${modelLocationLabel(payload.location, providerId)} · ${count} model${count === 1 ? '' : 's'}`
        : `${modelLocationLabel(payload.location, providerId)} · none listed`;
    }
    if (!built.options.length || !count) {
      setNote('No models are listed for this provider right now. Try Refresh, or check the provider status above.', 'warning');
    } else if (built.selectionMissing) {
      setNote(`“${selected}” is not in the current list, so it may be unavailable. Your selection was kept — choose another model when you’re ready.`, 'warning');
    } else if (payload.note) {
      setNote(payload.note, 'info');
    }
  };

  // Settings > AI provider: render the segmented control, the honest status
  // line (selected model + connection + key configured/not configured), and the
  // privacy note. The health response carries a BOOLEAN for the key — the
  // key itself never reaches the browser, in any form. `model` is the user's
  // per-provider selection, so the status describes the model that would
  // actually run — never a silent substitution with the boot default.
  const renderProviderSettings = async () => {
    const selected = modelProvider.provider;
    void renderModelSettings();
    document.querySelectorAll('[data-provider-option]').forEach((button) => {
      const active = button.dataset.providerOption === selected;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    const description = document.querySelector('[data-provider-description]');
    if (description) {
      // Privacy truth per provider: local stays local; each cloud provider
      // names ITS host. Nothing is ever sent that the user did not type or
      // explicitly attach.
      description.textContent = PROVIDER_PRIVACY[selected] || PROVIDER_PRIVACY.ollama;
    }
    const status = document.querySelector('[data-provider-status]');
    if (!status) return;
    status.dataset.state = 'checking';
    status.textContent = 'Checking connection…';

    let payload = null;
    try {
      const params = new URLSearchParams({ provider: selected });
      const selectedModel = selectedModels[selected] || '';
      if (selectedModel) params.set('model', selectedModel);
      const response = await fetch(`/api/ai/health?${params.toString()}`, { credentials: 'same-origin' });
      payload = await response.json();
    } catch {
      payload = null;
    }
    // A newer selection may have superseded this probe.
    if (!status.isConnected || modelProvider.provider !== selected) return;
    if (!payload) {
      status.dataset.state = 'offline';
      status.textContent = 'Connection status unavailable.';
      return;
    }
    const modelLabel = String(payload.model || '').trim();
    const online = payload.status === 'ONLINE';
    status.dataset.state = online ? 'online' : 'offline';
    if (selected !== 'ollama') {
      // Every cloud provider reports the same shape: a BOOLEAN key state plus
      // the env var NAME (never the key itself) from the server. If the
      // server didn't send keyEnv we still never guess a secret — we just
      // say "API key not configured".
      const keyState = payload.keyConfigured === false
        ? `API key not configured${payload.keyEnv ? ` (add ${payload.keyEnv} to .env)` : ''}`
        : 'API key configured';
      // Honest model state from the server's verified snapshot: a model that
      // is quota-exhausted, temporarily unavailable, confirmed-404, or not
      // listed says so right in the status line instead of pretending
      // "Connected" means "usable". WORKING/unknown states add nothing.
      const availabilityNote = modelAvailabilityLabel(payload.modelStatus);
      status.textContent = `${modelLabel ? `${modelLabel}${availabilityNote ? ` (${availabilityNote})` : ''} · ` : ''}${keyState} · ${online ? 'Connected' : 'Not connected'}`;
      return;
    }
    status.textContent = online
      ? `${modelLabel} · Connected`
      : payload.code === 'OLLAMA_MODEL_NOT_FOUND'
        ? `${modelLabel} · Model not installed locally`
        : `${modelLabel} · Local Ollama not running`;
  };

  // Settings > Your memory, part 1: the individual stored FACTS (§4). The
  // server scopes /api/memory/approved to the session owner, so the browser
  // only ever renders its own data, with inline edit and permanent delete.
  // Memory text is user data: every value goes through textContent, never
  // innerHTML. The AI Memory Summary lives in its own module below.
  const MEMORY_CATEGORY_OPTIONS = ['preference', 'project', 'goal', 'decision', 'knowledge'];

  const buildMemoryItem = (memory) => {
    const category = MEMORY_CATEGORY_OPTIONS.includes(memory.category) ? memory.category : 'knowledge';
    const item = document.createElement('li');
    item.className = 'memory-item';
    item.dataset.memoryItemId = String(memory.id || '');

    const tag = document.createElement('span');
    tag.className = 'memory-item-tag';
    tag.textContent = category;
    const text = document.createElement('p');
    text.className = 'memory-item-text';
    text.textContent = String(memory.text || '');

    const actions = document.createElement('div');
    actions.className = 'memory-item-actions';
    for (const [action, label] of [['edit', 'Edit'], ['delete', 'Delete']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'memory-item-action';
      button.dataset.memoryItemAction = action;
      button.textContent = label;
      actions.appendChild(button);
    }

    // Inline editor (hidden until Edit): text + category, both re-validated
    // by the server on save — secrets and overlong text are refused there.
    const editor = document.createElement('div');
    editor.className = 'memory-item-editor';
    editor.hidden = true;
    const input = document.createElement('textarea');
    input.className = 'memory-item-input';
    input.rows = 2;
    input.maxLength = 400;
    input.value = String(memory.text || '');
    input.setAttribute('aria-label', 'Saved memory text');
    const categorySelect = document.createElement('select');
    categorySelect.className = 'memory-item-category';
    categorySelect.setAttribute('aria-label', 'Saved memory category');
    for (const option of MEMORY_CATEGORY_OPTIONS) {
      const element = document.createElement('option');
      element.value = option;
      element.textContent = option;
      if (option === category) element.selected = true;
      categorySelect.appendChild(element);
    }
    const editorActions = document.createElement('div');
    editorActions.className = 'memory-item-actions';
    for (const [action, label] of [['save', 'Save'], ['cancel', 'Cancel']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'memory-item-action';
      button.dataset.memoryItemAction = action;
      button.textContent = label;
      editorActions.appendChild(button);
    }
    editor.append(input, categorySelect, editorActions);

    const error = document.createElement('p');
    error.className = 'memory-item-error';
    error.hidden = true;
    error.setAttribute('role', 'status');

    // Two-step delete confirmation hint (remediation §5): the first Delete
    // click explains what a second click will do; it auto-resets.
    const hint = document.createElement('p');
    hint.className = 'memory-item-hint';
    hint.hidden = true;
    hint.setAttribute('role', 'status');

    // Card head keeps the category tag and the actions on ONE row (with the
    // full-width text below) — this is what stops long memory text from
    // being squeezed into a narrow column next to the buttons.
    const head = document.createElement('div');
    head.className = 'memory-item-head';
    head.append(tag, actions);

    item.append(head, text, editor, hint, error);
    return item;
  };

  // --- Cloud-sharing consent (Phase 4.3 remediation §4) ---------------------
  // The SERVER owns this preference (owner_settings row, resolved per
  // request). localStorage is only a display cache + legacy-migration
  // source — it is NEVER used as authorization.
  const MEMORY_CONSENT_ON_NOTE = 'On — relevant memories may be sent to the cloud provider you select. Local AI always uses your memories.';
  const MEMORY_CONSENT_OFF_NOTE = 'Off — saved memories are never sent to cloud providers. Local AI still uses them.';

  // Reflect consent everywhere the user can see it: checkbox, explicit
  // ON/OFF state, explanation, and the provider request flag (display-only).
  const applyMemoryConsent = (allowed, explicit) => {
    const shareInput = document.querySelector('[data-memory-share]');
    const shareState = document.querySelector('[data-memory-share-state]');
    const shareNote = document.querySelector('[data-memory-share-note]');
    if (shareInput) shareInput.checked = allowed === true;
    if (shareState) shareState.textContent = allowed ? 'On' : 'Off';
    if (shareNote) shareNote.textContent = allowed ? MEMORY_CONSENT_ON_NOTE : MEMORY_CONSENT_OFF_NOTE;
    modelProvider.setMemorySharing(allowed === true);
    if (explicit) {
      try { localStorage.setItem(memoryShareStorageKey, allowed ? '1' : '0'); } catch { /* private mode: cache only */ }
    }
  };

  // Fetch the RESOLVED consent the server will enforce. When the server has
  // never recorded a choice, an existing explicit localStorage value is
  // migrated up ONCE — so a legacy "Off" keeps its OFF instead of being
  // silently flipped to the new default ON. An explicit server value always
  // wins and is mirrored back to localStorage.
  const loadCloudMemoryConsent = async () => {
    let payload = null;
    try {
      const response = await fetch('/api/memory/consent', { credentials: 'same-origin' });
      if (response.ok) payload = await response.json();
    } catch { payload = null; }
    if (!payload || typeof payload.shareMemoriesWithCloud !== 'boolean') {
      // Server unreachable: show the last known value (display only —
      // enforcement stays server-side regardless of what is shown here).
      let local = null;
      try {
        const raw = localStorage.getItem(memoryShareStorageKey);
        if (raw === '0' || raw === '1') local = raw === '1';
      } catch { local = null; }
      applyMemoryConsent(local === true, false);
      return;
    }
    if (payload.explicit !== true) {
      // No server preference yet → migrate a legacy explicit local choice.
      let legacy = null;
      try {
        const raw = localStorage.getItem(memoryShareStorageKey);
        if (raw === '0' || raw === '1') legacy = raw === '1';
      } catch { legacy = null; }
      if (legacy !== null) {
        try {
          const response = await fetch('/api/memory/consent', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ shareMemoriesWithCloud: legacy })
          });
          if (response.ok) {
            const saved = await response.json();
            if (typeof saved.shareMemoriesWithCloud === 'boolean') {
              applyMemoryConsent(saved.shareMemoriesWithCloud, true);
              return;
            }
          }
        } catch { /* fall through to the default */ }
      }
      applyMemoryConsent(true, false); // default ON, nothing persisted yet
      return;
    }
    applyMemoryConsent(payload.shareMemoriesWithCloud === true, true);
  };

  // "3 saved" next to the Saved facts heading — kept in sync after every
  // load and delete so the count never drifts from the list.
  const updateMemoryCount = () => {
    const count = document.querySelector('[data-memory-count]');
    const list = document.querySelector('[data-memory-list]');
    if (!count || !list) return;
    const total = list.querySelectorAll('.memory-item').length;
    count.textContent = `${total} saved`;
  };

  const reloadMemoryList = async () => {
    const list = document.querySelector('[data-memory-list]');
    const empty = document.querySelector('[data-memory-empty]');
    if (!list) return;
    list.textContent = '';
    let memories = null;
    try {
      const response = await fetch('/api/memory/approved', { credentials: 'same-origin' });
      const payload = await response.json();
      memories = Array.isArray(payload?.memories) ? payload.memories : null;
    } catch {
      memories = null; // network failure — shown as inline copy, dialog stays open
    }
    if (!list.isConnected) return; // dialog closed while the fetch was in flight
    list.textContent = '';
    if (memories === null) {
      if (empty) empty.hidden = true;
      const note = document.createElement('li');
      note.className = 'memory-note';
      note.textContent = 'Saved facts could not be loaded right now. Please try again.';
      list.appendChild(note);
      return;
    }
    if (!memories.length) {
      if (empty) empty.hidden = false;
      updateMemoryCount();
      return;
    }
    if (empty) empty.hidden = true;
    for (const memory of memories) list.appendChild(buildMemoryItem(memory));
    updateMemoryCount();
  };

  // Settings > Your memory, part 2: the AI Memory Summary (§3). It reads the
  // SAME stored facts, generates only when they changed (fingerprint), keeps
  // the last valid summary when a generation fails, and owns the section
  // editor plus "Clear all memories" (conversations are never touched).
  const memorySummary = initMemorySummaryView({
    notifySuccess,
    notifyError,
    onFactsChanged: () => { void reloadMemoryList(); }
  });

  const renderMemorySettings = async () => {
    // Server-resolved consent (also performs the one-time legacy migration).
    void loadCloudMemoryConsent();
    void reloadMemoryList();
    await memorySummary.render();
  };

  const initialisePrivateWorkspace = async () => {
    authSession = await fetchSession();
    themeStorageKey = `whyspace-theme:${authSession.storageKey || 'guest'}`;
    initialiseTheme();
    // Restore this owner's provider choice against the ALLOWLIST of providers
    // this build actually offers; anything unknown (including a removed
    // provider) resolves to the local provider, so a stale value can never
    // route messages to the cloud or to a provider that no longer exists.
    providerStorageKey = `whyspace-ai-provider:${authSession.storageKey || 'guest'}`;
    // Restore THIS owner's cloud-memory consent. The localStorage value is
    // only a provisional display cache — the SERVER resolves consent from
    // the persisted owner preference on every request (default ON), so this
    // flag can never authorize anything by itself. loadCloudMemoryConsent()
    // then fetches the enforced value and migrates a legacy explicit OFF.
    memoryShareStorageKey = `whyspace-share-memory-cloud:${authSession.storageKey || 'guest'}`;
    try {
      modelProvider.setMemorySharing(localStorage.getItem(memoryShareStorageKey) === '1');
    } catch {
      modelProvider.setMemorySharing(false);
    }
    void loadCloudMemoryConsent();
    modelStorageOwner = authSession.storageKey || 'guest';
    const storedProvider = localStorage.getItem(providerStorageKey);
    modelProvider.setProvider(Object.hasOwn(PROVIDER_LABELS, storedProvider) ? storedProvider : 'ollama');
    // Restore ONE model selection per provider. An absent or implausible stored
    // value leaves the selection empty, which means "use this provider's
    // configured default" — it is never replaced by a guess of our own.
    for (const providerId of Object.keys(selectedModels)) {
      selectedModels[providerId] = readStoredModel(localStorage, modelKeyFor(providerId));
    }
    modelProvider.setModel(selectedModels[modelProvider.provider]);
    modelSelectorApi?.refresh();
    void renderProviderSettings();
    renderProfile();
    await loadConversationsWithNotice();
    if (!orbitInitialised) {
      initOrbitView();
      orbitInitialised = true;
    }
    renderHistory();
  };

  const showAuthDialog = () => {
    const isSignedIn = Boolean(authSession.user);
    const form = document.querySelector('#auth-form');
    const nameField = document.querySelector('#auth-name-field');
    const submit = document.querySelector('#auth-submit');
    const modeToggle = document.querySelector('#auth-mode-toggle');
    if (!form || !submit || !modeToggle) return;
    form.dataset.mode = isSignedIn ? 'signed-in' : (form.dataset.mode || 'login');
    const signingUp = form.dataset.mode === 'signup';
    nameField.hidden = !signingUp;
    submit.hidden = isSignedIn;
    modeToggle.hidden = isSignedIn;
    submit.textContent = signingUp ? 'Create account' : 'Sign in';
    modeToggle.textContent = signingUp ? 'I already have an account' : 'Create an account';
    const error = document.querySelector('#auth-error');
    if (error) { error.hidden = true; error.textContent = ''; }
    authDialog?.showModal();
  };
  const chatView = new ChatView({
    root,
    onSend: async (prompt, options) => {
      const pendingResponse = chatController.sendMessage(prompt, options);
      renderHistory();
      try {
        return await pendingResponse;
      } finally {
        renderHistory();
      }
    },
    onRetry: (prompt, options) => chatController.retryLastMessage(prompt, options),
    onStop: () => chatController.stopGenerating(),
    onConversationChanged: () => renderHistory()
  });

  // --- in-chat model selector (composer chip → popover) ----------------------
  // It only SWITCHES / INSPECTS / TESTS for THIS conversation: provider
  // credentials and model lists stay in Settings → AI (deep-linked from the
  // menu footer). Writing a selection never creates a conversation, never
  // clears the draft and never touches history — it sets the live provider +
  // model (so the next message uses it) and records the pair on the current
  // conversation for per-conversation memory.
  const applyModelSelection = ({ provider, model } = {}) => {
    if (!PROVIDER_LABELS[provider]) return false;
    const nextModel = isSelectableModelName(model) ? String(model).trim() : '';
    if (provider !== modelProvider.provider) {
      modelProvider.setProvider(provider);
      try { localStorage.setItem(providerStorageKey, provider); } catch { /* private mode: session-only */ }
    }
    // An empty model means "this provider's configured default": the stored
    // key is cleared rather than written, so it is never mistaken for a pick.
    if (nextModel) {
      selectedModels[provider] = nextModel;
      writeStoredModel(localStorage, modelKeyFor(provider), nextModel);
    } else {
      selectedModels[provider] = '';
      try { localStorage.removeItem(modelKeyFor(provider)); } catch { /* ignore */ }
    }
    modelProvider.setModel(nextModel);
    // Per-conversation memory: remember what THIS conversation will use. The
    // current conversation always exists (constructor) — setting its `model`
    // field creates nothing and clears nothing; saveCurrentConversation() is
    // a no-op while the conversation is still an empty draft.
    const conversation = chatController.currentConversation;
    if (conversation) {
      conversation.model = encodeConversationSelection({ provider, model: nextModel });
      chatController.saveCurrentConversation(conversation);
    }
    void renderProviderSettings();
    modelSelectorApi?.refresh();
    notifySuccess(nextModel
      ? `This conversation will use ${nextModel}.`
      : `This conversation will use the ${PROVIDER_LABELS[provider]} default model.`);
    return true;
  };

  // Per-conversation memory: when a conversation is opened, its recorded
  // `provider|model` pair becomes the live selection (the next message uses
  // it and the chip shows it). A conversation without a recorded pair — or
  // with an unknown/legacy value — keeps the current selection, i.e. the
  // stored default; nothing is guessed and nothing is written back.
  const restoreConversationSelection = (conversation) => {
    const decoded = decodeConversationSelection(conversation?.model);
    if (!decoded || !PROVIDER_LABELS[decoded.provider]) return false;
    const nextModel = isSelectableModelName(decoded.model) ? String(decoded.model).trim() : '';
    if (decoded.provider !== modelProvider.provider) modelProvider.setProvider(decoded.provider);
    selectedModels[decoded.provider] = nextModel;
    modelProvider.setModel(nextModel);
    void renderProviderSettings();
    modelSelectorApi?.refresh();
    return true;
  };

  modelSelectorApi = initModelSelector({
    root: document,
    providerLabels: PROVIDER_LABELS,
    getSelection: () => ({
      provider: modelProvider.provider,
      model: modelProvider.model,
      providerLabel: PROVIDER_LABELS[modelProvider.provider] || modelProvider.provider
    }),
    applySelection: applyModelSelection,
    // Lazy wrapper: Settings' view state is declared further down the file and
    // is only needed when the user actually clicks the footer link.
    openSettings: () => openSettingsToAi()
  });

  // Workspace switcher (topbar): ONE compact control links the WHYspace chat
  // landing and the Orbit workspace. It is visible exactly when the user is in
  // Orbit, or on the chat landing WITHOUT an active conversation — and
  // hidden entirely during a conversation, so the Orbit option never lingers
  // next to an open chat. The source of truth is the app's own state:
  // root.dataset.activeView (set by setView) plus the controller's
  // currentConversation — an empty draft means no conversation, any loaded or
  // in-flight history means one. No DOM message-list heuristics are used.
  const viewSwitch = document.querySelector('#view-switch');
  const updateViewSwitcher = () => {
    if (!viewSwitch) return;
    const activeView = root.dataset.activeView || 'chat';
    const conversation = chatController.currentConversation;
    const inConversation = Boolean(conversation?.messages?.length);
    const onLanding = activeView === 'chat';
    viewSwitch.hidden = !(activeView === 'orbit' || (onLanding && !inConversation));
    const selected = activeView === 'orbit' ? 'orbit' : 'whyspace';
    viewSwitch.querySelectorAll('[data-view-switch]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.viewSwitch === selected));
    });
  };

  // --- section routing (hash only; no router framework) ----------------------
  // The app's existing setView() stays the single source of truth for which
  // panel is visible. The URL hash mirrors it so Back/Forward, refresh and
  // direct links (#studio, #chat, …) restore the same section without a full
  // page reload. Hashes outside this list are ignored (fall back to chat).
  // Legacy '#home' and '#business' links resolve to the chat landing.
  const ROUTED_VIEWS = Object.freeze(['chat', 'studio', 'orbit', 'search', 'settings']);

  const readViewFromHash = () => {
    const raw = window.location.hash.replace(/^#/, '').trim().toLowerCase();
    const view = raw === 'home' || raw === 'business' ? 'chat' : raw;
    return ROUTED_VIEWS.includes(view) ? view : null;
  };

  const writeViewToHash = (viewName, mode = 'push') => {
    const next = `#${viewName}`;
    if (window.location.hash === next) return; // never duplicate entries
    if (mode === 'replace') window.history.replaceState(null, '', next);
    else window.history.pushState(null, '', next);
  };

  const setView = (viewName, { focusComposer = false, updateHistory = true } = {}) => {
    const visiblePanel = viewName === 'chat' ? 'home' : viewName;
    const changed = root.dataset.activeView !== viewName;
    root.dataset.activeView = viewName;
    // Studio initialises on first open rather than at startup, so loading the
    // app never spends studio API requests (providers/jobs) the user may not
    // need yet.
    if (viewName === 'studio' && !studioInitialised) {
      initStudioView();
      studioInitialised = true;
    }
    const pageContext = document.querySelector('#page-context');
    if (pageContext) pageContext.textContent = viewName === 'chat' ? 'Conversation' : viewName[0].toUpperCase() + viewName.slice(1);
    document.querySelectorAll('[data-view-panel]').forEach((panel) => {
      const isActive = panel.dataset.viewPanel === visiblePanel;
      panel.hidden = !isActive;
      panel.classList.toggle('active', isActive);
    });
    document.querySelectorAll('[data-view]').forEach((button) => {
      const isActive = button.dataset.view === viewName;
      button.classList.toggle('active', isActive);
      if (isActive) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    // Only record a history entry when the section actually changed, so
    // repeated clicks on the same nav item don't pile up Back steps.
    if (updateHistory && changed && ROUTED_VIEWS.includes(viewName)) writeViewToHash(viewName, 'push');
    if (focusComposer) window.setTimeout(() => chatView.focusInput(), 0);
    updateViewSwitcher();
  };

  // Initial section: restore from the hash (refresh / direct link), otherwise
  // the chat landing. replaceState keeps the first load free of an extra
  // history entry (it also canonicalises legacy #home/#business hashes).
  const initialView = readViewFromHash() || 'chat';
  setView(initialView, { updateHistory: false });
  if (window.location.hash !== `#${initialView}`) {
    window.history.replaceState(null, '', `#${initialView}`);
  }

  // Back/Forward (pushState) and manual hash edits both land here. The guard
  // compares against the live state so programmatic writes never re-enter.
  const syncViewFromLocation = () => {
    const target = readViewFromHash() || 'chat';
    if (target === root.dataset.activeView) return;
    setView(target, { updateHistory: false });
  };
  window.addEventListener('popstate', syncViewFromLocation);
  window.addEventListener('hashchange', syncViewFromLocation);
  const historyList = document.querySelector('#history-list');
  const searchViewInput = document.querySelector('#past-conversation-search');
  const searchResults = document.querySelector('#search-results');

  const renderSearchResults = () => {
    if (!searchResults) return;
    const term = (searchViewInput?.value || '').trim().toLowerCase();
    const items = [...chatController.conversations].reverse();
    searchResults.replaceChildren();

    if (!items.length) {
      const emptyState = document.createElement('div');
      emptyState.className = 'history-empty';
      emptyState.textContent = 'No saved conversations yet';
      searchResults.appendChild(emptyState);
      return;
    }

    const matches = term
      ? items.filter((conversation) => {
          const haystack = [conversation.title || 'New conversation', ...(conversation.messages || []).map((message) => (typeof message.content === 'string' ? message.content : ''))].join(' ').toLowerCase();
          return haystack.includes(term);
        })
      : items;

    if (!matches.length) {
      const emptyState = document.createElement('div');
      emptyState.className = 'history-empty';
      emptyState.textContent = 'No conversations match your search.';
      searchResults.appendChild(emptyState);
      return;
    }

    matches.forEach((conversation) => {
      const row = document.createElement('div');
      row.className = 'history-item-row';
      row.classList.toggle('active', conversation.id === chatController.currentConversation.id);

      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'history-item';
      item.dataset.conversationId = conversation.id;
      item.classList.toggle('active', conversation.id === chatController.currentConversation.id);
      item.setAttribute('aria-pressed', String(conversation.id === chatController.currentConversation.id));
      item.title = conversation.title || 'New conversation';
      item.innerHTML = `<span></span><small>${new Date(conversation.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</small>`;
      item.querySelector('span').textContent = conversation.title || 'New conversation';

      row.appendChild(item);
      searchResults.appendChild(row);
    });
  };

  searchViewInput?.addEventListener('input', renderSearchResults);

  searchResults?.addEventListener('click', (event) => {
    const item = event.target.closest('.history-item');
    if (!item) return;
    const conversation = chatController.conversations.find(({ id }) => id === item.dataset.conversationId);
    if (!conversation) return;
    chatController.currentConversation = conversation;
    restoreConversationSelection(conversation);
    chatView.reset();
    chatView.loadMessages(conversation.messages);
    setView('chat');
    renderHistory();
    if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
  });

  // Sidebar conversation history ("Recent thoughts"): newest first, with the
  // open conversation highlighted. Every change (load, send, new chat, delete)
  // re-renders this list, the search view's results, and the workspace switcher.
  const renderHistory = () => {
    updateViewSwitcher();
    renderSearchResults();
    if (!historyList) return;
    historyList.replaceChildren();
    const items = [...chatController.conversations].reverse();

    if (!items.length) {
      const emptyState = document.createElement('div');
      emptyState.className = 'history-empty';
      emptyState.textContent = 'No saved conversations yet';
      historyList.appendChild(emptyState);
      return;
    }

    items.forEach((conversation) => {
      const row = document.createElement('div');
      row.className = 'history-item-row';
      row.classList.toggle('active', conversation.id === chatController.currentConversation.id);

      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'history-item';
      item.dataset.conversationId = conversation.id;
      item.classList.toggle('active', conversation.id === chatController.currentConversation.id);
      item.setAttribute('aria-pressed', String(conversation.id === chatController.currentConversation.id));
      item.title = conversation.title || 'New conversation';
      item.innerHTML = `<span></span><small>${new Date(conversation.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</small>`;
      item.querySelector('span').textContent = conversation.title || 'New conversation';

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className = 'history-delete-button';
      deleteButton.dataset.deleteConversationId = conversation.id;
      deleteButton.setAttribute('aria-label', `Delete conversation: ${conversation.title || 'New conversation'}`);
      deleteButton.title = 'Delete conversation';
      deleteButton.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('trash-2')}</span>`;

      row.append(item, deleteButton);
      historyList.appendChild(row);
    });
  };

  const confirmDeleteAction = () => {
    if (!pendingDelete) {
      hideDeleteConfirmation();
      return;
    }

    if (pendingDelete.mode === 'all') {
      chatController.deleteAllConversations();
      chatView.reset();
      setView('chat');
    } else if (pendingDelete.conversationId) {
      const isCurrent = pendingDelete.conversationId === chatController.currentConversation.id;
      chatController.deleteConversation(pendingDelete.conversationId);
      if (isCurrent) {
        chatView.reset();
        setView('chat');
      }
    }

    renderHistory();
    hideDeleteConfirmation();
  };

  document.querySelectorAll('[data-view]').forEach((button) => {
    button.addEventListener('click', () => {
      setView(button.dataset.view);
      if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
    });
  });

  document.querySelectorAll('.brand-row, .brand-inline').forEach((brand) => {
    brand.addEventListener('click', (event) => {
      event.preventDefault();
      setView('chat');
    });
  });

  viewSwitch?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-view-switch]');
    if (!button) return;
    // Navigation only: switching sides never creates a conversation, submits
    // a message, or starts an Orbit task.
    setView(button.dataset.viewSwitch === 'orbit' ? 'orbit' : 'chat');
  });

  document.querySelectorAll('[data-new-chat]').forEach((button) => {
    button.addEventListener('click', () => {
      chatController.startNewConversation();
      chatView.reset();
      setView('chat', { focusComposer: true });
      closeSidebar();
      renderHistory();
    });
  });

  historyList?.addEventListener('click', (event) => {
    const deleteButton = event.target.closest('[data-delete-conversation-id]');
    if (deleteButton) {
      event.preventDefault();
      event.stopPropagation();
      showDeleteConfirmation({ mode: 'single', conversationId: deleteButton.dataset.deleteConversationId, anchor: deleteButton });
      return;
    }

    const item = event.target.closest('.history-item');
    if (!item) return;

    const conversation = chatController.conversations.find(({ id }) => id === item.dataset.conversationId);
    if (!conversation) return;
    chatController.currentConversation = conversation;
    restoreConversationSelection(conversation);
    chatView.reset();
    chatView.loadMessages(conversation.messages);
    setView('chat');
    renderHistory();
    if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
  });

  document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
    button.addEventListener('click', () => {
      setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
  });

  // AI provider switch: this changes REAL routing — the id goes in every
  // /api/generate request and the server resolves it per request. The choice
  // persists per owner across refreshes; failures never flip it silently.
  // Each provider keeps its OWN model selection: switching sides also applies
  // that side's model (or its configured default) to the next request.
  document.querySelectorAll('[data-provider-option]').forEach((button) => {
    button.addEventListener('click', () => {
      const next = button.dataset.providerOption;
      if (!PROVIDER_LABELS[next] || next === modelProvider.provider) return;
      modelProvider.setProvider(next);
      modelProvider.setModel(selectedModels[next] || '');
      try { localStorage.setItem(providerStorageKey, next); } catch { /* private mode: session-only choice */ }
      void renderProviderSettings();
      modelSelectorApi?.refresh();
      notifySuccess(`AI provider switched to ${PROVIDER_LABELS[next]}.`);
    });
  });

  // AI model selection: writing it down follows the exact same per-owner
  // settings mechanism as the provider and theme preferences, and the value is
  // sent with every request from then on. The server validates the name again;
  // a rejected or failed request NEVER rewrites this choice.
  document.querySelector('[data-model-select]')?.addEventListener('change', (event) => {
    const providerId = modelProvider.provider;
    const value = String(event.currentTarget.value || '').trim();
    if (!PROVIDER_LABELS[providerId] || !isSelectableModelName(value) || value === selectedModels[providerId]) return;
    selectedModels[providerId] = value;
    writeStoredModel(localStorage, modelKeyFor(providerId), value);
    modelProvider.setModel(value);
    notifySuccess(`Model for ${PROVIDER_LABELS[providerId]} set to ${value}.`);
    void renderProviderSettings();
    modelSelectorApi?.refresh();
  });

  // Refresh is the ONLY way to bypass the server's model-list cache, so a
  // disabled button during the request keeps a 402/429 answer from being
  // hammered (the server caches those failures too).
  document.querySelector('[data-model-refresh]')?.addEventListener('click', () => {
    void renderModelSettings({ refresh: true });
  });

  // Settings > Your memory, facts list: ONE delegated listener on the stable
  // <ul> — the list itself re-renders every time the dialog opens. Edit
  // validates server-side (a refused save keeps the editor open with inline
  // copy); Delete hits DELETE /api/memory/approved/:id, which removes the row
  // for this owner permanently, so future retrieval can never see it again.
  document.querySelector('[data-memory-list]')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-memory-item-action]');
    const item = button?.closest('.memory-item');
    if (!button || !item) return;
    const id = item.dataset.memoryItemId;
    const action = button.dataset.memoryItemAction;
    const editor = item.querySelector('.memory-item-editor');
    const errorEl = item.querySelector('.memory-item-error');
    const hintEl = item.querySelector('.memory-item-hint');
    const hideError = () => {
      if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = '';
      }
    };
    const hideHint = () => {
      if (hintEl) {
        hintEl.hidden = true;
        hintEl.textContent = '';
      }
    };

    if (action === 'edit') {
      hideError();
      hideHint();
      if (editor) {
        editor.hidden = false;
        editor.querySelector('.memory-item-input')?.focus();
      }
      return;
    }
    if (action === 'cancel') {
      hideError();
      hideHint();
      if (editor) editor.hidden = true;
      return;
    }

    // Destructive delete gets a two-step confirmation (remediation §5):
    // the first click arms the button ("Confirm delete" + explanation),
    // the second click performs the permanent delete. Auto-disarms after
    // a few seconds so a stale armed button can never surprise the user.
    if (action === 'delete' && button.dataset.armed !== '1') {
      hideError();
      button.dataset.armed = '1';
      button.textContent = 'Confirm delete';
      button.classList.add('is-confirming');
      if (hintEl) {
        hintEl.textContent = 'This permanently removes the memory. Click "Confirm delete" again to proceed.';
        hintEl.hidden = false;
      }
      window.clearTimeout(button.disarmTimer);
      button.disarmTimer = window.setTimeout(() => {
        if (!item.isConnected) return;
        button.dataset.armed = '';
        button.textContent = 'Delete';
        button.classList.remove('is-confirming');
        hideHint();
      }, 6000);
      return;
    }

    button.disabled = true;
    try {
      if (action === 'delete') {
        const response = await fetch(`/api/memory/approved/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          credentials: 'same-origin'
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error || 'This memory could not be deleted.');
        window.clearTimeout(button.disarmTimer);
        item.remove();
        const list = document.querySelector('[data-memory-list]');
        const empty = document.querySelector('[data-memory-empty]');
        if (list && !list.children.length && empty) empty.hidden = false;
        updateMemoryCount();
        // The Memory Summary is DERIVED from these facts: re-render it so the
        // deleted fact disappears from the summary too — stale derived data
        // must never keep showing removed content (remediation §4).
        void memorySummary.render();
        notifySuccess('Memory deleted.');
        return;
      }
      if (action === 'save') {
        const body = {
          text: editor?.querySelector('.memory-item-input')?.value ?? '',
          category: editor?.querySelector('.memory-item-category')?.value ?? ''
        };
        const response = await fetch(`/api/memory/approved/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error || 'This memory could not be updated.');
        const textEl = item.querySelector('.memory-item-text');
        const tagEl = item.querySelector('.memory-item-tag');
        if (textEl) textEl.textContent = String(payload.memory?.text ?? body.text);
        if (tagEl) tagEl.textContent = String(payload.memory?.category ?? body.category);
        if (editor) editor.hidden = true;
        // Facts changed → the summary is stale by fingerprint; re-render so
        // it regenerates now instead of showing pre-edit content (§3).
        void memorySummary.render();
        notifySuccess('Memory updated.');
      }
    } catch (error) {
      // Inline failure only: the item stays put so the user can retry.
      if (errorEl) {
        errorEl.textContent = error?.message || 'Something went wrong. Please try again.';
        errorEl.hidden = false;
      }
    } finally {
      button.disabled = false;
    }
  });

  // Cloud-sharing consent (remediation §4): the toggle PERSISTS the choice
  // server-side (PUT /api/memory/consent, owner-scoped, stored in
  // owner_settings) and only then updates the UI. The server re-resolves
  // this preference for every /api/generate request — the localStorage copy
  // and the request body flag are display-only, so a tampered client can
  // never force a cloud transmission. A failed save reverts the toggle to
  // the value the server still enforces.
  document.querySelector('[data-memory-share]')?.addEventListener('change', async (event) => {
    const input = event.currentTarget;
    const desired = input.checked === true;
    input.disabled = true;
    try {
      const response = await fetch('/api/memory/consent', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareMemoriesWithCloud: desired })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || typeof payload.shareMemoriesWithCloud !== 'boolean') {
        throw new Error(payload.error || 'The preference could not be saved.');
      }
      applyMemoryConsent(payload.shareMemoriesWithCloud === true, true);
      notifySuccess(payload.shareMemoriesWithCloud ? 'Cloud memory sharing enabled.' : 'Cloud memory sharing disabled.');
    } catch (error) {
      applyMemoryConsent(!desired, true); // revert to what the server still enforces
      notifyError({ kind: 'unknown' }, { message: error?.message || 'The preference could not be saved. Please try again.' });
    } finally {
      input.disabled = false;
    }
  });

  // Settings is a full-screen routed view now (no modal dialog): opening it
  // records where you came from so "Done"/Escape can return you there.
  let settingsReturnView = 'chat';
  document.querySelectorAll('[data-open-settings]').forEach((button) => {
    button.addEventListener('click', () => {
      const current = root.dataset.activeView;
      // Remember where to return to, but never clobber the original origin
      // when Settings is re-activated while already open.
      if (current && current !== 'settings') settingsReturnView = current;
      setView('settings');
      void renderProviderSettings();
      void renderMemorySettings();
      if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
    });
  });
  document.querySelectorAll('[data-close-settings]').forEach((button) => {
    button.addEventListener('click', () => setView(settingsReturnView === 'settings' ? 'chat' : settingsReturnView));
  });

  // Mini sidebar: swap the visible settings pane when a category is chosen.
  const settingsTabs = document.querySelectorAll('[data-settings-tab]');
  settingsTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.settingsTab;
      settingsTabs.forEach((other) => {
        const active = other === tab;
        other.classList.toggle('active', active);
        if (active) other.setAttribute('aria-current', 'true');
        else other.removeAttribute('aria-current');
      });
      document.querySelectorAll('[data-settings-pane]').forEach((pane) => {
        pane.hidden = pane.dataset.settingsPane !== target;
      });
    });
  });

  // Deep-link used by the composer's model selector ("Model settings" in the
  // menu footer): opens Settings on the AI pane — the ONE place that manages
  // providers, credentials and model lists — and remembers where you came
  // from so Done/Escape returns you to the conversation.
  const openSettingsToAi = () => {
    const current = root.dataset.activeView;
    if (current && current !== 'settings') settingsReturnView = current;
    setView('settings');
    document.querySelector('[data-settings-tab="ai"]')?.click();
    void renderProviderSettings();
    void renderMemorySettings();
    if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
  };

  document.querySelectorAll('[data-open-auth]').forEach((button) => {
    button.addEventListener('click', () => showAuthDialog());
  });
  document.querySelectorAll('[data-close-auth]').forEach((button) => {
    button.addEventListener('click', () => authDialog?.close());
  });
  document.querySelector('#auth-mode-toggle')?.addEventListener('click', () => {
    const form = document.querySelector('#auth-form');
    if (!form) return;
    form.dataset.mode = form.dataset.mode === 'signup' ? 'login' : 'signup';
    showAuthDialog();
  });
  document.querySelector('#auth-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const signingUp = form.dataset.mode === 'signup';
    const error = document.querySelector('#auth-error');
    const payload = {
      email: document.querySelector('#auth-email')?.value || '',
      password: document.querySelector('#auth-password')?.value || '',
      ...(signingUp ? { name: document.querySelector('#auth-name')?.value || '' } : {})
    };
    let response;
    try {
      response = await fetch(`/api/auth/${signingUp ? 'signup' : 'login'}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
    } catch {
      // Network failure: never surface the browser's raw "Failed to fetch".
      if (error) {
        error.textContent = 'WHYspace couldn’t reach the server. Check your connection, then try again.';
        error.hidden = false;
      }
      return;
    }
    let result = {};
    try { result = await response.json(); } catch { /* fall back to the status-based copy */ }
    if (!response.ok) {
      // Validation/permission copy from the auth API is written for users and
      // stays inline in the dialog — a modal inside a modal would be hostile.
      if (error) {
        error.textContent = result?.error || 'Could not update your account. Please try again.';
        error.hidden = false;
      }
      return;
    }
    window.location.reload();
  });
  document.querySelector('#auth-logout')?.addEventListener('click', async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // Offline logout still clears the local session state on reload; the
      // request itself is best-effort, so never claim it failed.
    }
    window.location.reload();
  });
  document.querySelectorAll('[data-delete-all-conversations]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      showDeleteConfirmation({ mode: 'all', anchor: button });
    });
  });
  document.querySelectorAll('[data-confirm-cancel]').forEach((button) => {
    button.addEventListener('click', hideDeleteConfirmation);
  });
  document.querySelectorAll('[data-confirm-action]').forEach((button) => {
    button.addEventListener('click', confirmDeleteAction);
  });

  // Both the open and the close controls toggle the same sidebar state, so
  // they share one handler (the controls are only visible when their action
  // applies).
  document.querySelectorAll('[data-sidebar-open], [data-sidebar-close]').forEach((button) => {
    button.addEventListener('click', () => {
      if (sidebarOpen) closeSidebar();
      else openSidebar();
    });
  });

  document.querySelectorAll('[data-sidebar-search]').forEach((button) => {
    button.addEventListener('click', () => {
      renderSearchResults();
      setView('search');
      searchViewInput?.focus();
      if (window.matchMedia('(max-width: 900px)').matches) closeSidebar();
    });
  });

  window.addEventListener('resize', () => setSidebarState(sidebarOpen));
  window.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === ',') {
      event.preventDefault();
      const current = root.dataset.activeView;
      if (current && current !== 'settings') settingsReturnView = current;
      setView('settings');
      void renderProviderSettings();
      void renderMemorySettings();
    }
    if (event.key === 'Escape') {
      // The shared error dialog owns Escape while it is open (the window
      // handler must not also close the sidebar underneath a modal).
      if (document.getElementById('notify-dialog')?.open) return;
      if (historyConfirmation && !historyConfirmation.hidden) {
        hideDeleteConfirmation();
        return;
      }
      // Escape leaves the full-screen Settings view the same way the old
      // modal dialog did, before falling through to the sidebar behavior.
      if (root.dataset.activeView === 'settings') {
        setView(settingsReturnView === 'settings' ? 'chat' : settingsReturnView);
        return;
      }
      closeSidebar();
    }
  });

  // Clicking outside the delete-confirmation card dismisses it (it is anchored
  // next to the row's trash button rather than being a real modal).
  window.addEventListener('click', (event) => {
    if (!historyConfirmation || historyConfirmation.hidden) return;
    const card = historyConfirmation.querySelector('.history-confirmation-card');
    if (!card) return;
    if (!card.contains(event.target) && !event.target.closest('[data-delete-conversation-id]') && !event.target.closest('[data-delete-all-conversations]')) {
      hideDeleteConfirmation();
    }
  });

  setSidebarState(sidebarOpen);
  void initialisePrivateWorkspace();
}
