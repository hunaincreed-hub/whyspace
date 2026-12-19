// Per-provider retry cooldown gate.
//
// When a provider EXPLICITLY asks for a delay (a Retry-After header, or a
// "try again in 19.41s" phrase in its own message), the next request for
// that provider is refused until the delay elapses — instead of being fired
// straight into the same closed window. Rules that keep this safe:
//
//   * A gate entry is created ONLY from provider-supplied timing. There is
//     no synthetic default: an unmapped 429 (no usable delay) does not lock
//     the provider, because guessing a wait would be a policy the provider
//     never asked for.
//   * The delay is clamped to [1s, 3600s]: below one second is noise (and
//     would let an immediate retry through), above an hour is a lockout the
//     user cannot act on — the gate always re-evaluates against the clock.
//   * Refusal is a 429 with the SAME classified code and the remaining
//     seconds, so the frontend can show the honest wait. Nothing is ever
//     retried automatically — the gate only answers early.
//   * Keys are provider ids in an in-memory Map: no database, no persistence,
//     cleared by process restart, isolated per provider (Groq locking never
//     touches Gemini or Ollama).
//
// The clock is injectable so tests can travel through a cooldown without
// sleeping.

const MIN_SECONDS = 1;
const MAX_SECONDS = 3600;

export const createRetryGate = ({ now = () => Date.now() } = {}) => {
  // provider → { until: epochMs, seconds: effective delay actually stored }
  const cooldowns = new Map();

  const clamp = (seconds) => {
    const value = Number(seconds);
    if (!Number.isFinite(value)) return null;
    return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.ceil(value)));
  };

  return {
    // Record an explicit provider-requested delay for `provider`, remembering
    // the classified code so a refused early retry can answer with the SAME
    // failure it is waiting out. Returns the effective (clamped) seconds, or
    // null when the input was not a usable number — callers must not set a
    // gate on null (that would be a delay the provider never asked for).
    set(provider, seconds, code = null) {
      const effective = clamp(seconds);
      if (effective === null || !provider) return null;
      cooldowns.set(String(provider), { until: now() + effective * 1000, seconds: effective, code: code || null });
      return effective;
    },

    // Is this provider still inside a requested cooldown?
    // Returns { blocked } or { blocked: true, retryAfter, seconds, code }
    // with the REMAINING seconds (ceil) so the caller can answer 429
    // immediately with the code the cooldown is waiting out.
    check(provider) {
      const entry = cooldowns.get(String(provider));
      if (!entry) return { blocked: false };
      const remainingMs = entry.until - now();
      if (remainingMs <= 0) {
        cooldowns.delete(String(provider));
        return { blocked: false };
      }
      return { blocked: true, retryAfter: Math.max(1, Math.ceil(remainingMs / 1000)), seconds: entry.seconds, code: entry.code };
    },

    // Drop a cooldown (used after a success and by tests).
    clear(provider) {
      return cooldowns.delete(String(provider));
    }
  };
};
