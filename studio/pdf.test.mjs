// Creator Studio — PDF writer tests: package integrity (xref offsets point
// at their objects), text presence, pagination, and WinAnsi encoding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPdf, toWinAnsiBytes, verifyPdfXref } from './pdf.mjs';

test('a document is a structurally valid PDF with a correct xref table', () => {
  const pdf = buildPdf({
    title: 'Project Notes',
    blocks: [
      { type: 'title', text: 'Project Notes' },
      { type: 'heading', text: 'Overview' },
      { type: 'para', text: 'A paragraph that is long enough to wrap across at least one full line of the page.' },
      { type: 'bullet', text: 'first point' }
    ]
  });
  assert.equal(pdf.subarray(0, 8).toString('latin1'), '%PDF-1.4');
  assert.ok(pdf.subarray(-16).toString('latin1').includes('%%EOF'), 'ends with %%EOF');

  const verified = verifyPdfXref(pdf);
  assert.equal(verified.ok, true, verified.error);
  assert.ok(verified.objects >= 6, 'catalog, pages, fonts, content and page objects exist');

  const text = pdf.toString('latin1');
  assert.ok(text.includes('Project Notes'), 'title text is in the content stream');
  assert.ok(text.includes('first point'), 'bullet text is present');
  assert.ok(text.includes('/F2'), 'bold font is referenced');
});

test('xref verification detects a corrupted offset table', () => {
  const pdf = buildPdf({ title: 'X', blocks: [{ type: 'title', text: 'X' }] });
  const corrupted = Buffer.from(pdf);
  const text = corrupted.toString('latin1');
  // The table itself is "\nxref\n0 N" — lastIndexOf('xref') would land inside
  // "startxref" near the end of the file, so anchor on the preceding newline.
  const xrefAt = text.indexOf('\nxref\n') + 1;
  assert.ok(xrefAt > 0, 'xref table located');
  const firstRealEntry = text.indexOf(' 00000 n', xrefAt);
  assert.ok(firstRealEntry > 0, 'found object 1 xref entry');
  // Overwrite the first digit of object 1's offset — the table still parses
  // but now points at the wrong bytes.
  corrupted.write('9', firstRealEntry - 10, 'latin1');
  const verified = verifyPdfXref(corrupted);
  assert.equal(verified.ok, false);
  assert.match(verified.error, /wrong bytes|points/);
});

test('long content paginates instead of running off the page', () => {
  const blocks = Array.from({ length: 120 }, (_, index) => ({ type: 'para', text: `Paragraph number ${index} with some filler words to take up vertical space on the page.` }));
  const pdf = buildPdf({ title: 'Long', blocks: [{ type: 'title', text: 'Long' }, ...blocks] });
  const text = pdf.toString('latin1');
  const pageCount = (text.match(/\/Type \/Page[^s]/g) || []).length;
  assert.ok(pageCount >= 3, `expected multiple pages, got ${pageCount}`);
  assert.equal(verifyPdfXref(pdf).ok, true, 'xref still correct after pagination');
  assert.ok(text.includes('Paragraph number 119'), 'the last paragraph made it into the document');
});

test('typographic characters map to WinAnsi bytes instead of corrupting the file', () => {
  const bytes = toWinAnsiBytes('don’t “quote” – dash… bullet •');
  assert.ok(bytes.includes(0x92), 'right single quote → 0x92');
  assert.ok(bytes.includes(0x93), 'left double quote → 0x93');
  assert.ok(bytes.includes(0x96), 'en dash → 0x96');
  assert.ok(bytes.includes(0x85), 'ellipsis → 0x85');
  assert.ok(bytes.includes(0x95), 'bullet → 0x95');
  const unmappable = toWinAnsiBytes('汉字');
  assert.deepEqual([...unmappable], [0x3f, 0x3f], 'unmappable characters become question marks');
});

test('empty input still produces a valid one-page PDF', () => {
  const pdf = buildPdf({ title: '', blocks: [] });
  assert.equal(verifyPdfXref(pdf).ok, true);
  assert.equal(pdf.subarray(0, 8).toString('latin1'), '%PDF-1.4');
});
