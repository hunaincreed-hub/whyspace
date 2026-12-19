// Creator Studio — PPTX writer tests. The package must be a real OPC/ZIP:
// correct signatures, a complete part graph, well-formed XML in every part,
// slide count honored, and text properly escaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPptx, escapeXml, unzipStore } from './pptx.mjs';

const FIXED_NOW = new Date('2026-11-18T12:00:00.000Z');

// Minimal well-formedness check: stack-match every tag. Our parts contain no
// '>' inside attribute values or text (escapeXml guarantees that), so a token
// scan is exact for this content.
const assertWellFormedXml = (name, text) => {
  const stack = [];
  const body = text.replace(/^<\?xml[^?]*\?>\s*/, '');
  for (const match of body.matchAll(/<[^>]+>/g)) {
    const token = match[0];
    if (token.startsWith('</')) {
      const closing = token.slice(2, -1).trim();
      const opening = stack.pop();
      assert.equal(opening, closing, `${name}: expected </${opening}> got </${closing}>`);
    } else if (!token.endsWith('/>')) {
      const opening = token.slice(1).split(/[\s>]/)[0];
      stack.push(opening);
    }
  }
  assert.equal(stack.length, 0, `${name}: unclosed <${stack[stack.length - 1]}>`);
};

test('a deck is a valid ZIP with the complete OOXML part graph', () => {
  const pptx = buildPptx({
    title: 'Q4 Strategy',
    slides: [
      { title: 'Market position', bullets: ['Revenue up 12%', 'Churn down'] },
      { title: 'Roadmap', bullets: ['Ship v2'] }
    ],
    now: FIXED_NOW
  });
  assert.equal(pptx.subarray(0, 2).toString('latin1'), 'PK', 'ZIP local header signature');
  // EOCD signature at the end region of the archive.
  assert.ok(pptx.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])), 'EOCD present');

  const entries = unzipStore(pptx);
  const names = entries.map((entry) => entry.name);
  const expected = [
    '[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'docProps/app.xml',
    'ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels',
    'ppt/slideLayouts/slideLayout1.xml', 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    'ppt/slideMasters/slideMaster1.xml', 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    'ppt/theme/theme1.xml',
    'ppt/slides/slide1.xml', 'ppt/slides/_rels/slide1.xml.rels',
    'ppt/slides/slide2.xml', 'ppt/slides/_rels/slide2.xml.rels'
  ];
  for (const part of expected) assert.ok(names.includes(part), `missing part ${part}`);
  assert.equal(names.length, expected.length, 'no unexpected parts');
});

test('every XML part is well-formed', () => {
  const pptx = buildPptx({
    title: 'A & B <deck>',
    slides: [{ title: 'One', bullets: ['x < y', "it's fine"] }],
    now: FIXED_NOW
  });
  for (const entry of unzipStore(pptx)) {
    if (entry.name.endsWith('.xml') || entry.name.endsWith('.rels')) {
      assertWellFormedXml(entry.name, entry.data.toString('utf8'));
    }
  }
});

test('the presentation references exactly the built slides', () => {
  const pptx = buildPptx({
    title: 'Deck',
    slides: Array.from({ length: 3 }, (_, index) => ({ title: `Slide ${index + 1}`, bullets: ['a'] })),
    now: FIXED_NOW
  });
  const entries = unzipStore(pptx);
  const presentation = entries.find((entry) => entry.name === 'ppt/presentation.xml').data.toString('utf8');
  assert.equal((presentation.match(/<p:sldId /g) || []).length, 3);
  const contentTypes = entries.find((entry) => entry.name === '[Content_Types].xml').data.toString('utf8');
  assert.equal((contentTypes.match(/presentationml\.slide\+xml/g) || []).length, 3);
  const slideCount = entries.filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry.name)).length;
  assert.equal(slideCount, 3);
});

test('titles and bullets survive XML escaping end-to-end', () => {
  const pptx = buildPptx({
    title: 'Q1 <Plan> & "Goals"',
    slides: [{ title: 'A < B', bullets: ["don't break & escape"] }],
    now: FIXED_NOW
  });
  const slide = unzipStore(pptx).find((entry) => entry.name === 'ppt/slides/slide1.xml').data.toString('utf8');
  assert.ok(slide.includes('A &lt; B'), 'escaped title is stored');
  assert.ok(slide.includes('don&apos;t break &amp; escape'), 'escaped bullet is stored');
  assert.ok(!/<a:t>A < B<\/a:t>/.test(slide), 'raw unescaped text never appears');
});

test('builds are deterministic for identical input', () => {
  const input = {
    title: 'Same',
    slides: [{ title: 'S', bullets: ['b'] }],
    now: FIXED_NOW
  };
  assert.deepEqual(buildPptx(input), buildPptx(input));
});

test('batteries of bullets and slides are bounded, empty decks still produce one slide', () => {
  const fat = buildPptx({
    title: 'Fat',
    slides: [{ title: 'S', bullets: Array.from({ length: 40 }, (_, index) => `bullet ${index}`) }],
    now: FIXED_NOW
  });
  const slide = unzipStore(fat).find((entry) => entry.name === 'ppt/slides/slide1.xml').data.toString('utf8');
  assert.equal((slide.match(/<a:t>/g) || []).length, 1 + 12, 'title + at most 12 bullets');

  const empty = buildPptx({ title: '', slides: [], now: FIXED_NOW });
  const entries = unzipStore(empty);
  assert.equal(entries.filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry.name)).length, 1, 'always at least one slide');
});

test('escapeXml neutralizes markup characters', () => {
  assert.equal(escapeXml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;');
  assert.equal(escapeXml(null), '');
});
