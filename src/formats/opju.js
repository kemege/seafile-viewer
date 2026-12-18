const marker = Buffer.from('PrvwOPJU');
const endHeader = Buffer.from([10, 0, 0, 0, 0, 10]);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngHeader = Buffer.from([0, 0, 0, 13, 73, 72, 68, 82]);
const markers = ['ResultsLog', 'FolderLastUsed', '<OriginStorage'];
const maxObjects = 500;
const maxPreviews = 256;

export class OpjuError extends Error {}

function sizeOrNull(bytes, offset, max) {
  const value = bytes.readBigUInt64LE(offset);
  return value <= BigInt(max) ? Number(value) : null;
}

function readHeader(bytes) {
  const newline = bytes.indexOf(10);
  const first = newline >= 0 && newline < 128 && /^CPYUA (\d+\.\d+) (\d+)\r?$/.exec(
    bytes.toString('latin1', 0, newline));
  if (!first) throw new OpjuError('找不到有效的 CPYUA 文件头。');
  for (let m = bytes.indexOf(marker, newline + 1); m !== -1; m = bytes.indexOf(marker, m + marker.length)) {
    const payload = m + 21;
    if (payload > bytes.length || bytes[m + 20] !== 10) continue;
    const size = bytes.readUInt32LE(m + 16);
    const end = payload + size;
    if (size < 0x23 || end + endHeader.length > bytes.length ||
        !bytes.subarray(end, end + endHeader.length).equals(endHeader)) continue;
    const version = bytes.readDoubleLE(payload + 0x1b);
    if (!Number.isFinite(version) || version <= 0) continue;
    return {
      formatToken: first[1], buildToken: first[2], version: version.toFixed(6),
      markerOffset: m, globalHeaderBytes: size, objectOffset: end + endHeader.length,
      indexOffset: bytes.readBigUInt64LE(m + 8).toString(),
      preambleStart: newline + 1
    };
  }
  throw new OpjuError('找不到有效的 PrvwOPJU 全局头，文件可能已截断或采用未知布局。');
}

function pngDimensions(bytes, offset, length) {
  if (length < 45 || !bytes.subarray(offset, offset + 8).equals(pngSignature) ||
      !bytes.subarray(offset + 8, offset + 16).equals(pngHeader)) return null;
  const width = bytes.readUInt32BE(offset + 16);
  const height = bytes.readUInt32BE(offset + 20);
  if (!width || !height || width * height > 4_000_000) return null;
  const end = offset + length;
  let hasData = false;
  for (let i = offset + 8; end - i >= 12;) {
    const size = bytes.readUInt32BE(i);
    if (size > end - i - 12) break;
    const kind = bytes.toString('latin1', i + 4, i + 8);
    i += size + 12;
    if (kind === 'IDAT') hasData = true;
    if (kind === 'IEND') return size === 0 && i === end && hasData ? { width, height } : null;
  }
  return null;
}

function readPreviews(bytes, header, warnings) {
  if (header.indexOffset === '0') return { previews: [], status: 'absent' };
  const start = Number(header.indexOffset);
  if (!Number.isSafeInteger(start) || start < header.objectOffset || start > bytes.length - 16) {
    warnings.push('预览索引偏移超出文件范围。');
    return { previews: [], status: 'invalid' };
  }
  const count = sizeOrNull(bytes, start, maxPreviews);
  const tableSize = bytes.readUInt32LE(start + 12);
  const end = start + 16 + tableSize;
  if (count === null || tableSize !== count * 16 || end > bytes.length) {
    warnings.push('预览索引条目数、长度或边界无效。');
    return { previews: [], status: 'invalid' };
  }
  const previews = [];
  for (let i = 0; i < count; i++) {
    const entry = start + 16 + i * 16;
    const offset = sizeOrNull(bytes, entry, bytes.length);
    const length = sizeOrNull(bytes, entry + 8, 4 * 1024 * 1024);
    if (offset === null || offset < header.objectOffset || length === null || length > bytes.length - offset ||
        (offset < end && offset + length > start)) continue;
    if (previews.some((p) => p.offset < offset + length && offset < p.offset + p.length)) continue;
    const dimensions = pngDimensions(bytes, offset, length);
    if (dimensions) previews.push({ index: i + 1, offset, length, ...dimensions });
  }
  const invalid = count - previews.length;
  if (invalid) warnings.push('已跳过 ' + invalid + ' 张无效、重叠或超出预览上限的 PNG。');
  return { index: { start, end, entries: count }, previews, status: invalid ? 'partial' : 'present' };
}

function* objectRegions(size, start, index, previews) {
  const excluded = previews.map(({ offset, length }) => [offset, offset + length]);
  if (index) excluded.push([index.start, index.end]);
  for (const [left, right] of excluded.sort((a, b) => a[0] - b[0])) {
    if (left > start) yield [start, left];
    start = Math.max(start, right);
  }
  if (start < size) yield [start, size];
}

function scanObjects(bytes, regions, warnings) {
  const pages = [], sheets = new Map(), names = [];
  const projectMarkers = Object.fromEntries(markers.map((key) => [key, []]));
  let truncated = false;
  function append(collection, item) {
    if (collection.length < maxObjects) collection.push(item);
    else truncated = true;
  }
  for (const [start, end] of regions) {
    const text = bytes.toString('latin1', start, end);
    const pageRecord = /\x80(?:[\x01-\x7f]|[\x80-\xff][\x01-\x7f])([\x03-\x41])\x00\x00([A-Za-z_][A-Za-z0-9_]{0,62})([\x90\x91])\x0c/g;
    for (const match of text.matchAll(pageRecord)) {
      const [, size, name, kind] = match;
      if (size.charCodeAt(0) !== name.length + 2) continue;
      const recordOffset = start + match.index;
      append(pages, { name, type: kind === '\x90' ? 'graph' : 'workbook', recordOffset,
        offset: recordOffset + match[0].length - name.length - 2, sheets: [], columns: [] });
    }
    const nameRecord = /(?=([\x80-\x9f]([\x01-\x7f])((?:Book\d+_[A-Za-z][A-Za-z0-9_]*|Sheet\d+|VM\d+(?:__\d+)?))))/g;
    for (const match of text.matchAll(nameRecord)) {
      const [, , size, name] = match;
      if (size.charCodeAt(0) !== name.length) continue;
      const offset = start + match.index + 2;
      if (name.startsWith('Sheet')) {
        if (sheets.size < maxObjects) sheets.set(offset, { name, offset });
        else truncated = true;
      } else append(names, { name, offset, type: name.startsWith('Book') ? 'column' : 'virtual' });
    }
    // Some worksheet names live at the end of a ULEB128-length record header.
    const sheetRecord = /(?=\x0a\x00\x80([\x01-\x7f]|[\x80-\xff][\x01-\x7f]))/g;
    for (const match of text.matchAll(sheetRecord)) {
      const length = match[1].length === 1 ? match[1].charCodeAt(0) :
        (match[1].charCodeAt(0) & 127) + match[1].charCodeAt(1) * 128;
      if (length < 128 || length > 512) continue;
      const at = match.index + 3 + match[1].length + length;
      const size = text.charCodeAt(at);
      if (!(size > 0 && size <= 63 && text.slice(at + 1 + size, at + 3 + size) === '\x0a\x00')) continue;
      const name = text.slice(at + 1, at + 1 + size);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      const offset = start + at + 1;
      if (sheets.size < maxObjects) sheets.set(offset, { name, offset });
      else truncated = true;
    }
    for (const key of markers) {
      let offset = text.indexOf(key);
      while (offset !== -1 && projectMarkers[key].length < 64) {
        projectMarkers[key].push(start + offset);
        offset = text.indexOf(key, offset + key.length);
      }
    }
  }
  const unassignedSheets = [];
  let page = 0;
  for (const sheet of [...sheets.values()].sort((a, b) => a.offset - b.offset)) {
    while (page + 1 < pages.length && pages[page + 1].recordOffset < sheet.offset) page++;
    const owner = pages[page];
    if (owner?.type === 'workbook' && owner.offset < sheet.offset) owner.sheets.push(sheet);
    else unassignedSheets.push(sheet);
  }
  const workbooks = new Map();
  for (const book of pages.filter(({ type }) => type === 'workbook')) {
    const matches = workbooks.get(book.name) ?? [];
    matches.push(book);
    workbooks.set(book.name, matches);
  }
  const unassignedColumns = [];
  for (const column of names.filter(({ type }) => type === 'column')) {
    const matches = workbooks.get(column.name.split('_')[0]) ?? [];
    if (matches.length === 1) matches[0].columns.push(column);
    else unassignedColumns.push(column);
  }
  if (truncated) warnings.push('对象候选数量超出预览上限，已截断列表。');
  return { pages, unassignedSheets, unassignedColumns, projectMarkers,
    virtualNames: names.filter(({ type }) => type === 'virtual') };
}

function associatePreviews(previews, pages, indexStart) {
  const owners = new Map();
  let i = 0;
  for (const preview of [...previews].sort((a, b) => a.offset - b.offset)) {
    while (i + 1 < pages.length && pages[i + 1].recordOffset <= preview.offset) i++;
    const page = pages[i];
    const next = pages[i + 1]?.recordOffset ?? Infinity;
    const boundary = indexStart > page?.offset ? Math.min(next, indexStart) : next;
    if (!page || preview.offset <= page.offset || preview.offset + preview.length > boundary) continue;
    const group = owners.get(page.offset) ?? [];
    group.push(preview);
    owners.set(page.offset, group);
  }
  for (const [pageOffset, matches] of owners) {
    if (matches.length === 1) matches[0].pageOffset = pageOffset;
  }
}

function excerpts(bytes, regions) {
  const result = [];
  const utf8 = /(?:[\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}){8,1024}/g;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const [start, end] of regions) {
    const text = bytes.toString('latin1', start, end);
    for (const match of text.matchAll(utf8)) {
      const raw = match[0];
      const offset = start + match.index + (raw.length - raw.trimStart().length);
      let value;
      try { value = decoder.decode(bytes.subarray(start + match.index, start + match.index + raw.length)).trim(); }
      catch { continue; }
      if ((value.match(/\p{L}/gu) ?? []).length < 4) continue;
      result.push({ offset, text: Array.from(value).slice(0, 240).join('') });
      if (result.length === 80) return result;
    }
  }
  return result;
}

const cache = new WeakMap();
export function inspectOpju(bytes) {
  if (cache.has(bytes)) return cache.get(bytes);
  const header = readHeader(bytes);
  const warnings = [];
  const { index, previews, status } = readPreviews(bytes, header, warnings);
  const regions = [...objectRegions(bytes.length, header.objectOffset, index, previews)];
  const objects = scanObjects(bytes, regions, warnings);
  associatePreviews(previews, objects.pages, index?.start);
  const info = { header, size: bytes.length, previewStatus: status, previews, warnings,
    ...objects, excerpts: excerpts(bytes, [[header.preambleStart, header.markerOffset], ...regions]) };
  cache.set(bytes, info);
  return info;
}

export const opjuFormat = {
  extensions: ['opju'], limit: 24 * 1024 * 1024, modes: ['opju'], inspect: inspectOpju,
  previewImage(bytes, index) {
    const entry = inspectOpju(bytes).previews.find((preview) => preview.index === index);
    return entry && bytes.subarray(entry.offset, entry.offset + entry.length);
  }
};
