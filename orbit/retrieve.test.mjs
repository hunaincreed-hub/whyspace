// Orbit Agents — bounded page retrieval tests (Phase 1.2).
// Covers: HTML extraction, timeouts, redirects, unsupported content, size
// caps, empty pages, and SSRF protection (private/loopback/metadata targets,
// DNS resolving to private addresses). Mechanic tests use a local HTTP server
// with the explicit allowPrivate test hook; the SSRF guard itself is tested
// separately in its production configuration (allowPrivate: false).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { assertPublicUrl, fetchPage, htmlToText, isPrivateIp } from './retrieve.mjs';

const startServer = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      })
    });
  });
});

const PAGE = '<!doctype html><html><head><title>  Pricing notes  </title></head><body><nav>skip this menu</nav><main><h1>Pricing</h1><p>The Plus plan costs $5 per month.</p><script>alert(1)</script><p>Priority support is included.</p></main><footer>copyright footer</footer></body></html>';

test('fetches a readable page: title, article text, no chrome or scripts', async () => {
  const server = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  try {
    const result = await fetchPage(server.url, { allowPrivate: true });
    assert.equal(result.ok, true);
    assert.equal(result.title, 'Pricing notes');
    assert.match(result.text, /The Plus plan costs \$5 per month\./);
    assert.match(result.text, /Priority support is included\./);
    assert.ok(!result.text.includes('alert(1)'), 'scripts are stripped, never executed');
    assert.ok(!/skip this menu/.test(result.text), 'nav chrome dropped via <main> preference');
    assert.ok(!/copyright footer/.test(result.text), 'footer chrome dropped');
    assert.equal(result.httpStatus, 200);
    assert.ok(result.bytes > 0);
  } finally {
    await server.close();
  }
});

test('a page that never responds times out and reports it honestly', async () => {
  const server = await startServer(() => { /* never answer */ });
  try {
    const result = await fetchPage(server.url, { allowPrivate: true, timeoutMs: 200 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.match(result.error, /deadline/);
  } finally {
    await server.close();
  }
});

test('redirects are followed within the hop limit', async () => {
  let finalUrl;
  const server = await startServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { location: '/middle' });
      response.end();
    } else if (request.url === '/middle') {
      response.writeHead(302, { location: '/final' });
      response.end();
    } else {
      finalUrl = request.url;
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<title>Final</title><main><p>Redirected article text about limits and pricing tiers.</p></main>');
    }
  });
  try {
    const result = await fetchPage(`${server.url}/start`, { allowPrivate: true });
    assert.equal(result.ok, true);
    assert.equal(finalUrl, '/final');
    assert.match(result.finalUrl, /\/final$/);
  } finally {
    await server.close();
  }
});

test('a redirect hop to a private address is blocked before any request', async () => {
  const fakeLookup = async (hostname) => (hostname === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : []);
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/steal' } });
  };
  const result = await fetchPage('https://public.example.com/page', { lookup: fakeLookup, fetchImpl: fakeFetch, timeoutMs: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'blocked_private');
  assert.deepEqual(calls, ['https://public.example.com/page'], 'the private hop is never requested');
});

test('unsupported content types are refused without downloading the body', async () => {
  const server = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '12' });
    response.end('%PDF-not-real');
  });
  try {
    const result = await fetchPage(server.url, { allowPrivate: true });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unsupported_type');
  } finally {
    await server.close();
  }
});

test('oversized pages are cut off at the byte cap', async () => {
  const big = `<main>${'a'.repeat(50_000)}</main>`;
  const server = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(big);
  });
  try {
    const result = await fetchPage(server.url, { allowPrivate: true, maxBytes: 5_000 });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'too_large');
  } finally {
    await server.close();
  }
});

test('pages without usable text are reported as empty', async () => {
  const server = await startServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html><head><title>Empty</title></head><body><div></div></body></html>');
  });
  try {
    const result = await fetchPage(server.url, { allowPrivate: true });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'empty_page');
  } finally {
    await server.close();
  }
});

test('extracted text is capped and htmlToText decodes entities', () => {
  const { text } = htmlToText('<main><p>Tom &amp; Jerry &lt;3 &#8212; a &quot;show&quot;.</p></main>', { maxLength: 20 });
  assert.ok(text.length <= 21, `capped, got ${text.length}`);
  const { text: full } = htmlToText('<main><p>Tom &amp; Jerry &#8212; end.</p></main>');
  assert.equal(full, 'Tom & Jerry — end.');
});

// --- SSRF protection (production configuration) ------------------------------

test('isPrivateIp classifies loopback, private, link-local, and mapped addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.7', '169.254.169.254', '0.0.0.0', '100.64.1.1', '255.255.255.255']) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be private`);
  }
  for (const ip of ['::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', 'ff02::1']) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be private`);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateIp(ip), false, `${ip} must be public`);
  }
});

test('assertPublicUrl rejects local, private, and non-http targets', async () => {
  const blocked = [
    'http://localhost/secret',
    'http://api.localhost.internal/secret',
    'http://127.0.0.1/secret',
    'http://10.0.0.5/secret',
    'http://192.168.1.10/secret',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/secret',
    'http://printer.local/secret',
    'file:///etc/passwd',
    'ftp://example.com/file'
  ];
  for (const url of blocked) {
    await assert.rejects(() => assertPublicUrl(url), undefined, `${url} must be blocked`);
  }
  // Public literal and public DNS result are allowed.
  await assertPublicUrl('https://93.184.216.34/x', {});
  await assertPublicUrl('https://example.com/x', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  // DNS resolving to a private address is blocked (rebinding-aware check).
  await assert.rejects(
    () => assertPublicUrl('https://sneaky.example.com/x', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
    /non-public/
  );
  // Unresolvable hostnames surface as dns_error, distinct from a block.
  await assert.rejects(
    () => assertPublicUrl('https://nope.nonexistent-public-host.co/x', { lookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); } }),
    (error) => error.code === 'dns_error'
  );
});

test('fetchPage blocks private targets before any network call', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; return new Response('<main>text</main>', { status: 200, headers: { 'content-type': 'text/html' } }); };
  const result = await fetchPage('http://127.0.0.1:8080/x', { fetchImpl: spyFetch, timeoutMs: 500 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'blocked_private');
  assert.equal(fetchCalls, 0, 'no request is made to a private address');
});

test('a normal public hostname with public DNS is allowed (regression: the host-list check crashed on every URL)', async () => {
  // Phase 1.2 live bug: a Set.some typo made assertPublicUrl throw for ALL
  // URLs, which fetchPage misreported as "blocked_private" — every page was
  // refused. Ordinary public domains must pass the safety check.
  const publicLookup = async () => [{ address: '104.21.34.6', family: 4 }, { address: '172.67.194.171', family: 4 }];
  await assertPublicUrl('https://blog.example-news-site.co/posts/limits', { lookup: publicLookup });
  await assertPublicUrl('https://www.example-news-site.co/posts/limits', { lookup: publicLookup });
  // And the crash must not be reported as a private-address block.
  const result = await fetchPage('https://blog.example-news-site.co/posts/limits', {
    lookup: publicLookup,
    fetchImpl: async () => new Response('<title>T</title><main><p>Real article text about message limits and pricing.</p></main>', { status: 200, headers: { 'content-type': 'text/html' } }),
    timeoutMs: 1000
  });
  assert.equal(result.ok, true, `expected a normal fetch, got ${result.reason}: ${result.error}`);
  assert.equal(result.reason, 'fetched');
});
