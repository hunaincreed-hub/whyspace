// WHYspace — local network binding.
//
// The app previously called `app.listen(port)` with no host, which binds ALL
// network interfaces. Combined with broad static serving that exposed the
// SQLite databases, any device on the same network could read every
// conversation, session record and Orbit report.
//
// Default is loopback only: WHYspace is a single-user local application and
// its API has no network-level authentication, so nothing else should be
// able to reach it. LAN/host exposure is opt-in via WHYSPACE_HOST and must be
// placed behind a reverse proxy that provides authentication and TLS
// (documented in .env.example).

export const resolveHost = (env = process.env) => {
  const requested = String(env.WHYSPACE_HOST || '').trim();
  return requested || '127.0.0.1';
};

// Human-friendly URL host (127.0.0.1 is nicer as "localhost" in logs).
export const displayHost = (host) => (host === '127.0.0.1' || host === '::1' ? 'localhost' : host);
