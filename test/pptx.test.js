import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { pptxFormat } from '../src/formats/pptx.js';
import { pixelPng } from '../fixtures/opju.js';

function storedZip(files) {
  const locals = [], directory = [];
  let offset = 0;
  for (const [name, data] of files) {
    const filename = Buffer.from(name);
    const body = Buffer.from(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, filename, body);
    directory.push(entry, filename);
    offset += local.length + filename.length + body.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const ns = 'http://schemas.openxmlformats.org/package/2006/relationships';
function fixture(target, { mode = 'Internal', image = pixelPng, imagePath = 'docProps/deck cover.png' } = {}) {
  const relation = target === undefined ? '' :
    '<r:Relationship Id="t1" Type="' + ns + '/metadata/thumbnail" Target="' + target + '" TargetMode="' + mode + '"/>';
  return storedZip([
    ['_rels/.rels', '<r:Relationships xmlns:r="' + ns + '">' + relation + '</r:Relationships>'],
    ['ppt/presentation.xml', 'unused: this part is not XML'],
    ['docProps/thumbnail.jpeg', 'unused: filename is not a substitute for the relationship'],
    [imagePath, image]
  ]);
}

test('PPTX displays only the package thumbnail relationship target', async () => {
  const bytes = fixture('/docProps/deck%20cover.png');
  assert.deepEqual(await pptxFormat.inspect(bytes), { status: 'available' });
  assert.deepEqual(await pptxFormat.coverImage(bytes), { data: pixelPng, mime: 'image/png' });
});

test('PPTX handles absent, missing, unsupported, and invalid cover relationships', async () => {
  assert.deepEqual(await pptxFormat.inspect(fixture()), { status: 'absent' });
  assert.deepEqual(await pptxFormat.inspect(fixture('https://example.invalid/a', { mode: 'External' })), { status: 'absent' });
  assert.deepEqual(await pptxFormat.inspect(fixture('docProps/missing.png')), { status: 'missing' });
  assert.deepEqual(await pptxFormat.inspect(fixture('docProps/deck%20cover.png', { image: '<svg/>' })), { status: 'unsupported' });
  await assert.rejects(pptxFormat.inspect(fixture('../cover.png')), { status: 422 });
  await assert.rejects(pptxFormat.inspect(Buffer.from('not a ZIP')), { status: 422 });
});
