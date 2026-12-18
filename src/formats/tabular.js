const maxCells = 600_000;
const numericPattern = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const separators = { comma: ',', tab: '\t', semicolon: ';', whitespace: 'whitespace' };

function readRows(text, separator, rowLimit = Infinity) {
  const rows = [];
  let row = [], cell = '', quoted = false, cells = 0, stopped = false;
  const spaceSeparated = separator === 'whitespace';
  function finishRow() {
    if (cell || row.length) row.push(cell);
    if (row.some((value) => value.trim())) {
      if (cells + row.length > maxCells || rows.length >= rowLimit) {
        stopped = true;
        return;
      }
      cells += row.length;
      rows.push(row);
    }
    row = [];
    cell = '';
  }
  for (let i = 0; i < text.length && !stopped; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if ((char === '\n' || char === '\r')) {
      finishRow();
      if (char === '\r' && text[i + 1] === '\n') i++;
    } else if (spaceSeparated ? char === ' ' || char === '\t' : char === separator) {
      if (!spaceSeparated || cell.length > 0) row.push(cell);
      cell = '';
    } else if (char === '"' && !cell.length) {
      quoted = true;
    } else {
      cell += char;
    }
  }
  if (!stopped) finishRow();
  return { rows, stopped, malformed: quoted && !stopped };
}

export function numberValue(input) {
  const value = input?.trim() ?? '';
  const number = numericPattern.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

function detectSeparator(text, extension) {
  if (extension === 'csv') return 'comma';
  if (extension === 'tsv') return 'tab';
  let best = 'whitespace';
  let score = 0;
  for (const [id, separator] of Object.entries(separators)) {
    const { rows } = readRows(text, separator, 12);
    if (rows.length < 2 || rows[0].length < 2) continue;
    const sameWidth = rows.filter((row) => row.length === rows[0].length).length;
    const numeric = rows.slice(1).flat().filter((cell) => numberValue(cell) !== null).length;
    const weight = sameWidth >= rows.length * .75 ? sameWidth * 2 + numeric / Math.max(1, rows.length) : 0;
    if (weight > score) { best = id; score = weight; }
  }
  return best;
}

export function parseTable(text, extension, options) {
  const separator = options.separator === 'auto' ? detectSeparator(text, extension) : options.separator;
  const { rows, stopped, malformed } = readRows(text, separators[separator]);
  const first = rows[0] ?? [];
  const followingHasNumbers = rows.slice(1, 12).some((row) => row.some((cell) => numberValue(cell) !== null));
  const hasHeader = options.header === 'yes' || (options.header === 'auto' &&
    first.some((cell) => cell.trim() && numberValue(cell) === null) && followingHasNumbers);
  let width = 0;
  for (const row of rows) width = Math.max(width, row.length);
  const visibleWidth = Math.min(width, 128);
  const columns = Array.from({ length: visibleWidth }, (_, i) =>
    (hasHeader ? first[i]?.trim().slice(0, 200) : '') || `列 ${i + 1}`);
  if (hasHeader) rows.shift();
  const numericColumns = new Set();
  let uneven = false;
  for (const row of rows) {
    if (row.length !== first.length) uneven = true;
    for (let i = 0; i < Math.min(visibleWidth, row.length); i++) {
      if (!numericColumns.has(i) && numberValue(row[i]) !== null) numericColumns.add(i);
    }
  }
  return { rows, columns, numericColumns: [...numericColumns].sort((a, b) => a - b),
    separator, hasHeader, limited: stopped || width > visibleWidth,
    warning: malformed ? '检测到未闭合的引号，请核对源文件。' : uneven ? '各行列数不一致，请核对分隔符。' : '' };
}

export function extractSeries(rows, x, y, cap = 6000, alignment = 'overlay') {
  let points = [];
  let invalidX = 0, missingY = 0, valid = 0;
  for (const row of rows) {
    const px = numberValue(row[x]);
    const py = numberValue(row[y]);
    if (px === null) { invalidX++; continue; }
    if (py === null) missingY++;
    else valid++;
    points.push([px, py]);
  }
  let duplicateX = 0;
  if (alignment === 'exact') {
    const byX = new Map(points);
    duplicateX = points.length - byX.size;
    points = [...byX].sort(([a], [b]) => a - b);
  }
  const stats = { invalidX, missingY, valid, ...(duplicateX ? { duplicateX } : {}) };
  if (points.length <= cap) return { points, ...stats, sampled: false };

  // Retain local extrema and a gap marker per bucket, in original row order.
  const result = [points[0]];
  const bucket = Math.ceil((points.length - 2) / Math.max(1, Math.floor((cap - 2) / 3)));
  for (let start = 1; start < points.length - 1; start += bucket) {
    let min = -1, max = -1, gap = -1;
    for (let i = start; i < Math.min(start + bucket, points.length - 1); i++) {
      const y = points[i][1];
      if (y === null) { if (gap === -1) gap = i; continue; }
      if (min === -1 || y < points[min][1]) min = i;
      if (max === -1 || y > points[max][1]) max = i;
    }
    for (const i of [...new Set([min, max, gap])].sort((a, b) => a - b)) {
      if (i >= 0) result.push(points[i]);
    }
  }
  result.push(points.at(-1));
  return { points: result, ...stats, sampled: true };
}

export function parseJsonTable(text) {
  let records;
  try { records = JSON.parse(text); } catch { return undefined; }
  if (!Array.isArray(records) || !records.length ||
      !records.every((row) => Array.isArray(row) || (row && typeof row === 'object'))) return undefined;
  const columns = new Set();
  let limited = false;
  for (const row of records) {
    for (const key of Object.keys(row)) {
      if (!columns.has(key) && columns.size === 128) { limited = true; break; }
      columns.add(key);
    }
    if (limited) break;
  }
  const keys = [...columns];
  const numeric = new Set();
  const rows = [];
  const limit = Math.floor(maxCells / Math.max(1, keys.length));
  for (const record of records.slice(0, limit)) {
    rows.push(keys.map((key, index) => {
      const value = Object.hasOwn(record, key) ? record[key] : null;
      if (typeof value === 'number' && Number.isFinite(value)) numeric.add(index);
      if (value === null) return '';
      return typeof value === 'object' ? JSON.stringify(value).slice(0, 400) : String(value);
    }));
  }
  // Accept numeric strings using the same rules as delimited files.
  rows.forEach((row) => row.forEach((cell, i) => { if (!numeric.has(i) && numberValue(cell) !== null) numeric.add(i); }));
  return { rows, columns: keys.map((key) => key.slice(0, 200)), numericColumns: [...numeric].sort((a, b) => a - b),
    limited: limited || records.length > limit };
}
