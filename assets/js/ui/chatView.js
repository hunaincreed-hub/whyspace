import katex from '../../../node_modules/katex/dist/katex.mjs';
import { icon } from './icons.js';
import { notificationContextFor, notifyError, planNotification } from './notifications.js';

// hljs is loaded as a global from the CDN <script> in index.html
// This avoids the CJS→ESM chain-import failure in highlight.js/es/core.js
const hljs = globalThis.window?.hljs || null;

const supportedCodeLanguages = new Map([
  ['python', 'python'],
  ['py', 'python'],
  ['javascript', 'javascript'],
  ['js', 'javascript'],
  ['typescript', 'typescript'],
  ['ts', 'typescript'],
  ['html', 'xml'],
  ['xml', 'xml'],
  ['css', 'css'],
  ['json', 'json']
]);



const MAX_PROMPT_LENGTH = 600;
const MAX_INPUT_HEIGHT = 144;
// Display delay for the Orbit Pulse: if a response event (first chunk,
// completion) arrives within this window, the indicator never becomes
// visible, so fast responses produce no flicker. Inside the 300–500 ms
// range required for the loading experience.
const ORBIT_REVEAL_DELAY_MS = 400;
const getSourceDetails = (source) => {
  if (typeof source?.url !== 'string') return null;
  try {
    const parsedUrl = new URL(source.url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) return null;
    const domain = parsedUrl.hostname.replace(/^www\./i, '');
    const title = typeof source.title === 'string' && source.title.trim() ? source.title.trim() : domain;
    return { href: parsedUrl.href, domain, title };
  } catch {
    return null;
  }
};

export class ChatView {
  constructor({ root, onSend, onRetry, onStop, onConversationChanged }) {
    this.root = root;
    this.onSend = onSend;
    this.onRetry = onRetry || onSend;
    this.onStop = onStop;
    this.onConversationChanged = onConversationChanged;
    this.input = root.querySelector('#prompt');
    this.form = root.querySelector('#generator-form');
    this.searchToggle = root.querySelector('#search-web-toggle');
    this.status = root.querySelector('#status');
    this.messagesPanel = root.querySelector('.messages');
    this.chatStage = root.querySelector('.chat-stage');
    this.shouldFollowMessages = true;
    this.requestId = 0;
    this.activeRequest = null;
    this.streamMetricsEnabled = new URLSearchParams(window.location.search).get('streamMetrics') === '1';
    this.input?.removeAttribute('maxlength');
    this.updateConversationLayout();
    this.bind();
    this.updatePromptState();
  }

  bind() {
    this.input?.addEventListener('input', () => {
      this.input.style.height = 'auto';
      this.input.style.height = `${Math.min(this.input.scrollHeight, MAX_INPUT_HEIGHT)}px`;
      this.updatePromptState();
    });
    this.input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.submit();
      }
    });
    this.form?.addEventListener('submit', (event) => {
      event.preventDefault();
      this.submit();
    });
    this.form?.querySelector('button[type="submit"]')?.addEventListener('click', (event) => {
      if (event.currentTarget.getAttribute('aria-busy') !== 'true') return;
      event.preventDefault();
      this.stopGeneration();
    });
    this.searchToggle?.addEventListener('click', () => {
      const enabled = this.searchToggle.getAttribute('aria-pressed') !== 'true';
      this.searchToggle.setAttribute('aria-pressed', String(enabled));
      this.searchToggle.classList.toggle('active', enabled);
    });
    this.messagesPanel?.addEventListener('click', async (event) => {
      // Memory capture is silent (Phase 4.3 §1): there are no Save / Edit /
      // Dismiss chips under answers any more — management lives in Settings.
      const copyButton = event.target.closest('[data-copy-code], [data-copy-response], [data-retry]');
      if (!copyButton) return;
      if (copyButton.hasAttribute('data-retry')) {
        await this.retryMessage(copyButton.closest('.message-row'));
        return;
      }
      const content = copyButton.hasAttribute('data-copy-response')
        ? copyButton.closest('.message-row')?.dataset.rawResponse || ''
        : copyButton.dataset.copyCode || '';
      try {
        await navigator.clipboard.writeText(content);
        this.showCopyFeedback(copyButton, 'Copied');
      } catch {
        this.showCopyFeedback(copyButton, 'Copy failed');
      }
    });
    this.messagesPanel?.addEventListener('scroll', () => {
      this.shouldFollowMessages = this.isNearBottom();
    }, { passive: true });
  }

  getCurrentPrompt() {
    return String(this.input?.value || '').trim();
  }

  updatePromptState() {
    const prompt = this.getCurrentPrompt();
    const submitButton = this.form?.querySelector('button[type="submit"], button[data-stop-generation]');
    if (submitButton) {
      const generating = submitButton.getAttribute('aria-busy') === 'true';
      submitButton.disabled = !generating && (!prompt || prompt.length > MAX_PROMPT_LENGTH);
    }
  }

  async submit() {
    if (!this.input || !this.form) return;
    const submitButton = this.form.querySelector('button[type="submit"]');
    if (submitButton?.getAttribute('aria-busy') === 'true') return;
    const prompt = this.getCurrentPrompt();
    if (!prompt) {
      this.renderStatus('Write a prompt first so WHYspace can help you.', 'error');
      return;
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      this.renderStatus(`Keep your prompt to ${MAX_PROMPT_LENGTH} characters or fewer.`, 'error');
      this.updatePromptState();
      return;
    }

    const startedAt = performance.now();
    this.setGenerating(true);
    this.form.setAttribute('aria-busy', 'true');
    const requestId = ++this.requestId;
    let streamingRow = null;

    try {
      const searchWeb = this.searchToggle?.getAttribute('aria-pressed') === 'true';
      this.searchToggle?.setAttribute('aria-pressed', 'false');
      this.searchToggle?.classList.remove('active');
      this.renderStatus('', 'idle');
      this.input.value = '';
      this.input.style.height = 'auto';
      this.updatePromptState();
      this.renderMessage('user', prompt);
      streamingRow = this.renderStreamingAssistantRow(startedAt);
      this.activeRequest = { requestId, streamingRow };
      const result = await this.onSend(prompt, {
        searchWeb,
        startedAt,
        onResearchStatus: (status, message) => {
          if (requestId === this.requestId) this.updateOrbitLoading(streamingRow, status, message);
        },
        onChunk: (chunk, fullText) => {
          if (requestId === this.requestId) this.updateStreamingAssistantRow(streamingRow, chunk, fullText);
        }
      });
      if (requestId !== this.requestId) return;
      if (!result.ok) {
        if (result.cancelled) {
          if (streamingRow.dataset.rawResponse?.trim()) {
            this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: [], research: null });
          } else {
            streamingRow.remove();
          }
          this.renderStatus('Generation stopped.', 'idle');
          this.onConversationChanged?.();
          return;
        }
        if (streamingRow.dataset.rawResponse?.trim()) {
          this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: result.sources || [], research: result.research || null });
          this.renderStatus('Response interrupted. You can retry.', 'error');
        } else {
          streamingRow.remove();
          this.renderFailure(prompt, null, result);
        }
        this.onConversationChanged?.();
        return;
      }
      if (result.streaming || streamingRow.dataset.rawResponse) {
        this.finalizeStreamingAssistantRow(streamingRow, result);
      } else {
        streamingRow.remove();
        this.renderMessage('assistant', result.text, { sources: result.sources, research: result.research });
      }
      this.onConversationChanged?.();
      if (result.persistenceWarning) this.renderStatus('This conversation could not be saved on this device.', 'error');
      else this.renderStatus('', 'idle');
    } catch (error) {
      if (requestId !== this.requestId) return;
      if (streamingRow?.dataset.rawResponse?.trim()) {
        this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: [], research: null });
        this.renderStatus('Response interrupted. You can retry.', 'error');
      } else {
        streamingRow?.remove();
        this.renderFailure(prompt, null, { error });
      }
    } finally {
      if (requestId === this.requestId) {
        this.activeRequest = null;
        this.form.removeAttribute('aria-busy');
        this.setGenerating(false);
      }
    }
  }

  setGenerating(generating) {
    const button = this.form?.querySelector('button[type="submit"], button[data-stop-generation]');
    if (!button) return;
    const iconSlot = button.querySelector('[data-send-icon]');
    if (generating) {
      button.type = 'button';
      button.dataset.stopGeneration = '';
      button.setAttribute('aria-busy', 'true');
      button.setAttribute('aria-label', 'Stop generating');
      button.title = 'Stop generating';
      button.disabled = false;
      if (iconSlot) iconSlot.innerHTML = icon('square');
    } else {
      button.type = 'submit';
      delete button.dataset.stopGeneration;
      button.removeAttribute('aria-busy');
      button.setAttribute('aria-label', 'Send message');
      button.removeAttribute('title');
      if (iconSlot) iconSlot.innerHTML = icon('arrow-up');
      this.updatePromptState();
    }
  }

  stopGeneration() {
    const activeRequest = this.activeRequest;
    if (!activeRequest || activeRequest.requestId !== this.requestId) return;
    this.requestId += 1;
    this.onStop?.();
    const row = activeRequest.streamingRow;
    this.clearOrbitPulse(row);
    if (row?.isConnected) {
      if (row.streamFrame) cancelAnimationFrame(row.streamFrame);
      row.streamFrame = 0;
      const partialText = row.streamRawText || row.dataset.rawResponse || '';
      if (partialText.trim()) this.finalizeStreamingAssistantRow(row, { text: partialText, sources: [], research: null });
      else row.remove();
    }
    this.activeRequest = null;
    this.form?.removeAttribute('aria-busy');
    this.setGenerating(false);
    this.renderStatus('Generation stopped.', 'idle');
    this.onConversationChanged?.();
  }

  // --- Orbit Pulse: WHYspace's signature loading identity ---------------
  // Pure DOM + CSS (no dependencies). The pulse lives inside the streaming
  // assistant bubble and is driven exclusively by real request events.

  createOrbitPulse() {
    const pulse = document.createElement('div');
    pulse.className = 'orbit-pulse';
    pulse.dataset.state = 'waiting';
    pulse.dataset.visible = 'false';
    pulse.setAttribute('role', 'status');
    pulse.innerHTML = '<span class="orbit-stage" aria-hidden="true"><span class="orbit-ring orbit-ring-outer"></span><span class="orbit-ring orbit-ring-inner"></span><span class="orbit-core"></span><span class="orbit-particle orbit-particle-outer-a"></span><span class="orbit-particle orbit-particle-outer-b"></span><span class="orbit-particle orbit-particle-inner"></span></span><span class="orbit-label">Waiting for a response…</span>';
    return pulse;
  }

  // Maps real request events onto pulse states — research phase codes from
  // the server (SEARCHING_WEB, REVIEWING_SOURCES, WRITING_ANSWER) and the
  // RESPONSE_PREPARING signal emitted when response headers arrive. Unknown
  // codes keep the current state; no phase is ever invented, and labels only
  // describe operations that are actually happening. Visibility itself is
  // governed solely by the reveal delay, so fast responses never flash.
  updateOrbitLoading(row, status, message) {
    const pulse = row?.orbitPulse;
    if (!pulse || !row.isConnected) return;
    const preparing = status === 'RESPONSE_PREPARING' || status === 'WRITING_ANSWER';
    const processing = status === 'SEARCHING_WEB' || status === 'REVIEWING_SOURCES';
    const nextState = preparing ? 'preparing' : processing ? 'thinking' : 'waiting';
    if (pulse.dataset.state !== nextState) pulse.dataset.state = nextState;
    const label = pulse.querySelector('.orbit-label');
    const nextLabel = preparing ? 'Preparing a response…' : (message || 'Waiting for a response…');
    if (label && label.textContent !== nextLabel) label.textContent = nextLabel;
  }

  clearOrbitPulse(row) {
    if (!row) return;
    if (row.orbitRevealTimer) {
      window.clearTimeout(row.orbitRevealTimer);
      row.orbitRevealTimer = 0;
    }
    if (row.orbitPulse) {
      row.orbitPulse.remove();
      row.orbitPulse = null;
    }
  }

  // Small activity dot appended to the streamed response while text is
  // still arriving (state D). It disappears with the rendered content on
  // completion, error, or cancellation.
  appendOrbitCursor(bubble) {
    const cursor = document.createElement('span');
    cursor.className = 'orbit-cursor';
    cursor.setAttribute('aria-hidden', 'true');
    (bubble.lastElementChild || bubble).appendChild(cursor);
  }

  renderStreamingAssistantRow(startedAt = performance.now()) {
    const row = document.createElement('div');
    row.className = 'message-row assistant streaming-row';
    row.setAttribute('aria-live', 'polite');
    row.dataset.rawResponse = '';
    row.streamRawText = '';
    row.streamFrame = 0;
    row.orbitRevealTimer = 0;
    row.streamMetrics = {
      startedAt,
      firstChunkAt: null,
      firstRenderAt: null,
      lastChunkAt: null,
      chunkCount: 0,
      frameCount: 0,
      renderWorkMs: 0,
      renderLagTotalMs: 0,
      renderLagMaxMs: 0
    };
    row.insertAdjacentHTML('afterbegin', '<div class="assistant-identity"><img class="brand-logo assistant-logo" src="assets/images/whyspace-logo.png" alt="" /><span>WHYspace</span></div>');
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble rich-message';
    // The pulse reserves its space from the start (stable layout) but stays
    // at opacity 0 until the reveal delay elapses — a fast response removes
    // it before it ever becomes visible.
    row.orbitPulse = this.createOrbitPulse();
    bubble.appendChild(row.orbitPulse);
    row.appendChild(bubble);
    this.messagesPanel?.appendChild(row);
    this.updateConversationLayout();
    row.orbitRevealTimer = window.setTimeout(() => {
      row.orbitRevealTimer = 0;
      if (row.isConnected && row.orbitPulse) row.orbitPulse.dataset.visible = 'true';
    }, ORBIT_REVEAL_DELAY_MS);
    if (this.shouldFollowMessages) this.scrollToLatest(row);
    return row;
  }

  updateStreamingAssistantRow(row, chunk, fullText) {
    if (!row || !row.isConnected) return;
    // First data arrived: the waiting pulse must never appear, even if the
    // reveal delay has not elapsed yet.
    if (row.orbitRevealTimer) {
      window.clearTimeout(row.orbitRevealTimer);
      row.orbitRevealTimer = 0;
    }
    const metrics = row.streamMetrics;
    const chunkText = typeof chunk === 'string' ? chunk : '';
    const delta = typeof fullText === 'string' && fullText.startsWith(row.streamRawText)
      ? fullText.slice(row.streamRawText.length)
      : chunkText;
    row.streamRawText = typeof fullText === 'string' ? fullText : `${row.streamRawText}${delta}`;
    metrics.chunkCount += 1;
    metrics.firstChunkAt ??= performance.now();
    metrics.lastChunkAt = performance.now();
    if (row.streamFrame) return;

    row.streamFrame = requestAnimationFrame(() => {
      row.streamFrame = 0;
      if (!row.isConnected) return;
      const frameStartedAt = performance.now();
      const receivedAt = metrics.lastChunkAt;
      this.clearOrbitPulse(row);
      const bubble = row.querySelector('.message-bubble');
      if (bubble) {
        bubble.innerHTML = this.renderMarkdown(row.streamRawText);
        // State D: subtle activity dot at the end of the streamed text
        // while generation is still active.
        this.appendOrbitCursor(bubble);
        // One-shot fade-in for the pulse → text transition; the class is
        // never toggled back, so per-chunk re-renders do not restart it.
        row.classList.add('streaming-started');
      }
      row.dataset.rawResponse = row.streamRawText;
      const renderedAt = performance.now();
      metrics.firstRenderAt ??= renderedAt;
      metrics.frameCount += 1;
      metrics.renderWorkMs += renderedAt - frameStartedAt;
      const renderLag = renderedAt - receivedAt;
      metrics.renderLagTotalMs += renderLag;
      metrics.renderLagMaxMs = Math.max(metrics.renderLagMaxMs, renderLag);
      if (this.shouldFollowMessages && this.messagesPanel) {
        this.messagesPanel.scrollTop = this.messagesPanel.scrollHeight;
      }
    });
  }

  finalizeStreamingAssistantRow(row, result = {}) {
    if (!row || !row.isConnected) return;
    // Generation finished (success, error, or interruption): stop every
    // loading indicator before the final content renders.
    this.clearOrbitPulse(row);
    const bubble = row.querySelector('.message-bubble');
    if (row.streamFrame) cancelAnimationFrame(row.streamFrame);
    row.streamFrame = 0;
    const finalText = typeof result.text === 'string' ? result.text : row.streamRawText || row.dataset.rawResponse || '';
    row.dataset.rawResponse = finalText;
    row.streamRawText = finalText;
    if (bubble) {
      bubble.innerHTML = this.renderMarkdown(finalText, result.sources || []);
    }
    row.classList.remove('streaming-row');
    row.classList.add('streamed');
    if (!row.querySelector('[data-copy-response]')) {
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'message-action';
      copyButton.dataset.copyResponse = '';
      copyButton.setAttribute('aria-label', 'Copy WHYspace response');
      copyButton.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('copy')}</span><span class="action-label">Copy</span>`;
      row.appendChild(copyButton);
    }
    this.renderResearchDetails(row, result.sources, result.research);
    this.updateConversationLayout();
    if (this.shouldFollowMessages) this.scrollToLatest(row);
    if (this.streamMetricsEnabled) {
      const metrics = row.streamMetrics;
      const completedAt = performance.now();
      const wordCount = (finalText.trim().match(/\S+/g) || []).length;
      const modelGenerationSeconds = Number.isFinite(result.metrics?.generationMs) ? result.metrics.generationMs / 1000 : null;
      console.debug('[WHYspace stream metrics]', {
        ...result.metrics,
        modelTokensPerSecond: Number.isFinite(result.metrics?.outputTokens) && modelGenerationSeconds > 0
          ? result.metrics.outputTokens / modelGenerationSeconds
          : null,
        modelWordsPerSecond: modelGenerationSeconds > 0 ? wordCount / modelGenerationSeconds : null,
        frontendFirstChunkMs: metrics.firstChunkAt === null ? null : metrics.firstChunkAt - metrics.startedAt,
        frontendFirstRenderMs: metrics.firstRenderAt === null ? null : metrics.firstRenderAt - metrics.startedAt,
        frontendRenderLagAverageMs: metrics.frameCount ? metrics.renderLagTotalMs / metrics.frameCount : null,
        frontendRenderLagMaxMs: metrics.renderLagMaxMs,
        frontendRenderWorkMs: metrics.renderWorkMs,
        frontendChunkCount: metrics.chunkCount,
        frontendFrameUpdates: metrics.frameCount,
        frontendWordsPerSecond: metrics.firstRenderAt === null ? null : wordCount / Math.max((completedAt - metrics.firstRenderAt) / 1000, 0.001)
      });
    }
  }

  renderStatus(message, type) {
    if (!this.status) return;
    this.status.textContent = message;
    this.status.dataset.state = type;
  }

  renderMessage(role, content, { scroll = true, sources = [], research = null } = {}) {
    const panel = document.createElement('div');
    panel.className = `message-row ${role}`;
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    if (role === 'assistant') {
      panel.insertAdjacentHTML('afterbegin', '<div class="assistant-identity"><img class="brand-logo assistant-logo" src="assets/images/whyspace-logo.png" alt="" /><span>WHYspace</span></div>');
      bubble.classList.add('rich-message');
      bubble.innerHTML = this.renderMarkdown(content, sources);
      panel.dataset.rawResponse = content;
    } else {
      bubble.textContent = content;
    }
    panel.appendChild(bubble);
    if (role === 'assistant') {
      this.renderResearchDetails(panel, sources, research);
      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'message-action';
      copyButton.dataset.copyResponse = '';
      copyButton.setAttribute('aria-label', 'Copy WHYspace response');
      copyButton.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('copy')}</span><span class="action-label">Copy</span>`;
      panel.appendChild(copyButton);
    }
    this.messagesPanel?.appendChild(panel);
    this.updateConversationLayout();
    if (scroll && (role === 'user' || this.shouldFollowMessages)) {
      this.scrollToLatest(role === 'user' ? panel : null);
      this.shouldFollowMessages = true;
    }
  }

  renderResearchDetails(container, sources = [], research = null) {
    if (!research?.attempted) return;
    const usableSources = (Array.isArray(sources) ? sources : [])
      .map((source) => ({ source, details: getSourceDetails(source) }))
      .filter(({ details }) => details);

    if (research.available && usableSources.length) {
      const researchLabel = document.createElement('div');
      researchLabel.className = 'research-label';
      researchLabel.textContent = 'Web research · excerpts';
      container.appendChild(researchLabel);

      const sourceList = document.createElement('section');
      sourceList.className = 'source-list';
      sourceList.setAttribute('aria-label', 'Sources');
      const sourceHeading = document.createElement('h3');
      sourceHeading.textContent = 'Sources';
      sourceList.appendChild(sourceHeading);
      usableSources.forEach(({ source, details }) => {
        const link = document.createElement('a');
        link.className = 'source-link';
        link.href = details.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = details.title;
        const publisher = typeof source.publisher === 'string' && source.publisher.trim() !== details.domain
          ? source.publisher.trim()
          : null;
        const detailsLine = document.createElement('span');
        detailsLine.textContent = [details.domain, publisher, source.publishedAt ? `Published ${source.publishedAt}` : null, source.snippet].filter(Boolean).join(' · ');
        link.appendChild(detailsLine);
        sourceList.appendChild(link);
      });
      const retrievedAt = research.retrievedAt ? new Date(research.retrievedAt) : null;
      if (retrievedAt && !Number.isNaN(retrievedAt.valueOf())) {
        const retrieval = document.createElement('p');
        retrieval.className = 'source-retrieval-date';
        retrieval.textContent = `Retrieved ${retrievedAt.toLocaleString()}`;
        sourceList.appendChild(retrieval);
      }
      container.appendChild(sourceList);
      return;
    }

    const researchNotice = document.createElement('div');
    researchNotice.className = 'research-notice';
    researchNotice.textContent = research.error
      ? `Live web search was unavailable: ${research.error}`
      : usableSources.length === 0 && Array.isArray(sources) && sources.length > 0
        ? 'Sources were returned without usable links, so they could not be cited.'
        : 'No relevant web results were returned. This answer was not verified against live sources.';
    container.appendChild(researchNotice);
  }

  isNearBottom() {
    if (!this.messagesPanel) return true;
    return this.messagesPanel.scrollHeight - this.messagesPanel.clientHeight - this.messagesPanel.scrollTop < 100;
  }

  scrollToLatest(target = null) {
    if (!this.messagesPanel) return;
    if (target) target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    else this.messagesPanel.scrollTo({ top: this.messagesPanel.scrollHeight, behavior: 'smooth' });
  }

  showCopyFeedback(button, message) {
    const label = button.querySelector('.action-label');
    const originalText = label ? label.textContent : button.textContent;
    if (label) label.textContent = message;
    else button.textContent = message;
    button.disabled = true;
    window.setTimeout(() => {
      if (!button.isConnected) return;
      if (label) label.textContent = originalText;
      else button.textContent = originalText;
      button.disabled = false;
    }, 1400);
  }

  renderFailure(prompt, row = null, result = null) {
    if (!this.messagesPanel) return;
    const errorRow = row || document.createElement('div');
    errorRow.className = 'message-row assistant error-row';
    errorRow.replaceChildren();
    errorRow.insertAdjacentHTML('afterbegin', `<div class="assistant-identity"><span class="assistant-spark" aria-hidden="true">${icon('sparkles')}</span><span>WHYspace</span></div>`);
    const errorMessage = document.createElement('div');
    errorMessage.className = 'message-bubble error-message';
    // One copy decision for the whole failure: the shared planner maps the
    // error's provenance (status/code/category) to safe, user-facing wording,
    // so neither the inline row nor the dialog can leak backend text. The
    // backend text goes in `serverMessage` (untrusted, never echoed here),
    // never in `message` (caller-authored copy). The provider that failed
    // picks the context: each provider gets ITS OWN notification copy
    // (Gemini errors say Gemini and name GEMINI_API_KEY, Groq errors name
    // GROQ_API_KEY); an unknown id falls back to the local-AI context, never
    // to a cloud one.
    const aiContext = notificationContextFor(result?.providerId);
    const plan = planNotification({
      serverMessage: result?.error,
      code: result?.code,
      category: result?.category,
      status: result?.status,
      retryAfter: result?.retryAfter,
      context: aiContext,
      serverMessageUsable: false
    });
    errorMessage.textContent = result?.persistenceWarning
      ? 'Your message could not be saved on this device. Check available storage, then retry.'
      : result?.code === 'SEARCH_PROVIDER_UNAVAILABLE'
        ? 'Live web search is temporarily unavailable. No current web-verified answer was generated.'
        : plan.model?.message || result?.error || 'WHYspace could not finish that response. Your message is saved here; you can retry.';
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'message-action retry-action';
    retryButton.dataset.retry = '';
    retryButton.setAttribute('aria-label', 'Retry response');
    retryButton.innerHTML = `<span class="chip-icon" aria-hidden="true">${icon('rotate-ccw')}</span><span class="action-label">Retry</span>`;
    errorRow.retryPrompt = prompt;
    errorRow.append(errorMessage, retryButton);
    if (!row) this.messagesPanel.appendChild(errorRow);
    this.renderStatus('Response unavailable. Your message is ready to retry.', 'error');

    // The row above is the conversation's persistent state (which message
    // failed, where to retry). The significant failure itself is announced
    // once through the shared notification system: connection/provider/
    // server failures open the dialog with a working "Try again"; guards,
    // cancellations, and degraded features (web search unavailable) stay
    // inline only — see planNotification() in notifications.js.
    notifyError(
      { message: result?.error, code: result?.code, category: result?.category, status: result?.status },
      {
        context: aiContext,
        serverMessageUsable: false,
        retry: () => this.retryMessage(errorRow),
        inline: () => {} // the inline row and status line already carry it
      }
    );

    this.updateConversationLayout();
    if (this.shouldFollowMessages) this.scrollToLatest();
  }

  async retryMessage(row) {
    if (!row?.retryPrompt || this.form?.getAttribute('aria-busy') === 'true') return;
    const prompt = row.retryPrompt;
    const retryButton = row.querySelector('[data-retry]');
    const requestId = ++this.requestId;
    let streamingRow = null;
    try {
      retryButton.disabled = true;
      this.form?.setAttribute('aria-busy', 'true');
      this.setGenerating(true);
      this.renderStatus('', 'idle');
      const startedAt = performance.now();
      streamingRow = this.renderStreamingAssistantRow(startedAt);
      this.activeRequest = { requestId, streamingRow };
      const result = await this.onRetry(prompt, {
        startedAt,
        onResearchStatus: (status, message) => {
          if (requestId === this.requestId) this.updateOrbitLoading(streamingRow, status, message);
        },
        onChunk: (chunk, fullText) => {
          if (requestId === this.requestId) this.updateStreamingAssistantRow(streamingRow, chunk, fullText);
        }
      });
      if (requestId !== this.requestId) return;
      if (!result.ok) {
        if (result.cancelled) {
          if (streamingRow.dataset.rawResponse?.trim()) {
            this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: [], research: null });
          } else {
            streamingRow.remove();
          }
          this.renderStatus('Generation stopped.', 'idle');
          return;
        }
        if (streamingRow.dataset.rawResponse?.trim()) {
          this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: result.sources || [], research: result.research || null });
          this.renderStatus('Response interrupted. You can retry.', 'error');
        } else {
          streamingRow.remove();
          this.renderFailure(prompt, row, result);
        }
        return;
      }
      if (result.streaming || streamingRow.dataset.rawResponse) {
        this.finalizeStreamingAssistantRow(streamingRow, result);
      } else {
        streamingRow.remove();
        this.renderMessage('assistant', result.text, { sources: result.sources, research: result.research });
      }
      row.remove();
      this.onConversationChanged?.();
      if (result.persistenceWarning) this.renderStatus('This conversation could not be saved on this device.', 'error');
      else this.renderStatus('', 'idle');
    } catch (error) {
      if (requestId !== this.requestId) return;
      if (streamingRow?.dataset.rawResponse?.trim()) {
        this.finalizeStreamingAssistantRow(streamingRow, { text: streamingRow.dataset.rawResponse, sources: [], research: null });
        this.renderStatus('Response interrupted. You can retry.', 'error');
      } else {
        streamingRow?.remove();
        this.renderFailure(prompt, row, { error });
      }
    } finally {
      if (requestId === this.requestId && this.form?.getAttribute('aria-busy') === 'true') {
        this.activeRequest = null;
        this.form.removeAttribute('aria-busy');
        this.setGenerating(false);
      }
    }
  }

  updateConversationLayout() {
    const hasMessages = Boolean(this.messagesPanel?.querySelector('.message-row:not(.initial)'));
    if (this.chatStage) {
      this.chatStage.dataset.conversationState = hasMessages ? 'active' : 'empty';
      this.chatStage.querySelector('.welcome-intro')?.setAttribute('aria-hidden', String(hasMessages));
    }
  }

  renderMarkdown(markdown, sources = []) {
    const escapeHtml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#039;');
    const renderMath = (tex, displayMode) => katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      output: 'htmlAndMathml'
    });
    const renderCode = (code, language) => {
      const normalizedLanguage = supportedCodeLanguages.get(language.toLowerCase());
      if (!hljs) {
        let highlighted = escapeHtml(code);
        highlighted = highlighted.replace(/(&quot;[^&]*?&quot;|'[^']*?')/g, '<span class="hljs-string">$1</span>');
        highlighted = highlighted.replace(/(#[^\n]*)/g, '<span class="hljs-comment">$1</span>');
        highlighted = highlighted.replace(/\bdef\s+([A-Za-z_$][\w$]*)/g, 'def <span class="hljs-title function_">$1</span>');
        highlighted = highlighted.replace(/\b(return|const|let|function|class)\b/g, '<span class="hljs-keyword">$1</span>');
        return highlighted.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="hljs-number">$1</span>');
      }
      try {
        if (normalizedLanguage) return hljs.highlight(code, { language: normalizedLanguage, ignoreIllegals: true }).value;
        if (!language) return hljs.highlightAuto(code, [...new Set(supportedCodeLanguages.values())]).value;
      } catch {
        return escapeHtml(code);
      }
      return escapeHtml(code);
    };
    const safeInline = (value) => {
      const tokens = [];
      const protect = (html) => {
        const token = `WHYSPACETOKEN${tokens.length}END`;
        tokens.push(html);
        return token;
      };
      const withMath = String(value)
        // \[...\] display math
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => protect(renderMath(tex, true)))
        // \(...\) inline math
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => protect(renderMath(tex, false)))
        // $$...$$ display math (must come before single-dollar)
        .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => protect(renderMath(tex, true)))
        // $...$ inline math — guard against currency like $5, $10.50, $USD
        .replace(/\$(?![\d\s,])([^$\n]{1,200}?)(?<![\d\s,])\$/g, (full, tex) => {
          // Reject if the inner content looks like a plain number/currency
          if (/^[\d.,\s%]+$/.test(tex)) return full;
          return protect(renderMath(tex, false));
        });
      let content = escapeHtml(withMath)
        .replace(/`([^`]+)`/g, (_, code) => protect(`<code>${code}</code>`))
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => protect(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`))
        .replace(/https?:\/\/[^\s<]+/g, (rawUrl) => {
          const trailing = rawUrl.match(/[.,!?;:)\]]+$/)?.[0] || '';
          const url = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
          return `${protect(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)}${trailing}`;
        })
        .replace(/\[(\d+)\]/g, (match, number) => {
        const source = sources[Number(number) - 1];
        const sourceDetails = getSourceDetails(source);
        if (!sourceDetails) return match;
        return protect(`<a class="inline-citation" href="${escapeHtml(sourceDetails.href)}" target="_blank" rel="noopener noreferrer" aria-label="Source ${number}: ${escapeHtml(sourceDetails.title)}">[${number}]</a>`);
        })
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_]+)__/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
        .replace(/_([^_]+)_/g, '<em>$1</em>');
      return content.replace(/WHYSPACETOKEN(\d+)END/g, (_, index) => tokens[Number(index)]);
    };
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const output = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (/^\s*```/.test(line)) {
        const language = line.replace(/^\s*```/, '').trim();
        const code = [];
        index += 1;
        while (index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index++]);
        const normalizedLanguage = supportedCodeLanguages.get(language.toLowerCase());
        const label = language ? `<span class="code-language">${escapeHtml(language)}</span>` : '<span class="code-language">Code</span>';
        const languageClass = normalizedLanguage ? ` language-${normalizedLanguage}` : '';
        output.push(`<div class="code-block"><div class="code-toolbar">${label}<button type="button" class="copy-code" data-copy-code="${escapeHtml(code.join('\n'))}" aria-label="Copy code"><span class="chip-icon" aria-hidden="true">${icon('copy')}</span><span class="action-label">Copy</span></button></div><pre><code class="hljs${languageClass}">${renderCode(code.join('\n'), language)}</code></pre></div>`);
        index += 1;
        continue;
      }
      // $$...$$ display math block (multi-line)
      if (/^\s*\$\$/.test(line)) {
        const firstLineContent = line.replace(/^\s*\$\$/, '');
        const inlineClose = firstLineContent.indexOf('$$');
        if (inlineClose >= 0) {
          // Single-line: $$tex$$
          output.push(`<div class="math-display">${renderMath(firstLineContent.slice(0, inlineClose), true)}</div>`);
          index += 1;
          continue;
        }
        const displayLines = [firstLineContent];
        let closeIndex = -1;
        while (closeIndex < 0 && index + displayLines.length < lines.length) {
          const nextLine = lines[index + displayLines.length];
          closeIndex = nextLine.indexOf('$$');
          if (closeIndex >= 0) {
            displayLines.push(nextLine.slice(0, closeIndex));
          } else {
            displayLines.push(nextLine);
          }
        }
        output.push(`<div class="math-display">${renderMath(displayLines.join('\n'), true)}</div>`);
        index += displayLines.length;
        continue;
      }
      // \[...\] display math block (multi-line)
      if (/^\s*\\\[/.test(line)) {
        const displayLines = [line.replace(/^\s*\\\[/, '')];
        let closeIndex = line.indexOf('\\]');
        while (closeIndex < 0 && index + displayLines.length < lines.length) {
          displayLines.push(lines[index + displayLines.length]);
          closeIndex = displayLines[displayLines.length - 1].indexOf('\\]');
        }
        if (closeIndex >= 0) {
          displayLines[displayLines.length - 1] = displayLines[displayLines.length - 1].slice(0, closeIndex);
          output.push(`<div class="math-display">${renderMath(displayLines.join('\n'), true)}</div>`);
          index += displayLines.length;
          continue;
        }
      }
      const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) output.push(`<h${heading[1].length}>${safeInline(heading[2])}</h${heading[1].length}>`);
      else if (index + 1 < lines.length && line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1])) {
        const splitTableRow = (tableLine) => tableLine.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
        const headers = splitTableRow(line);
        const alignment = splitTableRow(lines[index + 1]).map((cell) => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : 'left');
        const tableRows = [];
        index += 2;
        while (index < lines.length && lines[index].trim() && lines[index].includes('|')) tableRows.push(splitTableRow(lines[index++]));
        const headerCells = headers.map((cell, cellIndex) => `<th scope="col" class="align-${alignment[cellIndex] || 'left'}">${safeInline(cell)}</th>`).join('');
        const bodyRows = tableRows.map((tableRow) => `<tr>${headers.map((_, cellIndex) => `<td class="align-${alignment[cellIndex] || 'left'}">${safeInline(tableRow[cellIndex] || '')}</td>`).join('')}</tr>`).join('');
        output.push(`<div class="markdown-table-wrap" role="region" aria-label="Response table" tabindex="0"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`);
        continue;
      }
      else if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) quote.push(`<p>${safeInline(lines[index++].replace(/^\s*>\s?/, ''))}</p>`);
        output.push(`<blockquote>${quote.join('')}</blockquote>`);
        continue;
      } else if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) items.push(`<li>${safeInline(lines[index++].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        output.push(`<ul>${items.join('')}</ul>`);
        continue;
      } else if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (index < lines.length && /^\s*\d+\.\s+/.test(lines[index])) items.push(`<li>${safeInline(lines[index++].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        output.push(`<ol>${items.join('')}</ol>`);
        continue;
      } else if (line.trim()) {
        const paragraph = [line.trim()];
        index += 1;
        while (index < lines.length && lines[index].trim()) {
          const nextLine = lines[index];
          const startsBlock = /^\s*(?:#{1,6}\s|```|>|[-*+]\s+|\d+\.\s+)/.test(nextLine);
          const startsTable = nextLine.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1] || '');
          if (startsBlock || startsTable) break;
          paragraph.push(nextLine.trim());
          index += 1;
        }
        output.push(`<p>${safeInline(paragraph.join(' '))}</p>`);
        continue;
      }
      index += 1;
    }
    return output.join('') || '<p class="empty-response">WHYspace returned an empty response.</p>';
  }

  focusInput() {
    if (!this.input) return;
    this.input.focus();
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(this.input.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  }

  reset() {
    this.requestId += 1;
    this.shouldFollowMessages = true;
    this.messagesPanel?.querySelectorAll('.message-row:not(.initial)').forEach((message) => message.remove());
    this.updateConversationLayout();
    if (this.input) {
      this.input.value = '';
      this.input.style.height = 'auto';
    }
    this.form?.removeAttribute('aria-busy');
    this.searchToggle?.setAttribute('aria-pressed', 'false');
    this.searchToggle?.classList.remove('active');
    this.form?.querySelector('button[type="submit"]')?.removeAttribute('aria-busy');
    this.renderStatus('Ready when you are.', 'idle');
    this.updatePromptState();
  }

  loadMessages(messages) {
    this.shouldFollowMessages = true;
    this.messagesPanel?.querySelectorAll('.message-row:not(.initial)').forEach((message) => message.remove());
    messages.forEach(({ role, content, sources, research }) => this.renderMessage(role, content, { scroll: false, sources, research }));
    if (messages.length) this.messagesPanel?.scrollTo({ top: this.messagesPanel.scrollHeight });
    this.updateConversationLayout();
  }
}
