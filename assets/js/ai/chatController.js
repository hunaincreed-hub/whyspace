import { CATEGORY } from '../ui/notifications.js';
import { encodeConversationSelection } from './modelSelection.js';

export class ChatController {
  constructor({ modelProvider, storageKey = 'whyspace-conversations', dataEndpoint = '/api/data/conversations' }) {
    this.modelProvider = modelProvider;
    this.storageKey = storageKey;
    this.dataEndpoint = dataEndpoint;
    this.conversations = this.loadConversations();
    this.currentConversation = this.createConversation();
    this.requests = new Map();
    this.lastLoadError = null;
  }

  createConversation() {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      title: 'New conversation',
      createdAt: now,
      updatedAt: now,
      // Which model THIS conversation was started with (`provider|model`).
      // The selector restores it when the conversation is reopened; a bare
      // legacy name decodes to "no preference" and never guesses a provider.
      model: encodeConversationSelection({
        provider: this.modelProvider.provider,
        model: this.modelProvider.model
      }),
      messages: []
    };
  }

  loadConversations() {
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey) || '[]');
      return Array.isArray(saved) ? saved.filter((conversation) => conversation?.id && Array.isArray(conversation.messages)) : [];
    } catch {
      return [];
    }
  }

  async setOwner(ownerKey) {
    this.requests.forEach(({ controller }) => controller.abort());
    this.requests.clear();
    this.storageKey = `whyspace-conversations:${String(ownerKey || 'guest')}`;
    this.conversations = this.loadConversations();
    this.currentConversation = this.createConversation();
    try {
      const response = await fetch(this.dataEndpoint, { credentials: 'same-origin' });
      if (!response.ok) {
        // Provenance for the shared notification system (see notifications.js):
        // the view decides how a failed load is presented.
        this.lastLoadError = { status: response.status };
        return false;
      }
      const payload = await response.json();
      this.conversations = Array.isArray(payload?.conversations) ? payload.conversations : [];
      this.persist();
      this.lastLoadError = null;
      return true;
    } catch {
      this.lastLoadError = { kind: 'network' };
      return false;
    }
  }

  persist() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.conversations.slice(-30)));
      return true;
    } catch {
      return false;
    }
  }

  syncConversation(conversation) {
    return fetch(this.dataEndpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(conversation)
    }).catch(() => undefined);
  }

  get history() {
    return this.currentConversation.messages;
  }

  startNewConversation() {
    if (this.currentConversation.messages.length) this.saveCurrentConversation();
    this.currentConversation = this.createConversation();
    return this.currentConversation;
  }

  saveCurrentConversation(conversation = this.currentConversation) {
    if (!conversation.messages.length) return true;
    const existingIndex = this.conversations.findIndex(({ id }) => id === conversation.id);
    if (existingIndex >= 0) this.conversations[existingIndex] = conversation;
    else this.conversations.push(conversation);
    const saved = this.persist();
    void this.syncConversation(conversation);
    return saved;
  }

  deleteConversation(conversationId) {
    this.requests.get(conversationId)?.controller.abort();
    this.requests.delete(conversationId);
    this.conversations = this.conversations.filter(({ id }) => id !== conversationId);
    if (this.currentConversation.id === conversationId) {
      this.currentConversation = this.createConversation();
    }
    this.persist();
    void fetch(`${this.dataEndpoint}/${encodeURIComponent(conversationId)}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => undefined);
    return this.currentConversation;
  }

  deleteAllConversations() {
    this.requests.forEach(({ controller }) => controller.abort());
    this.requests.clear();
    this.conversations = [];
    this.currentConversation = this.createConversation();
    this.persist();
    void fetch(this.dataEndpoint, { method: 'DELETE', credentials: 'same-origin' }).catch(() => undefined);
    return this.currentConversation;
  }

  stopGenerating(conversationId = this.currentConversation.id) {
    const request = this.requests.get(conversationId);
    if (!request) return false;
    request.stopped = true;
    request.controller.abort();
    this.requests.delete(conversationId);
    if (request.streamingAssistant) {
      request.streamingAssistant.streaming = false;
      request.conversation.updatedAt = new Date().toISOString();
      this.saveCurrentConversation(request.conversation);
    }
    return true;
  }

  async sendMessage(prompt, { searchWeb = false, onResearchStatus, onChunk, startedAt } = {}) {
    const trimmed = String(prompt || '').trim();
    if (!trimmed) {
      return { ok: false, category: CATEGORY.NONE, error: 'Please enter a prompt so WHYspace can help you.' };
    }

    const conversation = this.currentConversation;
    if (this.requests.has(conversation.id)) return { ok: false, category: CATEGORY.NONE, error: 'WHYspace is still responding to your last message.' };

    conversation.messages.push({ role: 'user', content: trimmed, searchWeb });
    if (conversation.title === 'New conversation') {
      conversation.title = trimmed.slice(0, 46) + (trimmed.length > 46 ? '…' : '');
    }
    conversation.updatedAt = new Date().toISOString();
    const persisted = this.saveCurrentConversation(conversation);
    return this.requestResponse(conversation, !persisted, searchWeb, onResearchStatus, onChunk, startedAt);
  }

  async retryLastMessage(prompt, { onResearchStatus, onChunk, startedAt } = {}) {
    const conversation = this.currentConversation;
    const lastMessage = conversation.messages.at(-1);
    if (lastMessage?.role !== 'user' || (prompt && lastMessage.content !== prompt)) {
      return { ok: false, category: CATEGORY.NONE, error: 'There is no unanswered message to retry.' };
    }
    if (this.requests.has(conversation.id)) return { ok: false, category: CATEGORY.NONE, error: 'WHYspace is still responding to your last message.' };
    return this.requestResponse(conversation, false, Boolean(lastMessage.searchWeb), onResearchStatus, onChunk, startedAt);
  }

  async requestResponse(conversation, persistenceWarning, searchWeb = false, onResearchStatus, onChunk, startedAt) {
    const request = { controller: new AbortController(), conversation, streamingAssistant: null, stopped: false };
    const { controller } = request;
    this.requests.set(conversation.id, request);
    let streamingAssistant = null;
    let lastStreamingPersistAt = 0;
    const updateStreamingAssistant = (chunk, fullText) => {
      if (controller.signal.aborted || this.requests.get(conversation.id) !== request) return;
      if (!streamingAssistant) {
        streamingAssistant = { role: 'assistant', content: '', streaming: true, sources: [], research: null };
        conversation.messages.push(streamingAssistant);
        request.streamingAssistant = streamingAssistant;
      }
      const nextText = typeof fullText === 'string' ? fullText : `${streamingAssistant.content || ''}${chunk || ''}`;
      streamingAssistant.content = nextText;
      streamingAssistant.streaming = true;
      conversation.updatedAt = new Date().toISOString();
      const now = Date.now();
      if (now - lastStreamingPersistAt >= 1000) {
        this.saveCurrentConversation(conversation);
        lastStreamingPersistAt = now;
      }
      onChunk?.(chunk, nextText);
    };

    try {
      // Per-conversation memory: record the provider/model that will answer
      // THIS message, so reopening the conversation restores the same pair.
      conversation.model = encodeConversationSelection({
        provider: this.modelProvider.provider,
        model: this.modelProvider.model
      });
      const result = await this.modelProvider.generateResponse(conversation.messages, {
        signal: controller.signal,
        searchWeb,
        startedAt,
        onResearchStatus,
        onChunk: onChunk ? updateStreamingAssistant : undefined
      });
      if (request.stopped) {
        return { ok: false, cancelled: true, partialText: streamingAssistant?.content || '', persistenceWarning };
      }
      if (this.requests.get(conversation.id) !== request) {
        return { ok: false, category: CATEGORY.NONE, error: 'This conversation is no longer available.' };
      }

      if (!result?.ok) {
        const partialText = streamingAssistant?.content?.trim();
        if (!partialText) {
          if (streamingAssistant) conversation.messages.pop();
          return { ok: false, error: result?.error || 'Unable to generate a response right now.', category: result?.category, code: result?.code, status: result?.status, retryAfter: result?.retryAfter, providerId: this.modelProvider.provider, persistenceWarning };
        }
        streamingAssistant.streaming = false;
        conversation.updatedAt = new Date().toISOString();
        this.saveCurrentConversation(conversation);
        return { ok: false, error: result?.error || 'WHYspace stopped before finishing this response.', category: result?.category, code: result?.code, status: result?.status, retryAfter: result?.retryAfter, providerId: this.modelProvider.provider, persistenceWarning, partialText };
      }

      if (typeof result.text !== 'string' || !result.text.trim()) {
        if (streamingAssistant) conversation.messages.pop();
        return { ok: false, error: 'The AI returned an empty response.', providerId: this.modelProvider.provider, persistenceWarning };
      }

      if (streamingAssistant) {
        streamingAssistant.content = result.text;
        streamingAssistant.sources = Array.isArray(result?.sources) ? result.sources : streamingAssistant.sources || [];
        streamingAssistant.research = result?.research || streamingAssistant.research || null;
        streamingAssistant.streaming = false;
        conversation.updatedAt = new Date().toISOString();
        this.saveCurrentConversation(conversation);
      } else {
        conversation.messages.push({ role: 'assistant', content: result.text, sources: result.sources || [], research: result.research || null });
        conversation.updatedAt = new Date().toISOString();
        this.saveCurrentConversation(conversation);
      }

      const saved = this.saveCurrentConversation(conversation);
      return {
        ok: true,
        text: result.text,
        model: result.model,
        providerId: this.modelProvider.provider,
        streaming: result.streaming,
        metrics: result.metrics || null,
        sources: result.sources || [],
        research: result.research || null,
        persistenceWarning: persistenceWarning || !saved
      };
    } catch {
      if (request.stopped) {
        return { ok: false, cancelled: true, partialText: streamingAssistant?.content || '', persistenceWarning };
      }
      if (streamingAssistant && streamingAssistant.content?.trim()) {
        streamingAssistant.streaming = false;
        conversation.updatedAt = new Date().toISOString();
        this.saveCurrentConversation(conversation);
        return { ok: false, error: 'WHYspace stopped before finishing this response.', providerId: this.modelProvider.provider, persistenceWarning, partialText: streamingAssistant.content };
      }
      if (streamingAssistant) conversation.messages.pop();
      return { ok: false, error: 'Unable to generate a response right now.', providerId: this.modelProvider.provider, persistenceWarning };
    } finally {
      if (this.requests.get(conversation.id) === request) this.requests.delete(conversation.id);
    }
  }
}
