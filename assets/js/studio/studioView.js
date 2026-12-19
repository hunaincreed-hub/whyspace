// Creator Studio — view module.
// DOM work lives inside initStudioView() (same convention as orbitView.js) so
// the pure helpers below can be imported and unit-tested under plain
// node --test with no browser.
//
// The view never decides whether a generation succeeded: it renders ONLY what
// the server reports. A job that failed shows its honest error; a job that is
// still queued/processing shows that state; output links exist only for
// completed jobs. Polling runs only while at least one job is active.

import { notifyError, notifySuccess } from '../ui/notifications.js';
import { escapeHtml } from '../ui/escapeHtml.js';

export const STUDIO_KINDS = Object.freeze(['image', 'video', 'presentation', 'document']);

export const KIND_LABELS = Object.freeze({
  image: 'Image',
  video: 'Video',
  presentation: 'Presentation',
  document: 'Document'
});

export { escapeHtml };

export const jobStatusLabel = (status) => ({
  queued: 'Queued',
  processing: 'Processing',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled'
}[status] || String(status || ''));

export const isActiveStatus = (status) => status === 'queued' || status === 'processing';

export const placeholderFor = (kind) => ({
  image: 'A minimalist black-and-white photograph of a quiet mountain lake at dawn…',
  video: 'Video generation needs a provider credential — see the note below.',
  presentation: 'First line = deck title. Separate slides with a blank line. Each slide starts with its title, then bullet lines like "- point".',
  document: 'First line = document title. "# Heading" starts a section, "- item" adds a bullet, blank lines separate paragraphs.'
}[kind] || '');

export const settingsForKind = (kind, size) => (kind === 'image' && size ? { size } : {});

// Honest provider summary for the active kind — booleans and env-var names
// only, built from GET /api/studio/providers. Never claims a provider works.
export const providerSummary = (kinds, kind) => {
  const entry = (kinds || []).find((item) => item.kind === kind);
  if (!entry) return { state: 'unknown', text: 'Checking provider configuration…' };
  if (kind === 'image') {
    // Derived entirely from what the server reports: real provider labels
    // when configured, the union of env-var names when not. Never hardcodes
    // a provider so adding one here needs no UI change.
    const providers = entry.providers || [];
    const ready = providers.filter((provider) => provider.configured);
    if (ready.length) {
      return {
        state: 'ready',
        text: `${ready.map((provider) => provider.label || provider.id).join(' · ')} · configured`
      };
    }
    const requires = [...new Set(providers.flatMap((provider) => provider.requires || []))];
    return {
      state: 'missing',
      text: requires.length
        ? `Not configured — set ${requires.join(', ')} in .env and restart WHYspace.`
        : 'Not configured — no image provider credential is available.'
    };
  }
  if (kind === 'video') {
    if ((entry.providers || []).some((provider) => provider.configured)) {
      return { state: 'ready', text: 'Video provider configured' };
    }
    const requires = (entry.requirements || []).map((item) => item.envVar);
    return {
      state: 'missing',
      text: requires.length
        ? `Not configured — set one of ${requires.join(', ')} in .env and restart WHYspace.`
        : 'Not configured — no video provider credential is available.'
    };
  }
  const local = (entry.providers || []).find((provider) => provider.configured);
  return local
    ? { state: 'ready', text: 'Built-in · runs locally, no API key needed' }
    : { state: 'missing', text: 'Not available.' };
};

// The model that actually RAN, taken from the stored output meta (the
// provider reports it), never from job.settings.model — the contract pins
// settings.model for image jobs regardless of which provider served them.
export const modelOf = (job) => job?.outputs?.[0]?.meta?.model || null;

export const formatBytes = (bytes) => {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

export const truncatedPrompt = (prompt, max = 130) => {
  const text = String(prompt || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export const submitErrorText = (payload) => {
  if (!payload || typeof payload !== 'object') return 'The generation request failed.';
  if (payload.message) return payload.message;
  if (payload.requires?.length && payload.error) {
    return `${payload.error} Set ${payload.requires.join(', ')} in .env and restart WHYspace.`;
  }
  return payload.error || 'The generation request failed.';
};

// Re-entrancy lock for the Generate button. A double-click, an Enter mash,
// or a re-fired submit event can dispatch the SAME submission twice; the
// first begin() wins and every later one returns false until end() runs.
// end() releases the lock, so legitimate consecutive generations after the
// previous submission finishes are never blocked. Pure and unit-tested.
export const createSubmitLock = () => {
  let held = false;
  return {
    begin: () => {
      if (held) return false;
      held = true;
      return true;
    },
    end: () => { held = false; },
    get held() { return held; }
  };
};

// Honest caption for the image Size control (Task 4). It reflects the
// provider that will actually serve the job (the first configured one —
// the registry's default) and never claims a size is applied when the
// provider's API has no geometry parameter at all. Returns null for
// non-image kinds or when nothing is configured, so the caption is hidden
// rather than speculative. Pure and unit-tested.
export const imageSizeNote = (kind, kinds) => {
  if (kind !== 'image') return null;
  const entry = (kinds || []).find((item) => item.kind === 'image');
  const active = (entry?.providers || []).find((provider) => provider.configured);
  if (!active) return null;
  const label = active.label || active.id || 'the image provider';
  if (active.honorsSize === false) {
    return `${label} chooses the output dimensions itself (typically 1024 × 1024) — this Size selection is not applied. Every generated image reports its actual measured dimensions.`;
  }
  if (active.honorsSize === true) {
    return `Size is applied when ${label} generates. Every generated image still reports its actual measured dimensions.`;
  }
  return `How the selected size is honored depends on the image provider that serves the job. Every generated image reports its actual measured dimensions.`;
};

const initStudioView = () => {
  const section = document.querySelector('[data-view-panel="studio"]');
  if (!section) return;

  const form = section.querySelector('#studio-form');
  const promptField = section.querySelector('#studio-prompt');
  const sizeField = section.querySelector('#studio-image-size');
  const modelField = section.querySelector('#studio-image-model');
  const formatField = section.querySelector('#cs-format');
  const configNote = section.querySelector('#studio-config-note');
  const providerLine = section.querySelector('#studio-provider-line');
  const jobStatus = section.querySelector('#studio-job-status');
  const generateButton = section.querySelector('#studio-generate');
  const genLabel = generateButton ? generateButton.querySelector('.cs-gen-label') : null;
  const gallery = section.querySelector('#studio-gallery');
  const advButton = section.querySelector('#cs-advanced');
  const advPanel = section.querySelector('#cs-adv-panel');
  const lightbox = section.querySelector('#cs-lightbox');
  const lightboxTitle = section.querySelector('#cs-lightbox-title');
  const lightboxBody = section.querySelector('#cs-lightbox-body');
  const viewAll = section.querySelector('#cs-viewall');
  const viewAllList = section.querySelector('#cs-viewall-list');
  const viewAllButton = section.querySelector('#cs-viewall-btn');
  const segments = [...section.querySelectorAll('.cs-seg[data-mode]')];
  const cards = [...section.querySelectorAll('.cs-card[data-card-kind]')];
  const chips = [...section.querySelectorAll('.cs-chip[data-filter]')];
  const inspiration = [...section.querySelectorAll('.cs-insp[data-insp-kind]')];
  if (!form || !promptField || !gallery || !generateButton || !providerLine || !configNote || !segments.length) return;

  // Same one-line-at-rest composer as Home/Chat: the field starts thin and
  // grows with the draft (capped at 144px, matching #prompt's MAX_INPUT_HEIGHT)
  // so long prompts scroll inside the box instead of fattening the bar.
  const MAX_PROMPT_HEIGHT = 144;
  const growPrompt = () => {
    if (!promptField.value) {
      // Empty field: drop the inline height so CSS min-height (one line) wins.
      promptField.style.height = '';
      return;
    }
    promptField.style.height = 'auto';
    promptField.style.height = `${Math.min(promptField.scrollHeight, MAX_PROMPT_HEIGHT)}px`;
  };
  promptField.addEventListener('input', growPrompt);
  growPrompt();

  // focusJobId = the last submitted job: it drives the honest status line
  // under the composer and the single completion notification (never re-fired
  // while unrelated jobs keep the poller alive). openJobId = the job shown in
  // the preview dialog. The two restore* slots remember where focus returns
  // when each dialog closes, so keyboard users never drop to <body>.
  const state = {
    kind: 'image',
    kinds: [],
    jobs: [],
    filter: 'all',
    focusJobId: null,
    focusNotified: false,
    openJobId: null,
    restoreLightbox: null,
    restoreViewAll: null,
    timer: null
  };

  // Server-side dedupe exists too, but the first line of defence is here:
  // one in-flight submission at a time, released only when this one ends.
  const submitLock = createSubmitLock();

  const setGenerateLabel = (text) => {
    if (genLabel) genLabel.textContent = text;
    else if (generateButton) generateButton.textContent = text;
  };

  // Size-transparency caption, injected next to the Size select (no markup
  // change needed): hidden unless an image kind is active AND a provider is
  // configured. Content comes from imageSizeNote() — see that helper.
  const sizeNote = document.createElement('p');
  sizeNote.className = 'studio-size-note';
  sizeNote.id = 'studio-size-note';
  sizeNote.hidden = true;
  sizeField?.closest('.studio-field')?.after(sizeNote);

  const request = async (path, options = {}) => {
    const response = await fetch(path, {
      ...options,
      headers: options.body ? { 'content-type': 'application/json', ...(options.headers || {}) } : options.headers
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* non-JSON error body */ }
    if (!response.ok) {
      const error = new Error(submitErrorText(payload));
      error.payload = payload;
      error.status = response.status;
      throw error;
    }
    return payload;
  };

  // --- small shared helpers -------------------------------------------------
  const jobById = (id) => state.jobs.find((job) => job.id === id) || null;
  const isFileKind = (kind) => kind === 'document' || kind === 'presentation';
  const kindIcon = (kind) => (kind === 'image' ? 'i-image' : kind === 'video' ? 'i-play' : 'i-file');
  const whenText = (job) => (job.createdAt ? new Date(job.createdAt).toLocaleString() : '');
  const kindLabel = (job) => KIND_LABELS[job.kind] || job.kind;

  // Placeholder: the question first, then honest per-kind guidance on a
  // separate line. Image mode carries the reference example; the other kinds
  // use placeholderFor() (unit-tested) exactly as shipped. The textarea stays
  // enabled in every mode — switching modes never discards typed input.
  const composePlaceholder = (kind) => {
    const base = 'What would you like to create?';
    if (kind === 'image') return `${base}\n\ne.g. A breathtaking mountain landscape at sunset…`;
    if (kind === 'video') return `${base}\n\n${placeholderFor('video')}`;
    return `${base}\n${placeholderFor(kind)}`;
  };

  // --- Advanced popover -----------------------------------------------------
  const setAdvOpen = (open) => {
    if (!advButton || !advPanel) return;
    advPanel.hidden = !open;
    advButton.setAttribute('aria-expanded', String(open));
  };

  // --- card action menus ----------------------------------------------------
  const closeMenus = (refocus = false) => {
    section.querySelectorAll('.cs-gcard-menu').forEach((menu) => {
      if (menu.hidden) return;
      const button = menu.previousElementSibling;
      const focusInside = menu.contains(document.activeElement);
      menu.hidden = true;
      if (refocus && focusInside && button instanceof HTMLElement) button.focus();
    });
    section.querySelectorAll('.cs-gcard-menu-btn').forEach((button) => {
      button.setAttribute('aria-expanded', 'false');
    });
  };

  const toggleMenu = (button) => {
    const menu = button.nextElementSibling;
    const willOpen = Boolean(menu && menu.hidden);
    closeMenus(true);
    if (!willOpen) return;
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    menu.querySelector('button')?.focus();
  };

  // --- preview dialog -------------------------------------------------------
  const renderLightbox = (job) => {
    if (!lightboxBody || !job) return;
    const label = kindLabel(job);
    if (lightboxTitle) lightboxTitle.textContent = `${label} · ${jobStatusLabel(job.status)}`;
    const output = job.outputs?.[0];
    const active = isActiveStatus(job.status);
    const promptHtml = `<p class="cs-lb-note"><strong>Prompt.</strong> ${escapeHtml(job.prompt)}</p>`;
    const downloadLink = (url) =>
      `<a class="cs-btn-white" href="${escapeHtml(url)}" download><svg class="icon" aria-hidden="true"><use href="#i-download"></use></svg>Download</a>`;

    let body;
    if (active) {
      body =
        `<div class="cs-lb-file"><span class="cs-lb-file-icon" aria-hidden="true"><svg class="icon"><use href="#i-clock"></use></svg></span>` +
        `<div class="cs-lb-file-copy"><strong>${escapeHtml(jobStatusLabel(job.status))} — ${escapeHtml(label)} generation in progress</strong>` +
        `<span>${escapeHtml(whenText(job))}</span></div></div>` +
        `<div class="cs-lb-actions"><button type="button" class="cs-btn-ghost cs-btn-danger" data-job-action="cancel" data-job-id="${escapeHtml(job.id)}">Cancel job</button></div>` +
        promptHtml;
    } else if (job.status === 'failed') {
      body = `<p class="cs-lb-note cs-lb-note--error"><strong>Failed.</strong> ${escapeHtml(job.error || 'The generation failed.')}</p>` + promptHtml;
    } else if (job.status === 'cancelled') {
      body = `<p class="cs-lb-note">This job was cancelled before it produced an output.</p>` + promptHtml;
    } else if (!output) {
      body = `<p class="cs-lb-note">The job completed but has no stored output.</p>` + promptHtml;
    } else if (output.mime?.startsWith('image/')) {
      const details = [whenText(job), job.provider, modelOf(job), output.meta?.size, formatBytes(output.bytes)].filter(Boolean);
      body =
        `<img class="cs-lb-img" src="${escapeHtml(output.downloadUrl)}" alt="Generated image: ${escapeHtml(truncatedPrompt(job.prompt, 80))}" />` +
        `<div class="cs-lb-meta"><p>${details.map((part) => escapeHtml(String(part))).join(' · ')}</p>${downloadLink(output.downloadUrl)}</div>` +
        promptHtml;
    } else if (output.mime?.startsWith('video/')) {
      const details = [whenText(job), job.provider, formatBytes(output.bytes)].filter(Boolean);
      body =
        `<video class="cs-lb-video" src="${escapeHtml(output.downloadUrl)}" controls preload="metadata"></video>` +
        `<div class="cs-lb-meta"><p>${details.map((part) => escapeHtml(String(part))).join(' · ')}</p>${downloadLink(output.downloadUrl)}</div>` +
        promptHtml;
    } else {
      const fileLabel = job.kind === 'presentation' ? 'PowerPoint presentation (.pptx)' : 'Document (.pdf)';
      const details = [formatBytes(output.bytes), output.meta?.slides ? `${output.meta.slides} slides` : '', whenText(job)].filter(Boolean);
      body =
        `<div class="cs-lb-file"><span class="cs-lb-file-icon" aria-hidden="true"><svg class="icon"><use href="#i-file"></use></svg></span>` +
        `<div class="cs-lb-file-copy"><strong>${escapeHtml(fileLabel)}</strong><span>${details.map((part) => escapeHtml(String(part))).join(' · ')}</span></div></div>` +
        `<div class="cs-lb-actions">${downloadLink(output.downloadUrl)}</div>` +
        promptHtml;
    }
    lightboxBody.innerHTML = body;
    // Signature lets background refreshes skip re-rendering (and resetting)
    // a dialog whose state has not actually changed.
    lightboxBody.dataset.signature = `${job.status}:${(job.outputs || []).length}:${job.error || ''}`;
  };

  const openLightbox = (jobId) => {
    const job = jobById(jobId);
    if (!job || !lightbox) return;
    if (viewAll && !viewAll.hidden) {
      // Opened from the View All list: only one dialog is ever on screen, so
      // close that one first; closing the preview then returns to its opener.
      viewAll.hidden = true;
      state.restoreViewAll = null;
      state.restoreLightbox = viewAllButton || document.activeElement;
    } else {
      state.restoreLightbox = document.activeElement;
    }
    state.openJobId = jobId;
    renderLightbox(job);
    lightbox.hidden = false;
    lightbox.querySelector('.cs-icon-btn')?.focus();
  };

  const closeLightbox = () => {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    state.openJobId = null;
    if (lightboxBody) lightboxBody.dataset.signature = '';
    const target = state.restoreLightbox;
    state.restoreLightbox = null;
    if (target instanceof HTMLElement && document.contains(target)) target.focus();
  };

  // Re-render the open preview only when its job actually changed.
  const syncLightbox = () => {
    if (!lightbox || lightbox.hidden || !state.openJobId) return;
    const job = jobById(state.openJobId);
    if (!job) {
      closeLightbox();
      return;
    }
    const signature = `${job.status}:${(job.outputs || []).length}:${job.error || ''}`;
    if (lightboxBody?.dataset.signature !== signature) renderLightbox(job);
  };

  // --- View All dialog ------------------------------------------------------
  const renderViewAll = () => {
    if (!viewAllList) return;
    const jobs = state.filter === 'all' ? state.jobs : state.jobs.filter((job) => job.kind === state.filter);
    if (!jobs.length) {
      viewAllList.innerHTML = state.jobs.length
        ? '<p class="cs-empty">No creations match this filter.</p>'
        : '<p class="cs-empty"><strong>No creations yet.</strong>Your generations will appear here once they finish.</p>';
      return;
    }
    viewAllList.innerHTML = `<div class="cs-vlist">${jobs.map((job) => {
      const active = isActiveStatus(job.status);
      const done = job.status === 'completed' && Boolean(job.outputs?.length);
      const sub = [kindLabel(job), whenText(job), job.provider, modelOf(job)]
        .filter(Boolean).map((part) => escapeHtml(String(part))).join(' · ');
      const error = job.status === 'failed' && job.error ? ` — ${escapeHtml(job.error)}` : '';
      return (
        `<div class="cs-vrow" data-job-id="${escapeHtml(job.id)}">` +
        `<span class="cs-status" data-status="${escapeHtml(job.status)}">${escapeHtml(jobStatusLabel(job.status))}</span>` +
        `<div class="cs-vrow-main">` +
        `<strong title="${escapeHtml(job.prompt)}">${escapeHtml(truncatedPrompt(job.prompt))}</strong>` +
        `<span>${sub}${error}</span>` +
        `</div>` +
        `<div class="cs-vrow-actions">` +
        `<button type="button" class="cs-btn-ghost" data-job-action="view" data-job-id="${escapeHtml(job.id)}">View</button>` +
        (done ? `<button type="button" class="cs-btn-white" data-job-action="download" data-job-id="${escapeHtml(job.id)}">Download</button>` : '') +
        (active ? `<button type="button" class="cs-btn-ghost cs-btn-danger" data-job-action="cancel" data-job-id="${escapeHtml(job.id)}">Cancel</button>` : '') +
        `</div></div>`
      );
    }).join('')}</div>`;
  };

  const openViewAll = () => {
    if (!viewAll) return;
    state.restoreViewAll = document.activeElement;
    renderViewAll();
    viewAll.hidden = false;
    viewAll.querySelector('.cs-icon-btn')?.focus();
  };

  const closeViewAll = () => {
    if (!viewAll || viewAll.hidden) return;
    viewAll.hidden = true;
    const target = state.restoreViewAll;
    state.restoreViewAll = null;
    if (target instanceof HTMLElement && document.contains(target)) target.focus();
    else viewAllButton?.focus();
  };

  const setFilter = (filter) => {
    state.filter = filter;
    chips.forEach((chip) => {
      const active = chip.dataset.filter === filter;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
    renderViewAll();
  };

  // --- Your Creations gallery ------------------------------------------------
  // Media jobs (image/video) are openable cards with an actions menu; file
  // jobs (document/presentation) are file-style cards with a direct download.
  // Only real owner-scoped server jobs are ever rendered here.
  const menuHtml = (job) => {
    const active = isActiveStatus(job.status);
    const hasOutput = job.status === 'completed' && Boolean(job.outputs?.length);
    return (
      `<div class="cs-gcard-menu" role="menu" hidden>` +
      `<button type="button" role="menuitem" data-job-action="view" data-job-id="${escapeHtml(job.id)}">View details</button>` +
      (hasOutput ? `<button type="button" role="menuitem" data-job-action="download" data-job-id="${escapeHtml(job.id)}">Download</button>` : '') +
      (active ? `<button type="button" role="menuitem" data-job-action="cancel" data-job-id="${escapeHtml(job.id)}">Cancel job</button>` : '') +
      `</div>`
    );
  };

  const openLabel = (job) => `Open ${kindLabel(job)} details — ${truncatedPrompt(job.prompt, 60)}`;
  const menuButtonHtml = (job) => {
    const label = kindLabel(job);
    return (
      `<button type="button" class="cs-gcard-menu-btn" data-menu-job="${escapeHtml(job.id)}" aria-haspopup="menu" aria-expanded="false" ` +
      `aria-label="${escapeHtml(`Actions for this ${label}`)}" title="Actions"><svg class="icon" aria-hidden="true"><use href="#i-ellipsis"></use></svg></button>`
    );
  };

  const mediaCardHtml = (job) => {
    const output = job.outputs?.[0];
    const done = Boolean(job.status === 'completed' && output);
    const failed = job.status === 'failed';
    let media = '';
    if (done && output.mime?.startsWith('image/')) {
      media = `<img src="${escapeHtml(output.downloadUrl)}" alt="${escapeHtml(truncatedPrompt(job.prompt, 80))}" loading="lazy" />`;
    } else if (done && output.mime?.startsWith('video/')) {
      media = `<video src="${escapeHtml(output.downloadUrl)}" muted preload="metadata" tabindex="-1"></video>`;
    }
    const mediaClass = failed
      ? 'cs-gcard-media cs-gcard-media--failed'
      : done ? 'cs-gcard-media' : 'cs-gcard-media cs-gcard-media--pending';
    return (
      `<article class="cs-gcard" data-job-id="${escapeHtml(job.id)}">` +
      `<div class="${mediaClass}" aria-hidden="true">${media}</div>` +
      `<button type="button" class="cs-gcard-open" data-open-job="${escapeHtml(job.id)}" aria-label="${escapeHtml(openLabel(job))}"></button>` +
      `<span class="cs-gcard-badge" aria-hidden="true"><svg class="icon"><use href="#${kindIcon(job.kind)}"></use></svg></span>` +
      `<span class="cs-status" data-status="${escapeHtml(job.status)}">${escapeHtml(jobStatusLabel(job.status))}</span>` +
      menuButtonHtml(job) +
      menuHtml(job) +
      `</article>`
    );
  };

  const fileCardHtml = (job) => {
    const output = job.outputs?.[0];
    const done = Boolean(job.status === 'completed' && output);
    const label = kindLabel(job);
    const detail = [jobStatusLabel(job.status), done ? formatBytes(output.bytes) : '', done && output.meta?.slides ? `${output.meta.slides} slides` : '']
      .filter(Boolean).map((part) => escapeHtml(String(part))).join(' · ');
    const errorLine = job.status === 'failed' && job.error
      ? `<span class="cs-gcard-err" title="${escapeHtml(job.error)}">${escapeHtml(truncatedPrompt(job.error, 72))}</span>`
      : '';
    return (
      `<article class="cs-gcard cs-gcard--file" data-job-id="${escapeHtml(job.id)}">` +
      `<button type="button" class="cs-gcard-open" data-open-job="${escapeHtml(job.id)}" aria-label="${escapeHtml(openLabel(job))}"></button>` +
      `<span class="cs-gcard-badge" aria-hidden="true"><svg class="icon"><use href="#${kindIcon(job.kind)}"></use></svg></span>` +
      `<div class="cs-gcard-cap">` +
      `<strong title="${escapeHtml(job.prompt)}">${escapeHtml(truncatedPrompt(job.prompt, 64))}</strong>` +
      `<span>${escapeHtml(label)} · ${detail}</span>` +
      errorLine +
      `</div>` +
      (done
        ? `<button type="button" class="cs-gcard-dl" data-job-action="download" data-job-id="${escapeHtml(job.id)}" aria-label="${escapeHtml(`Download ${label}`)}" title="Download"><svg class="icon" aria-hidden="true"><use href="#i-download"></use></svg></button>`
        : '') +
      menuButtonHtml(job) +
      menuHtml(job) +
      `</article>`
    );
  };

  const renderGallery = () => {
    const jobs = state.jobs.slice(0, 10);
    if (!jobs.length) {
      gallery.innerHTML = '<p class="cs-empty"><strong>No creations yet.</strong>Your generations will appear here once they finish.</p>';
      return;
    }
    gallery.innerHTML = jobs.map((job) => (isFileKind(job.kind) ? fileCardHtml(job) : mediaCardHtml(job))).join('');
  };

  // --- status line ----------------------------------------------------------
  const renderJobStatus = () => {
    if (!jobStatus) return;
    const job = state.focusJobId ? jobById(state.focusJobId) : null;
    if (!job) {
      jobStatus.hidden = true;
      jobStatus.textContent = '';
      return;
    }
    const label = kindLabel(job).toLowerCase();
    let text;
    if (isActiveStatus(job.status)) text = `${jobStatusLabel(job.status)} — ${label} generation in progress…`;
    else if (job.status === 'completed') text = `Completed — your ${label} is in Your Creations below.`;
    else if (job.status === 'failed') text = `Failed — ${job.error || 'The generation failed.'}`;
    else text = 'Cancelled — this job produced no output.';
    jobStatus.textContent = text;
    jobStatus.dataset.status = job.status;
    jobStatus.hidden = false;
  };

  const refreshJobs = async () => {
    try {
      const payload = await request('/api/studio/jobs');
      state.jobs = payload.jobs || [];
    } catch (error) {
      // History is non-critical: surface the failure once, keep the view alive.
      notifyError(error, { context: 'studio' });
    }
    renderGallery();
    renderViewAll();
    renderJobStatus();
    syncLightbox();
    syncPolling();
  };

  // --- Polling -------------------------------------------------------------
  const syncPolling = () => {
    const hasActive = state.jobs.some((job) => isActiveStatus(job.status));
    if (hasActive && !state.timer) {
      state.timer = setInterval(async () => {
        try {
          const payload = await request('/api/studio/jobs');
          state.jobs = payload.jobs || [];
          const focus = state.focusJobId ? jobById(state.focusJobId) : null;
          if (focus?.status === 'completed' && !state.focusNotified) {
            state.focusNotified = true;
            notifySuccess('Generation completed.');
          }
          renderGallery();
          renderViewAll();
          renderJobStatus();
          syncLightbox();
        } catch { /* transient poll failure — next tick retries */ }
        syncPolling();
      }, 2500);
    } else if (!hasActive && state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  };

  // --- Mode switching (segments / cards / inspiration / format) -------------
  const setKind = (kind) => {
    if (!STUDIO_KINDS.includes(kind)) return;
    state.kind = kind;

    // Presentation has no segment of its own: it is a document workflow, so
    // the Document segment stays pressed while the Format select in Advanced
    // switches between document and presentation.
    const segmentMode = kind === 'presentation' ? 'document' : kind;
    segments.forEach((segment) => {
      const active = segment.dataset.mode === segmentMode;
      segment.classList.toggle('active', active);
      segment.setAttribute('aria-pressed', String(active));
      segment.tabIndex = active ? 0 : -1;
    });

    if (formatField && (kind === 'document' || kind === 'presentation')) {
      formatField.value = kind;
    }

    // data-setting-kind may list several kinds (space separated).
    section.querySelectorAll('[data-setting-kind]').forEach((field) => {
      const kinds = (field.dataset.settingKind || '').split(/\s+/).filter(Boolean);
      field.hidden = !kinds.includes(kind);
    });

    const summary = providerSummary(state.kinds, kind);
    const missing = summary.state === 'missing';
    // Footer line stays short (no duplication with the config note below the
    // composer); the full actionable message lives in configNote only.
    providerLine.textContent = missing ? 'Not configured' : summary.text;
    providerLine.dataset.state = summary.state === 'ready' ? 'ready' : 'warning';

    promptField.placeholder = composePlaceholder(kind);
    configNote.hidden = !missing;
    configNote.textContent = missing ? summary.text : '';
    // submitLock.held: switching modes mid-submission must not re-enable the
    // button while a request is still in flight. The prompt itself stays
    // enabled in every mode — switching never discards or locks the input.
    generateButton.disabled = missing || submitLock.held;
    // Size-transparency caption follows the active kind and the configured
    // providers; null hides it (non-image kinds, nothing configured).
    const sizeCaption = imageSizeNote(kind, state.kinds);
    sizeNote.textContent = sizeCaption || '';
    sizeNote.hidden = !sizeCaption;
  };

  segments.forEach((segment) => {
    segment.addEventListener('click', () => setKind(segment.dataset.mode));
    segment.addEventListener('keydown', (event) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = Math.max(0, segments.findIndex((entry) => entry.classList.contains('active')));
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? segments.length - 1
        : event.key === 'ArrowRight' ? (index + 1) % segments.length
        : (index - 1 + segments.length) % segments.length;
      const target = segments[next];
      setKind(target.dataset.mode);
      target.focus();
    });
  });

  cards.forEach((card) => {
    card.addEventListener('click', () => {
      setKind(card.dataset.cardKind);
      form.scrollIntoView({ block: 'center' });
      promptField.focus({ preventScroll: true });
    });
  });

  // Inspiration only populates the prompt and switches mode — it never
  // generates anything and never touches history. A real typed draft is never
  // replaced without asking first.
  let lastInspiration = '';
  inspiration.forEach((button) => {
    button.addEventListener('click', () => {
      const prompt = button.dataset.inspPrompt || '';
      const current = promptField.value;
      if (current.trim() && current !== lastInspiration && current.trim() !== prompt.trim()) {
        if (!window.confirm('Replace your current prompt with this example?')) return;
      }
      setKind(button.dataset.inspKind);
      promptField.value = prompt;
      growPrompt();
      lastInspiration = prompt;
      form.scrollIntoView({ block: 'center' });
      promptField.focus({ preventScroll: true });
    });
  });

  advButton?.addEventListener('click', () => setAdvOpen(advPanel.hidden));
  formatField?.addEventListener('change', () => setKind(formatField.value));
  // Click outside the popover closes it (the button itself lives in .cs-adv,
  // so its own click never immediately re-closes the panel).
  document.addEventListener('click', (event) => {
    if (!advPanel || advPanel.hidden) return;
    if (!event.target.closest?.('.cs-adv')) setAdvOpen(false);
  });

  // --- Submit --------------------------------------------------------------
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    // Rapid-click / repeated-submit guard: only ONE submission may be in
    // flight; a second submit event (double-click, Enter mash, re-fired
    // form) is ignored until this one settles.
    if (!submitLock.begin()) return;
    const kind = state.kind;
    const summary = providerSummary(state.kinds, kind);
    if (summary.state === 'missing') {
      submitLock.end();
      notifyError(new Error(summary.text), { context: 'studio' });
      return;
    }
    const prompt = promptField.value;
    if (!prompt.trim()) {
      submitLock.end();
      return;
    }

    // Only backend-honored settings are ever sent (SETTINGS_ALLOWLIST):
    // image = size + model; every other kind sends an empty object.
    const settings = { ...settingsForKind(kind, sizeField?.value) };
    if (kind === 'image' && modelField?.value) settings.model = modelField.value;

    // Clear processing state on the button itself, so the click that starts
    // the request cannot look like it did nothing.
    generateButton.disabled = true;
    setGenerateLabel('Submitting…');
    generateButton.setAttribute('aria-busy', 'true');
    try {
      const payload = await request('/api/studio/jobs', {
        method: 'POST',
        body: JSON.stringify({ kind, prompt, settings })
      });
      state.focusJobId = payload?.job?.id || null;
      state.focusNotified = false;
      promptField.value = '';
      growPrompt();
      lastInspiration = '';
      await refreshJobs();
    } catch (error) {
      notifyError(error, { context: 'studio', inline: (model) => {
        providerLine.textContent = model.message;
        providerLine.dataset.state = 'warning';
      } });
    } finally {
      submitLock.end();
      setGenerateLabel('Generate');
      generateButton.removeAttribute('aria-busy');
      const current = providerSummary(state.kinds, state.kind);
      generateButton.disabled = current.state === 'missing';
      renderJobStatus();
    }
  });

  // --- Delegated actions (menus, dialogs, filters, job controls) -----------
  section.addEventListener('click', async (event) => {
    const menuButton = event.target.closest('[data-menu-job]');
    if (menuButton) {
      toggleMenu(menuButton);
      return;
    }
    const action = event.target.closest('[data-job-action]');
    closeMenus(true);

    if (event.target.closest('[data-close-lightbox]')) {
      closeLightbox();
      return;
    }
    if (event.target.closest('[data-close-viewall]')) {
      closeViewAll();
      return;
    }
    if (event.target.closest('#cs-viewall-btn')) {
      openViewAll();
      return;
    }
    const chip = event.target.closest('.cs-chip[data-filter]');
    if (chip) {
      setFilter(chip.dataset.filter);
      return;
    }
    if (action) {
      const jobId = action.dataset.jobId;
      const job = jobById(jobId);
      if (!job) return;
      const kind = action.dataset.jobAction;
      if (kind === 'view') {
        openLightbox(jobId);
        return;
      }
      if (kind === 'download') {
        // Real download from the owner-scoped output URL — no fabricated files.
        const output = job.outputs?.[0];
        if (!output) return;
        const anchor = document.createElement('a');
        anchor.href = output.downloadUrl;
        anchor.download = '';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        return;
      }
      if (kind === 'cancel') {
        action.disabled = true;
        try {
          await request(`/api/studio/jobs/${jobId}/cancel`, { method: 'POST' });
          await refreshJobs();
        } catch (error) {
          notifyError(error, { context: 'studio' });
          action.disabled = false;
        }
        return;
      }
    }
    const openButton = event.target.closest('[data-open-job]');
    if (openButton) openLightbox(openButton.dataset.openJob);
  });

  // --- Keyboard: Esc closes the topmost layer, Tab is trapped in dialogs ----
  section.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const openMenu = section.querySelector('.cs-gcard-menu:not([hidden])');
      if (openMenu) {
        closeMenus(true);
        return;
      }
      if (lightbox && !lightbox.hidden) {
        closeLightbox();
        return;
      }
      if (viewAll && !viewAll.hidden) {
        closeViewAll();
        return;
      }
      if (advPanel && !advPanel.hidden) {
        setAdvOpen(false);
        advButton?.focus();
      }
      return;
    }
    if (event.key !== 'Tab') return;
    const overlay = lightbox && !lightbox.hidden ? lightbox : viewAll && !viewAll.hidden ? viewAll : null;
    const panel = overlay?.querySelector('.cs-overlay-panel');
    if (!panel) return;
    const focusable = [...panel.querySelectorAll('a[href], button:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const current = document.activeElement;
    if (event.shiftKey && (current === first || !panel.contains(current))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (current === last || !panel.contains(current))) {
      event.preventDefault();
      first.focus();
    }
  });

  // --- Boot ----------------------------------------------------------------
  const boot = async () => {
    try {
      const payload = await request('/api/studio/providers');
      state.kinds = payload.kinds || [];
    } catch {
      state.kinds = [];
    }
    setKind('image');
    await refreshJobs();
  };
  void boot();
};

export { initStudioView };
