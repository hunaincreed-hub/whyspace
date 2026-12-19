// WHYspace — public static asset serving (explicit allowlist).
//
// Root cause this replaces: `app.use(express.static('.'))` served the ENTIRE
// working directory over HTTP. `data/auth.db`, `data/user-data.db`,
// `data/orbit.db`, all server/orbit source, docs, backups and package files
// returned 200 to anyone who could reach the port (`.env` was the only file
// accidentally protected, by serve-static's dotfile default).
//
// This router maps ONLY what the frontend actually requests:
//   /                           -> index.html
//   /index.html                 -> index.html
//   /assets/**                  -> <root>/assets          (css, js, images)
//   /node_modules/katex/dist/** -> <root>/node_modules/katex/dist
//            (index.html:11 -> katex.min.css + fonts, chatView.js:1 -> katex.mjs)
//
// There is no mount for data/, server/, orbit/, docs/, .backup/, .env, or any
// other path, so those files cannot be reached through the static layer at
// all — this is deliberately NOT a filename blocklist, which would only hide
// the reported paths. Everything unmatched falls through to Express's 404.
//
// Each express.static root is a single fixed directory; serve-static resolves
// every request path against its own root and refuses to serve anything that
// resolves outside it (plain, percent-encoded and backslash traversals, plus
// symlink escapes). Dotfiles are denied and directory indexes are never sent.

import express from 'express';
import path from 'node:path';

export const createPublicRouter = ({ rootDir }) => {
  const root = path.resolve(rootDir);
  const router = express.Router();

  const staticOptions = {
    dotfiles: 'deny',    // hidden files (.env, .git, .backup) are never served
    index: false,        // no directory listings, ever
    redirect: false,     // no path-shape leaking redirects
    fallthrough: true    // unmatched paths continue to the 404 handler
  };

  router.use('/assets', express.static(path.join(root, 'assets'), staticOptions));
  router.use('/node_modules/katex/dist', express.static(path.join(root, 'node_modules', 'katex', 'dist'), staticOptions));

  const sendIndex = (request, response) => {
    response.sendFile(path.join(root, 'index.html'), (error) => {
      if (error && !response.headersSent) response.status(404).end();
    });
  };

  router.get('/', sendIndex);
  router.get('/index.html', sendIndex);

  return router;
};
