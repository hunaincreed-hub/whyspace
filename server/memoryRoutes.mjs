// Memory routes (Phase 4.2 + 4.3 remediation) — mounted by server.mjs at
// /api/memory. Dependencies are injected so tests can mount the same router
// with a fake owner resolver, a fresh store and a stub summary service.
//
// Surfaces the long-term memory management API:
//   GET    /approved                  — stored facts for THIS owner
//   PATCH  /approved/:id              — edit a stored fact (settings UI)
//   DELETE /approved/:id              — delete one stored fact permanently
//   DELETE /approved                  — clear ALL long-term memories
//   GET    /summary                   — cached Memory Summary (never generates)
//   POST   /summary/refresh           — generate/refresh the summary
//   PATCH  /summary/sections/:id      — edit one summary section
//   GET    /consent                   — resolved cloud-sharing consent (server-side)
//   PUT    /consent                   — persist an explicit ON/OFF choice
//
// There are NO suggestion endpoints any more (Phase 4.3 §1): capture is
// silent, so nothing is staged, listed, approved or rejected.
//
// The owner always comes from the injected ensureOwner (the same
// auth.ensureGuest used by /api/data), so requests without a session get a
// guest identity and can never read, edit or delete another visitor's
// memories — a foreign id simply does not exist for that owner (404).
// Stored facts are persisted by the store (write-through).

import express from 'express';
import { resolveCloudConsent, validateMemoryCategory, validateMemoryText } from './memory.mjs';

const MEMORY_ID = /^[a-f0-9-]{36}$/i;
const SECTION_ID = /^[a-z0-9_-]{1,32}$/i;

export const createMemoryRouter = ({ store, ensureOwner, summary = null, resolveGenerationAllowed = () => true }) => {
  const router = express.Router();

  // Memory responses are per-owner data that changes on every capture, edit
  // and delete — they must never be served from the browser's HTTP cache.
  // Without an explicit no-store the responses only carry an ETag, and a
  // revalidation can render settings with memory text that no longer exists
  // (stale UI against fresh storage).
  router.use((request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/approved', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    response.json({ memories: store.listApproved(ownerKey) });
  });

  const memoryId = (request, response) => {
    const id = String(request.params.id || '');
    if (!MEMORY_ID.test(id)) {
      response.status(400).json({ error: 'Invalid memory identifier.' });
      return null;
    }
    return id;
  };

  // --- Management of stored memories ----------------------------------------
  // Edit: optional text/category, validated before the store touches storage
  // (secrets are blocked here too — never a model-refusal dependency).
  router.patch('/approved/:id', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    const id = memoryId(request, response);
    if (!id) return undefined;

    const edits = {};
    if (request.body?.text !== undefined) {
      const text = validateMemoryText(request.body.text);
      if (!text.ok) return response.status(400).json({ error: text.error });
      edits.text = text.text;
    }
    if (request.body?.category !== undefined) {
      const category = validateMemoryCategory(request.body.category);
      if (!category.ok) return response.status(400).json({ error: category.error });
      edits.category = category.category;
    }
    if (edits.text === undefined && edits.category === undefined) {
      return response.status(400).json({ error: 'Nothing to update.' });
    }

    const result = store.updateApproved(ownerKey, id, edits);
    if (result.missing) return response.status(404).json({ error: 'Memory not found.' });
    if (result.error) return response.status(400).json({ error: result.error });
    return response.json({ ok: true, memory: result.memory });
  });

  // Delete: removes the row for THIS owner only; future retrieval (including
  // after a restart) can never see it again. A foreign id is a 404. The
  // derived Memory Summary is dropped with it (server.mjs hook), so deleted
  // content can never resurface from a stale summary.
  router.delete('/approved/:id', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    const id = memoryId(request, response);
    if (!id) return undefined;
    if (!store.deleteApproved(ownerKey, id)) return response.status(404).json({ error: 'Memory not found.' });
    return response.json({ ok: true });
  });

  // Clear ALL long-term memories for this owner. Conversations are a
  // separate layer and are never touched (Phase 4.3 §4).
  router.delete('/approved', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    const cleared = store.clearApproved(ownerKey);
    response.json({ ok: true, cleared });
  });

  // --- Phase 4.3 remediation §3: Memory Summary ------------------------------
  // GET is a pure read of the cached (possibly stale) summary — the settings
  // screen renders immediately and never blocks on a model call.
  const requireSummary = (request, response) => {
    if (!summary) {
      response.status(503).json({ error: 'The Memory Summary service is unavailable.' });
      return null;
    }
    return ensureOwner(request, response);
  };

  router.get('/summary', (request, response) => {
    const ownerKey = requireSummary(request, response);
    if (!ownerKey) return undefined;
    response.json({ ok: true, factCount: store.listApproved(ownerKey).length, ...summary.get(ownerKey) });
  });

  // Refresh: regenerates ONLY when the stored facts changed (fingerprint
  // mismatch) or the client explicitly forces it. Cloud generation is gated
  // SERVER-SIDE by the injected consent resolver — the browser cannot
  // authorize a transmission by asking for a refresh.
  router.post('/summary/refresh', async (request, response) => {
    const ownerKey = requireSummary(request, response);
    if (!ownerKey) return undefined;
    const force = request.body?.force === true;
    const allowGenerate = resolveGenerationAllowed(ownerKey) === true;
    try {
      const result = await summary.refresh(ownerKey, { force, allowGenerate });
      if (!result.ok) {
        return response.status(502).json({
          ok: false,
          error: result.error || 'The Memory Summary could not be generated. Please try again.',
          ...(result.summary ? { summary: result.summary } : {}),
          stale: true
        });
      }
      return response.json({ ok: true, regenerated: result.regenerated === true, factCount: store.listApproved(ownerKey).length, ...result.summary });
    } catch (error) {
      console.error(`[WHYspace memory] summary refresh failed: ${error?.message || error}`);
      return response.status(502).json({ ok: false, error: 'The Memory Summary could not be generated. Please try again.', stale: true });
    }
  });

  router.patch('/summary/sections/:id', (request, response) => {
    const ownerKey = requireSummary(request, response);
    if (!ownerKey) return undefined;
    const sectionId = String(request.params.id || '');
    if (!SECTION_ID.test(sectionId)) {
      return response.status(400).json({ error: 'Invalid section identifier.' });
    }
    if (typeof request.body?.text !== 'string') {
      return response.status(400).json({ error: 'Section text is required.' });
    }
    const result = summary.editSection(ownerKey, sectionId, request.body.text);
    if (result.missing) return response.status(404).json({ error: 'Summary section not found.' });
    if (result.error) return response.status(400).json({ error: result.error });
    return response.json({ ok: true, factCount: store.listApproved(ownerKey).length, ...result.summary });
  });

  // --- Phase 4.3 remediation §7: cloud-sharing consent -----------------------
  // The PREFERENCE is read and written SERVER-SIDE, scoped to the resolved
  // owner — the browser's localStorage flag is display-only and is never
  // used as authorization. GET returns the RESOLVED value (default ON when
  // the owner never chose), so the UI always shows what the server will
  // actually enforce on the next request.
  router.get('/consent', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    const stored = store.getConsent(ownerKey);
    response.json({
      shareMemoriesWithCloud: resolveCloudConsent(stored),
      explicit: Boolean(stored?.explicit === true && typeof stored?.value === 'boolean')
    });
  });

  router.put('/consent', (request, response) => {
    const ownerKey = ensureOwner(request, response);
    if (typeof request.body?.shareMemoriesWithCloud !== 'boolean') {
      return response.status(400).json({ error: 'shareMemoriesWithCloud must be true or false.' });
    }
    const result = store.setConsent(ownerKey, request.body.shareMemoriesWithCloud);
    if (!result.ok) return response.status(400).json({ error: result.error });
    return response.json({ ok: true, shareMemoriesWithCloud: result.value, explicit: true });
  });

  return router;
};
