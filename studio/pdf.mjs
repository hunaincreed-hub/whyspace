// Creator Studio — minimal, dependency-free PDF writer.
//
// Writes a spec-valid PDF 1.4 with the base-14 Helvetica fonts (no embedded
// font files, no dependencies): catalog → pages tree → per-page content
// streams, a correct xref table with byte-accurate offsets, and WinAnsi text
// encoding. Text is wrapped with the real Helvetica AFM advance widths, so
// line breaks land where a reader expects them.
//
// Layout input is a flat block list — { type: 'title' | 'heading' | 'para' |
// 'bullet', text } — produced by the generation service from the prompt.

// Helvetica / Helvetica-Bold advance widths (units per 1000) for ASCII 32-126,
// from the Adobe AFM metrics. Index = charCode - 32.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584
];

const PAGE_W = 612;   // US Letter, points
const PAGE_H = 792;
const MARGIN = 54;
const CONTENT_W = PAGE_W - MARGIN * 2;

const widthOf = (text, size, bold) => {
  const table = bold ? HELVETICA_BOLD : HELVETICA;
  let units = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    units += code >= 32 && code <= 126 ? table[code - 32] : 556;
  }
  return (units * size) / 1000;
};

// WinAnsi (cp1252) encoding: the PDF default for /BaseFont Helvetica with
// /Encoding /WinAnsiEncoding. Typographic characters map to their cp1252
// bytes; anything unmappable becomes '?' rather than corrupting the file.
const CP1252_MAP = { 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2013: 0x96, 0x2014: 0x97, 0x2026: 0x85, 0x2022: 0x95 };
export const toWinAnsiBytes = (text) => Buffer.from(
  [...String(text ?? '')].map((char) => {
    const code = char.codePointAt(0);
    if (code <= 0xff) return code;
    if (CP1252_MAP[code]) return CP1252_MAP[code];
    return 0x3f; // '?'
  }).map((byte) => String.fromCharCode(byte)).join(''),
  'latin1'
);

const escapePdfString = (bytes) => {
  const out = Buffer.alloc(bytes.length * 2);
  let written = 0;
  for (const byte of bytes) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out[written++] = 0x5c;
    out[written++] = byte;
  }
  return out.subarray(0, written);
};

const wrap = (text, size, bold, maxCharsFallback = 90) => {
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (widthOf(candidate, size, bold) <= CONTENT_W) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      // A single word wider than the line is hard-split so nothing overflows.
      if (widthOf(word, size, bold) > CONTENT_W) {
        let chunk = '';
        for (const char of word) {
          if (widthOf(chunk + char, size, bold) > CONTENT_W && chunk) {
            lines.push(chunk);
            chunk = char;
          } else {
            chunk += char;
          }
        }
        current = chunk;
      } else {
        current = word;
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [words.slice(0, maxCharsFallback).join('')];
};

// Blocks: [{ type, text }] → paginated line instructions.
const layoutPages = (blocks) => {
  const pages = [];
  let lines = [];
  let y = PAGE_H - MARGIN;

  const pushLine = (line) => {
    if (y - line.height < MARGIN) {
      pages.push(lines);
      lines = [];
      y = PAGE_H - MARGIN;
    }
    lines.push(line);
    y -= line.height;
  };
  const pushGap = (amount) => {
    if (y - amount < MARGIN) {
      pages.push(lines);
      lines = [];
      y = PAGE_H - MARGIN;
    } else {
      y -= amount;
    }
  };

  for (const block of blocks) {
    const text = String(block?.text ?? '').trim();
    if (!text) continue;
    if (block.type === 'title') {
      for (const line of wrap(text, 18, true)) pushLine({ text: line, size: 18, bold: true, x: MARGIN, height: 24 });
      pushGap(10);
    } else if (block.type === 'heading') {
      pushGap(8);
      for (const line of wrap(text, 13, true)) pushLine({ text: line, size: 13, bold: true, x: MARGIN, height: 18 });
      pushGap(3);
    } else if (block.type === 'bullet') {
      const indented = wrap(text, 11, false);
      indented.forEach((line, index) =>
        pushLine({ text: index === 0 ? `• ${line}` : `  ${line}`, size: 11, bold: false, x: MARGIN + 14, height: 16 }));
      pushGap(2);
    } else {
      for (const line of wrap(text, 11, false)) pushLine({ text: line, size: 11, bold: false, x: MARGIN, height: 16 });
      pushGap(7);
    }
  }
  if (lines.length) pages.push(lines);
  if (!pages.length) pages.push([{ text: '', size: 11, bold: false, x: MARGIN, height: 16 }]);
  return pages;
};

// y for a line: we tracked y as the position AFTER decrementing, so draw at
// (y) directly — recompute in the stream builder instead:
const contentStream = (pageLines) => {
  const parts = [];
  let y = PAGE_H - MARGIN;
  for (const line of pageLines) {
    if (line.text) {
      const font = line.bold ? '/F2' : '/F1';
      const escaped = escapePdfString(toWinAnsiBytes(line.text));
      parts.push(`BT ${font} ${line.size} Tf ${line.x} ${Math.round(y - line.height + 4)} Td (${escaped.toString('latin1')}) Tj ET`);
    }
    y -= line.height;
  }
  return parts.join('\n');
};

export const buildPdf = ({ title = 'Document', blocks = [] } = {}) => {
  const pages = layoutPages(blocks.length ? blocks : [{ type: 'title', text: String(title) }]);

  const objects = []; // 1-indexed bodies, objects[i] is body of object i+1
  const addObject = (body) => { objects.push(body); return objects.length; };

  const catalogNum = addObject(''); // placeholder, filled after pages exist
  const fontRegular = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBold = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageObjNums = [];
  const contentObjNums = [];
  for (const pageLines of pages) {
    const stream = contentStream(pageLines);
    const buffer = Buffer.from(stream, 'latin1');
    contentObjNums.push(addObject(`<< /Length ${buffer.length} >>\nstream\n${stream}\nendstream`));
  }
  const pagesNum = addObject(''); // filled below once page objects exist
  for (let index = 0; index < pages.length; index += 1) {
    pageObjNums.push(addObject(
      `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 ${fontRegular} 0 R /F2 ${fontBold} 0 R >> >> ` +
      `/Contents ${contentObjNums[index]} 0 R >>`
    ));
  }
  objects[pagesNum - 1] = `<< /Type /Pages /Kids [${pageObjNums.map((num) => `${num} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`;
  objects[catalogNum - 1] = `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`;

  // Serialize with byte-accurate offsets for the xref table.
  const chunks = [];
  let offset = 0;
  const push = (text) => {
    const buf = Buffer.from(text, 'latin1');
    chunks.push(buf);
    offset += buf.length;
    return offset;
  };
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(offset);
    push(`${index + 1} 0 obj\n${body}\nendobj\n`);
  });
  const xrefOffset = offset;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (const objectOffset of offsets) push(`${String(objectOffset).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogNum} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.concat(chunks);
};

// Exposed for tests: parse the xref offsets of a produced PDF and check each
// one points at the declared object header.
export const verifyPdfXref = (buffer) => {
  const text = buffer.toString('latin1');
  const start = text.lastIndexOf('startxref');
  if (start < 0) return { ok: false, error: 'No startxref.' };
  const xrefOffset = Number(text.slice(start).match(/startxref\s+(\d+)/)?.[1]);
  if (!Number.isInteger(xrefOffset) || text.slice(xrefOffset, xrefOffset + 4) !== 'xref') {
    return { ok: false, error: 'startxref does not point at the xref table.' };
  }
  const header = text.slice(xrefOffset).match(/^xref\s+0 (\d+)\s/);
  if (!header) return { ok: false, error: 'Malformed xref header.' };
  const count = Number(header[1]);
  const entriesStart = xrefOffset + header[0].length;
  for (let index = 1; index < count; index += 1) {
    const entry = text.slice(entriesStart + index * 20, entriesStart + (index + 1) * 20);
    const offset = Number(entry.slice(0, 10));
    if (!Number.isInteger(offset) || !/^\d{10} 00000 n/.test(entry)) return { ok: false, error: `Bad xref entry ${index}.` };
    if (!text.startsWith(`${index} 0 obj`, offset)) return { ok: false, error: `xref entry ${index} points at the wrong bytes.` };
  }
  if (!text.endsWith('%%EOF\n') && !text.endsWith('%%EOF')) return { ok: false, error: 'Missing %%EOF.' };
  return { ok: true, objects: count - 1 };
};
