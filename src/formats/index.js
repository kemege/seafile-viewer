import { decodeText, textPreview } from './text.js';
import { parseTable, extractSeries, parseJsonTable, numberValue } from './tabular.js';
import { HttpError } from '../seafile.js';
import { opjuFormat } from './opju.js';
import { pptxFormat } from './pptx.js';

const MiB = 1024 * 1024;
const raster = {
  png: ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))],
  jpg: ['image/jpeg', (b) => b[0] === 255 && b[1] === 216 && b[2] === 255],
  gif: ['image/gif', (b) => /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))],
  webp: ['image/webp', (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP']
};
raster.jpeg = raster.jpg;
export const defaults = { encoding: 'auto', separator: 'auto', header: 'auto' };

export function parseOptions(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, '解析参数无效。');
  const values = { ...defaults };
  const allowed = { encoding: ['auto', 'utf-8', 'gb18030'], separator: ['auto', 'comma', 'tab', 'semicolon', 'whitespace'],
    header: ['auto', 'yes', 'no'] };
  for (const [key, choices] of Object.entries(allowed)) {
    if (input[key] === undefined) continue;
    if (!choices.includes(input[key])) throw new HttpError(400, '解析参数无效。');
    values[key] = input[key];
  }
  return values;
}

const formats = [
  opjuFormat,
  pptxFormat,
  { extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'], limit: 24 * MiB, modes: ['image'],
    mime: (ext) => raster[ext][0], matches: (bytes, ext) => raster[ext][1](bytes) },
  { extensions: ['csv', 'tsv', 'txt', 'dat'], limit: 8 * MiB, modes: ['text'], comparable: true,
    parse: (text, ext, options) => parseTable(text, ext, options) },
  { extensions: ['json'], limit: 8 * MiB, modes: ['json', 'tree', 'text'], comparable: true,
    parse: (text) => parseJsonTable(text) },
  { extensions: ['md', 'markdown'], limit: 8 * MiB, modes: ['markdown', 'text'] },
  { extensions: ['log'], limit: 8 * MiB, modes: ['text'] }
];

export function extension(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

export function formatFor(name) {
  const ext = extension(name);
  return formats.find((format) => format.extensions.includes(ext));
}

export function inspectText(bytes, name, options, includePreview = true) {
  const format = formatFor(name);
  if (!format?.modes.includes('text')) throw new HttpError(415, '此格式不支持文本查看。');
  const ext = extension(name);
  const { text, encoding } = decodeText(bytes, options.encoding);
  const table = format.parse?.(text, ext, options);
  const modes = [...format.modes];
  if (table?.columns.length && (ext !== 'txt' ||
      (table.columns.length >= 2 && table.numericColumns.length > 0) || options.separator !== 'auto')) {
    if (ext === 'json') modes.push('table');
    else modes.unshift('table');
    if (table.numericColumns.length >= 2) modes.push('plot');
  }
  return {
    modes, encoding, table,
    ...(includePreview ? { raw: textPreview(text, false), formatted: ext === 'json' ? textPreview(text, true) : undefined } : {})
  };
}

export function tableSummary(table) {
  if (!table) return undefined;
  const { rows, ...metadata } = table;
  return { ...metadata, count: rows.length,
    sample: rows.slice(0, 200).map((row) => row.slice(0, 32).map((cell) => cell.slice(0, 400))) };
}

export function sharedX(datasets) {
  let common;
  for (const { table, x } of datasets) {
    const values = new Set();
    for (const row of table.rows) {
      const value = numberValue(row[x]);
      if (value !== null && (!common || common.has(value))) values.add(value);
    }
    common = values;
  }
  return common;
}

export function plotSeries(table, x, y, alignment, common) {
  const rows = common ? table.rows.filter((row) => common.has(numberValue(row[x]))) : table.rows;
  return { ...extractSeries(rows, x, y, 6000, alignment), limited: table.limited };
}
