// Orbit Agents — research planning.
// Produces a proposed plan (search queries + human-readable steps) from the
// user's goal. The configured AI model drafts the plan; if it is unavailable or the
// response is unusable, a deterministic fallback plan is used and the plan is
// honestly labelled so the user knows how it was produced.

import { MAX_GOAL_LENGTH, MAX_SEARCH_QUERIES, validateGoal } from './taskContract.mjs';

const PLAN_SYSTEM_PROMPT = `You are the planning step of a research agent. Reply with ONLY a JSON object, no prose, in this shape:
{"queries":["2-4 short web-search queries that gather diverse, primary evidence for the goal"],"steps":["2-5 short plain-language steps the agent will perform"],"subquestions":[{"question":"one important subquestion of the goal","queries":["1-2 short queries that answer this subquestion"]}]}
Constraints: queries must be specific and each under 120 characters; steps must describe what the agent will actually do (search, evaluate sources, write a cited report); subquestions must cover distinct aspects of the goal (for example: what it is, how it works, where it is used, what problems remain) — never 2 near-identical questions; every query listed inside a subquestion must also appear in the top-level queries array; 2-4 subquestions total.`;

// Why a standard plan had to stand in for the model's draft. The reason is
// shown to the user verbatim, so it must stay factual and must never include
// a raw error message (those can carry request internals). Only the error's
// class and HTTP status are safe to surface.
const fallbackReason = (reason, error) => {
  if (reason === 'unreadable') {
    return "The model's reply was not a usable plan, so a standard research plan was used. Execution will retry the model when writing the report.";
  }
  if (reason === 'error') {
    const status = Number.isFinite(error?.status) ? ` (HTTP ${error.status})` : '';
    return status
      ? `The AI model could not draft a plan${status}. A standard research plan was used instead, and execution will retry the model when writing the report.`
      : 'The AI model could not be reached, so a standard research plan was used. Execution will retry the model when writing the report.';
  }
  return 'The AI model was unavailable, so a standard research plan was used. Execution will retry the model when writing the report.';
};

export const buildFallbackPlan = (goal, reason, error) => {
  const trimmed = String(goal || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const queries = [trimmed, `${trimmed} official sources`].slice(0, MAX_SEARCH_QUERIES);
  return {
    queries,
    steps: [
      'Search the web for sources covering the goal.',
      'Retrieve page text where possible and group evidence by subquestion.',
      'Write a cited report that separates supported findings from open questions.'
    ],
    subquestions: [{ question: trimmed, queries }],
    source: 'fallback',
    notes: fallbackReason(reason, error)
  };
};

const parseModelPlan = (text) => {
  if (typeof text !== 'string') return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let payload;
  try { payload = JSON.parse(match[0]); } catch { return null; }
  const queries = Array.isArray(payload?.queries)
    ? payload.queries.map((query) => String(query || '').trim().replace(/\s+/g, ' ')).filter((query) => query.length >= 3 && query.length <= 200).slice(0, MAX_SEARCH_QUERIES)
    : [];
  const steps = Array.isArray(payload?.steps)
    ? payload.steps.map((step) => String(step || '').trim()).filter(Boolean).slice(0, 6)
    : [];
  if (!queries.length || !steps.length) return null;
  const querySet = new Set(queries);
  const subquestions = Array.isArray(payload?.subquestions)
    ? payload.subquestions.map((entry) => {
      const question = String(entry?.question || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      const subQueries = Array.isArray(entry?.queries)
        ? entry.queries.map((query) => String(query || '').trim().replace(/\s+/g, ' ')).filter((query) => querySet.has(query))
        : [];
      return { question, queries: subQueries };
    }).filter((entry) => entry.question.length >= 3 && entry.queries.length).slice(0, 4)
    : [];
  return {
    queries, steps,
    subquestions: subquestions.length ? subquestions : queries.map((query) => ({ question: query, queries: [query] })),
    source: 'model',
    notes: null
  };
};

export const proposePlan = async ({ goal, generate }) => {
  const validation = validateGoal(goal);
  if (!validation.ok) return { ok: false, error: validation.error };
  if (typeof generate !== 'function') return { ok: true, plan: buildFallbackPlan(validation.goal, 'unavailable') };
  try {
    const result = await generate([
      { role: 'system', content: PLAN_SYSTEM_PROMPT },
      { role: 'user', content: `Research goal (max ${MAX_GOAL_LENGTH} characters):\n${validation.goal}` }
    ]);
    const plan = parseModelPlan(result?.text);
    if (!plan) return { ok: true, plan: buildFallbackPlan(validation.goal, 'unreadable') };
    return { ok: true, plan: { ...plan, goal: validation.goal } };
  } catch (error) {
    return { ok: true, plan: buildFallbackPlan(validation.goal, 'error', error) };
  }
};

export { parseModelPlan };
