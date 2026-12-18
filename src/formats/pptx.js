import yauzl from 'yauzl';
import { SaxesParser } from 'saxes';
import { HttpError, readBytes } from '../seafile.js';

const thumbnailType = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail';
const relationshipsNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const cache = new WeakMap();

function thumbnailPart(bytes) {
  let target;
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? new TextDecoder('utf-16le', { fatal: true }).decode(bytes) :
    bytes[0] === 0xfe && bytes[1] === 0xff ? new TextDecoder('utf-16be', { fatal: true }).decode(bytes) :
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('Unexpected doctype'); });
  let depth = 0;
  parser.on('opentag', (tag) => {
    depth++;
    if (depth === 1 && (tag.local !== 'Relationships' || tag.uri !== relationshipsNs)) {
      throw new Error('Unexpected relationships root');
    }
    if (depth !== 2 || tag.local !== 'Relationship' || tag.uri !== relationshipsNs ||
        tag.attributes.Type?.value !== thumbnailType) return;
    const mode = tag.attributes.TargetMode?.value;
    if (mode && mode !== 'Internal') return;
    if (target !== undefined) throw new Error('Ambiguous thumbnail');
    target = tag.attributes.Target?.value ?? '';
  });
  parser.on('closetag', () => { depth--; });
  parser.write(text).close();
  if (target === undefined) return null;
  const segments = target.replace(/^\//, '').split('/').map(decodeURIComponent);
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\\/:?#\x00-\x1f\x7f]/.test(part))) {
    throw new Error('Invalid thumbnail part URI');
  }
  return segments.join('/');
}

async function readCover(bytes) {
  let zip;
  try {
    zip = await yauzl.fromBufferPromise(bytes, { autoClose: false, strictFileNames: true });
    if (zip.entryCount > 10_000) throw new Error('Too many ZIP entries');
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) throw new Error('Duplicate ZIP entry');
      entries.set(entry.fileName, entry);
    }
    async function part(entry, limit) {
      if (entry.uncompressedSize > limit) throw new Error('Part size limit exceeded');
      const stream = await zip.openReadStreamPromise(entry);
      return readBytes(stream, limit);
    }
    const relationships = entries.get('_rels/.rels');
    if (!relationships) throw new Error('Missing package relationships');
    const target = thumbnailPart(await part(relationships, 128 * 1024));
    if (!target) return { status: 'absent' };
    const entry = entries.get(target);
    if (!entry) return { status: 'missing' };
    const data = await part(entry, 4 * 1024 * 1024);
    const mime = data.subarray(0, 8).equals(pngSignature) ? 'image/png' :
      data[0] === 255 && data[1] === 216 && data[2] === 255 ? 'image/jpeg' : null;
    return mime ? { status: 'available', image: { data, mime } } : { status: 'unsupported' };
  } catch {
    throw new HttpError(422, 'PPTX 封面无法读取，文件包或封面关系无效。');
  } finally {
    zip?.close();
  }
}

function cover(bytes) {
  if (!cache.has(bytes)) cache.set(bytes, readCover(bytes));
  return cache.get(bytes);
}

export const pptxFormat = {
  extensions: ['pptx'], limit: 40 * 1024 * 1024, modes: ['pptx-cover'],
  async inspect(bytes) { return { status: (await cover(bytes)).status }; },
  async coverImage(bytes) { return (await cover(bytes)).image; }
};
