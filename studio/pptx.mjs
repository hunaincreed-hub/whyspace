// Creator Studio — minimal, dependency-free PPTX writer.
//
// A .pptx file is an OPC package: a ZIP of XML parts. This module writes a
// spec-valid package with STORE (no compression) entries using only node:zlib
// for CRC-32 — no new npm dependencies, no child processes, fully unit
// testable. The part graph is the smallest set PowerPoint accepts:
//
//   [Content_Types].xml, _rels/.rels, docProps/{core,app}.xml,
//   ppt/presentation.xml + rels, ppt/slides/slideN.xml + rels,
//   ppt/slideLayouts/slideLayout1.xml + rels,
//   ppt/slideMasters/slideMaster1.xml + rels, ppt/theme/theme1.xml
//
// Slides use plain (non-placeholder) text shapes with explicit geometry, so
// no placeholder inheritance from the master is required. Every text run is
// XML-escaped; the deck is black-and-white neutral (theme inherits from the
// viewer's Office theme).

import { crc32 } from 'node:zlib';

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = {
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main'
};
const REL = {
  officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  coreProps: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  extProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
  slide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
  slideLayout: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
  slideMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
  theme: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme'
};
const CT = {
  presentation: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
  slide: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml',
  slideLayout: 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
  slideMaster: 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  coreProps: 'application/vnd.openxmlformats-package.core-properties+xml',
  extProps: 'application/vnd.openxmlformats-officedocument.extended-properties+xml'
};

export const escapeXml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

// --- ZIP (STORE method, deterministic timestamps) ---------------------------
// Local file header + central directory + EOCD, exactly per APPNOTE 6.3.x.
const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021; // 1980-01-01 — fixed so builds are byte-deterministic

const zipStore = (entries) => {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data) >>> 0;
    const size = data.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);          // version needed
    local.writeUInt16LE(0, 6);           // flags
    local.writeUInt16LE(0, 8);           // method: stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, data);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);            // version made by
    dir.writeUInt16LE(20, 6);            // version needed
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(0, 10);
    dir.writeUInt16LE(DOS_TIME, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(size, 20);
    dir.writeUInt32LE(size, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([dir, nameBytes]));

    offset += local.length + nameBytes.length + size;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
};

// --- OOXML parts ------------------------------------------------------------
const relsPart = (relationships) => XML_HEADER +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
    relationships.map(({ id, type, target }) =>
      `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')
  }</Relationships>`;

const contentTypesPart = (slideCount) => XML_HEADER +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/ppt/presentation.xml" ContentType="${CT.presentation}"/>` +
  `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="${CT.slideMaster}"/>` +
  `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="${CT.slideLayout}"/>` +
  `<Override PartName="/ppt/theme/theme1.xml" ContentType="${CT.theme}"/>` +
  Array.from({ length: slideCount }, (_, index) =>
    `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="${CT.slide}"/>`).join('') +
  `<Override PartName="/docProps/core.xml" ContentType="${CT.coreProps}"/>` +
  `<Override PartName="/docProps/app.xml" ContentType="${CT.extProps}"/>` +
  `</Types>`;

const presentationPart = (slideCount) => XML_HEADER +
  `<p:presentation xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">` +
  `<p:sldIdLst>${
    Array.from({ length: slideCount }, (_, index) =>
      `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join('')
  }</p:sldIdLst>` +
  `<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>` +
  `</p:presentation>`;

const presentationRels = (slideCount) => relsPart([
  ...Array.from({ length: slideCount }, (_, index) => ({
    id: `rId${index + 1}`, type: REL.slide, target: `slides/slide${index + 1}.xml`
  })),
  { id: `rId${slideCount + 1}`, type: REL.slideMaster, target: 'slideMasters/slideMaster1.xml' }
]);

// Plain (non-placeholder) shapes: explicit geometry, no inheritance needed.
const shape = ({ id, name, x, y, cx, cy, paragraphs }) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>` +
  `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
  `<p:txBody><a:bodyPr wrap="square" rtlCol="0"/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;

const titleParagraphs = (text) =>
  `<a:p><a:pPr algn="l"/><a:r><a:rPr lang="en-US" sz="3600" b="1" dirty="0"/><a:t>${escapeXml(text)}</a:t></a:r></a:p>`;

const bulletParagraphs = (lines) => lines.map((line) =>
  `<a:p><a:pPr marL="342900" indent="-342900"><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr>` +
  `<a:r><a:rPr lang="en-US" sz="1800" dirty="0"/><a:t>${escapeXml(line)}</a:t></a:r></a:p>`
).join('') || '<a:p><a:endParaRPr lang="en-US"/></a:p>';

const slidePart = ({ title, bullets }) => XML_HEADER +
  `<p:sld xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">` +
  `<p:cSld><p:spTree>` +
  `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
  shape({ id: 2, name: 'Title', x: 838200, y: 457200, cx: 10515600, cy: 1325563, paragraphs: titleParagraphs(title) }) +
  shape({ id: 3, name: 'Body', x: 838200, y: 1981200, cx: 10515600, cy: 4525463, paragraphs: bulletParagraphs(bullets) }) +
  `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;

const emptyTree = `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
  `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
  `</p:spTree></p:cSld>`;

const slideLayoutPart = XML_HEADER +
  `<p:sldLayout xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}" preserve="1">${emptyTree}<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

const slideMasterPart = XML_HEADER +
  `<p:sldMaster xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}">${emptyTree}` +
  `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
  `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
  `</p:sldMaster>`;

// Minimal but complete theme: clrScheme + fontScheme + fmtScheme (each style
// list with exactly three entries, as the schema requires).
const themePart = XML_HEADER +
  `<a:theme xmlns:a="${NS.a}" name="WHYspace"><a:themeElements>` +
  `<a:clrScheme name="Office">` +
  `<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>` +
  `<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>` +
  `</a:clrScheme>` +
  `<a:fontScheme name="Office">` +
  `<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
  `</a:fontScheme>` +
  `<a:fmtScheme name="Office">` +
  `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme></a:themeElements></a:theme>`;

const corePropsPart = (title, timestamp) => XML_HEADER +
  `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
  `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
  `xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
  `<dc:title>${escapeXml(title)}</dc:title><dc:creator>WHYspace Creator Studio</dc:creator>` +
  `<dcterms:created xsi:type="dcterms:W3CDTF">${timestamp}</dcterms:created>` +
  `<dcterms:modified xsi:type="dcterms:W3CDTF">${timestamp}</dcterms:modified>` +
  `</cp:coreProperties>`;

const appPropsPart = (slideCount) => XML_HEADER +
  `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
  `xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
  `<Application>WHYspace Creator Studio</Application><Slides>${slideCount}</Slides>` +
  `<Company>WHYspace</Company></Properties>`;

// --- Public API -------------------------------------------------------------
// `slides` is [{ title, bullets: string[] }]. The caller (the generation
// service) passes already-split content; this module only renders it.
export const buildPptx = ({ title = 'Presentation', slides = [], now = new Date() } = {}) => {
  const cleanSlides = slides
    .map((slide) => ({
      title: String(slide?.title || '').trim() || 'Untitled slide',
      bullets: (Array.isArray(slide?.bullets) ? slide.bullets : [])
        .map((line) => String(line).trim())
        .filter(Boolean)
        .slice(0, 12)
    }))
    .slice(0, 40);
  if (!cleanSlides.length) cleanSlides.push({ title: String(title).trim() || 'Untitled slide', bullets: [] });

  const timestamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesPart(cleanSlides.length), 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsPart([
      { id: 'rId1', type: REL.officeDocument, target: 'ppt/presentation.xml' },
      { id: 'rId2', type: REL.coreProps, target: 'docProps/core.xml' },
      { id: 'rId3', type: REL.extProps, target: 'docProps/app.xml' }
    ]), 'utf8') },
    { name: 'docProps/core.xml', data: Buffer.from(corePropsPart(title, timestamp), 'utf8') },
    { name: 'docProps/app.xml', data: Buffer.from(appPropsPart(cleanSlides.length), 'utf8') },
    { name: 'ppt/presentation.xml', data: Buffer.from(presentationPart(cleanSlides.length), 'utf8') },
    { name: 'ppt/_rels/presentation.xml.rels', data: Buffer.from(presentationRels(cleanSlides.length), 'utf8') },
    ...cleanSlides.flatMap((slide, index) => [
      { name: `ppt/slides/slide${index + 1}.xml`, data: Buffer.from(slidePart(slide), 'utf8') },
      { name: `ppt/slides/_rels/slide${index + 1}.xml.rels`, data: Buffer.from(relsPart([
        { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' }
      ]), 'utf8') }
    ]),
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: Buffer.from(slideLayoutPart, 'utf8') },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: Buffer.from(relsPart([
      { id: 'rId1', type: REL.slideMaster, target: '../slideMasters/slideMaster1.xml' }
    ]), 'utf8') },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: Buffer.from(slideMasterPart, 'utf8') },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: Buffer.from(relsPart([
      { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: REL.theme, target: '../theme/theme1.xml' }
    ]), 'utf8') },
    { name: 'ppt/theme/theme1.xml', data: Buffer.from(themePart, 'utf8') }
  ];

  return zipStore(entries);
};

// Parse helper for tests and verification: returns [{ name, data }] by
// walking local file headers (entries are STOREd, so data is inline).
export const unzipStore = (buffer) => {
  const entries = [];
  let offset = 0;
  while (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const size = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLen);
    const dataStart = offset + 30 + nameLen + extraLen;
    entries.push({ name, data: buffer.subarray(dataStart, dataStart + size) });
    offset = dataStart + size;
  }
  return entries;
};
