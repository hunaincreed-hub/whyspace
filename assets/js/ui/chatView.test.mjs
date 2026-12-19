import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ChatView } from './chatView.js';

const readSource = (relativePath) => readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

const createRenderer = () => Object.create(ChatView.prototype);

test('renders headings, aligned tables, lists, and blockquotes', () => {
  const html = createRenderer().renderMarkdown([
    '# Overview',
    '',
    '| Stage | Days |',
    '|:---|---:|',
    '| Germination | 3 |',
    '',
    '- First step',
    '',
    '> Keep the soil moist.'
  ].join('\n'));

  assert.match(html, /<h1>Overview<\/h1>/);
  assert.match(html, /class="markdown-table-wrap" role="region"/);
  assert.match(html, /<th scope="col" class="align-right">Days<\/th>/);
  assert.match(html, /<ul><li>First step<\/li><\/ul>/);
  assert.match(html, /<blockquote><p>Keep the soil moist\.<\/p><\/blockquote>/);
});

test('restores source and Markdown links after inline formatting', () => {
  const source = { url: 'https://www.example.com/plant', title: '' };
  const html = createRenderer().renderMarkdown('**Growth** needs [1] and [a guide](https://example.com/guide).', [source]);

  assert.match(html, /<strong>Growth<\/strong>/);
  assert.match(html, /href="https:\/\/www\.example\.com\/plant"[^>]+aria-label="Source 1: example\.com">\[1\]<\/a>/);
  assert.match(html, /href="https:\/\/example\.com\/guide"[^>]*>a guide<\/a>/);
  assert.doesNotMatch(html, /WHYSPACELINKTOKEN|WHYSPACECITATIONTOKEN/);
});

test('does not create citations for unusable source URLs', () => {
  const html = createRenderer().renderMarkdown('Unverified claim [1].', [{ url: 'javascript:alert(1)', title: 'Bad link' }]);

  assert.equal(html, '<p>Unverified claim [1].</p>');
});

test('escapes fenced code and keeps copy text as an attribute value', () => {
  const html = createRenderer().renderMarkdown('```html\n<script>alert("x")</script>\n```');

  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(html, /class="code-block"/);
  assert.match(html, /class="code-language">html<\/span>/);
  assert.match(html, /class="hljs language-xml"/);
  assert.match(html, /data-copy-code="&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;"/);
  assert.doesNotMatch(html, /<script>/);
});

test('renders inline and display mathematics inside Markdown', () => {
  const html = createRenderer().renderMarkdown([
    '## A useful identity',
    '',
    'For **every** positive value, \\(\\sqrt{x} = \\frac{x}{\\sqrt{x}}\\).',
    '',
    '\\[',
    '\\begin{bmatrix} 1 & 2 & 3 \\\\ 4 & 5 & 6 \\\\ 7 & 8 & 9 \\end{bmatrix}',
    '\\]'
  ].join('\n'));

  assert.match(html, /<h2>A useful identity<\/h2>/);
  assert.match(html, /<strong>every<\/strong>/);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /<mtable/);
  assert.match(html, /<annotation encoding="application\/x-tex">[\s\S]*\\begin\{bmatrix\}/);
});

test('highlights common language tokens while retaining raw copy source', () => {
  const response = [
    '```python',
    'def greet(name):',
    '    # welcome',
    '    message = "hello"',
    '    return message, 42',
    '```'
  ].join('\n');
  const html = createRenderer().renderMarkdown(response);

  assert.match(html, /class="code-language">python<\/span>/);
  assert.match(html, /hljs-title function_/);
  assert.match(html, /hljs-comment/);
  assert.match(html, /hljs-string/);
  assert.match(html, /hljs-number/);
  assert.match(html, /data-copy-code="def greet\(name\):/);
});

test('renders common Markdown blocks, inline formatting, code, and links', () => {
  const html = createRenderer().renderMarkdown([
    '## Main heading',
    '### Subheading',
    '**Bold text** and *italic text* with `inlineCode`.',
    '',
    'First paragraph.',
    'Continued paragraph line.',
    '',
    '- First item',
    '- Second item',
    '',
    '1. First step',
    '2. Second step',
    '',
    '[A guide](https://example.com/guide)',
    '',
    '```js',
    'const answer = 42;',
    '```',
    '',
    '| Item | Value |',
    '| --- | --- |',
    '| Answer | 42 |'
  ].join('\n'));

  assert.match(html, /<h2>Main heading<\/h2>/);
  assert.match(html, /<h3>Subheading<\/h3>/);
  assert.match(html, /<strong>Bold text<\/strong> and <em>italic text<\/em>/);
  assert.match(html, /<code>inlineCode<\/code>/);
  assert.match(html, /<p>First paragraph\. Continued paragraph line\.<\/p>/);
  assert.match(html, /<ul><li>First item<\/li><li>Second item<\/li><\/ul>/);
  assert.match(html, /<ol><li>First step<\/li><li>Second step<\/li><\/ol>/);
  assert.match(html, /href="https:\/\/example\.com\/guide"/);
  assert.match(html, /<pre><code class="hljs language-javascript">.*const.*answer.*42/s);
  assert.match(html, /<td class="align-left">42<\/td>/);
});

test('does not activate unsafe links or raw HTML from assistant content', () => {
  const html = createRenderer().renderMarkdown('[unsafe](javascript:alert(1))\n\n<img src=x onerror=alert(1)>');

  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img /);
});

// --- Phase 4.3 remediation §1: no memory suggestion cards ----------------------
// Static guarantees: the Suggested Memory / Save / Edit / Dismiss card UI and
// its payload plumbing are GONE from every layer (view, controller, transport,
// server, markup, styles), while streaming, citations and code stay intact.

test('no memory suggestion cards exist anywhere in the chat UI (§1)', () => {
  const chatView = readSource('./chatView.js');
  const chatController = readSource('../ai/chatController.js');
  const modelProvider = readSource('../ai/modelProvider.js');
  const app = readSource('../app.js');
  const serverSource = readSource('../../../server.mjs');
  const indexHtml = readSource('../../../index.html');
  const styles = readSource('../../css/styles.css');

  const layers = {
    'chatView.js': chatView,
    'chatController.js': chatController,
    'modelProvider.js': modelProvider,
    'app.js': app,
    'server.mjs': serverSource,
    'index.html': indexHtml
  };
  for (const [name, source] of Object.entries(layers)) {
    assert.doesNotMatch(source, /memorySuggestions/, `${name} must not carry suggestion payloads`);
    assert.doesNotMatch(source, /memory-suggestion/, `${name} must not render suggestion chips`);
  }

  // The card actions themselves are gone from the view and markup.
  assert.doesNotMatch(chatView, /Suggested Memory|save-memory|approve-memory|data-memory-suggestion/i,
    'no suggestion card actions remain in the view');
  assert.doesNotMatch(indexHtml, /suggested-memory|data-suggestion|approve|dismiss/i,
    'no suggestion card markup remains in index.html');

  // No leftover suggestion styles (the block was replaced by memory-summary).
  assert.doesNotMatch(styles, /\.memory-suggestion/, 'no orphaned suggestion CSS');

  // The server exposes no suggestion/approval endpoints (covered live in
  // server/memory.test.mjs too — this pins the source).
  assert.doesNotMatch(serverSource, /\/api\/memory\/suggestions/, 'no suggestion API in server.mjs');
});

test('extraction never appears as an assistant message (§1) — silent capture only', () => {
  const chatView = readSource('./chatView.js');
  const chatController = readSource('../ai/chatController.js');
  const serverSource = readSource('../../../server.mjs');

  // No code path renders capture/extraction notices into the conversation.
  assert.doesNotMatch(chatView, /memory candidate|captured (a|your) memor|saved (you|your) memor/i,
    'the view must not render extraction notices');
  assert.doesNotMatch(chatController, /memory candidate|extraction notice/i,
    'the controller must not inject extraction messages');

  // Capture happens silently at the success points, not as a response.
  assert.match(serverSource, /captureMemoryFacts\(\)/, 'capture is wired at the success points');
  assert.doesNotMatch(serverSource, /memorySuggestions/, 'no suggestion payload is ever sent to the browser');
});

test('chat rendering keeps streaming, citations and code intact (§1 preservation)', () => {
  const chatView = readSource('./chatView.js');

  assert.match(chatView, /renderStreamingAssistantRow/, 'streaming rows still render');
  assert.match(chatView, /finalizeStreamingAssistantRow/, 'streaming still finalizes');
  assert.match(chatView, /renderMarkdown/, 'markdown (code, tables, math) still renders');
  assert.match(chatView, /data-copy-code/, 'code copy buttons still render');
  assert.match(chatView, /sources/, 'citations still render');
  assert.match(chatView, /renderMessage\('assistant'/, 'assistant messages still render');

  // And the rendered output itself: code + citations survive.
  const renderer = createRenderer();
  const html = renderer.renderMarkdown('Use `npm test` for the suite. Claim [1].', [{ url: 'https://example.com/a', title: 'A' }]);
  assert.match(html, /<code>npm test<\/code>/);
  assert.match(html, /href="https:\/\/example\.com\/a"/);
});