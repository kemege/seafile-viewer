import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectOpju, opjuFormat, OpjuError } from '../src/formats/opju.js';
import { opjuFixture, pixelPng } from '../fixtures/opju.js';

test('OPJU matches previews by file offset while retaining index order', () => {
  const bytes = opjuFixture();
  const project = inspectOpju(bytes);
  assert.equal(project.header.version, '9.800200');
  assert.deepEqual(project.pages.map((p) => [p.name, p.type]), [['Book1', 'workbook'], ['Graph1', 'graph']]);
  assert.equal(project.pages[0].sheets[0].name, 'Sheet1');
  assert.deepEqual(project.previews.map((p) => p.pageOffset), [project.pages[1].offset, project.pages[0].offset]);
  assert.deepEqual(opjuFormat.previewImage(bytes, 1), pixelPng);
  assert.equal(opjuFormat.previewImage(bytes, 3), undefined);
});

test('OPJU retains project metadata for absent, damaged and ambiguous previews', () => {
  assert.equal(inspectOpju(opjuFixture({ noPreviews: true })).previewStatus, 'absent');
  const invalid = inspectOpju(opjuFixture({ count: Number.MAX_SAFE_INTEGER }));
  assert.equal(invalid.previewStatus, 'invalid');
  assert.equal(invalid.pages.length, 2);
  const bytes = opjuFixture();
  const secondPng = bytes.lastIndexOf(pixelPng);
  bytes[secondPng] = 0;
  const partial = inspectOpju(bytes);
  assert.equal(partial.previewStatus, 'partial');
  assert.equal(partial.previews.length, 1);
  assert.equal(partial.previews[0].index, 2);
  const ambiguous = inspectOpju(opjuFixture({ ambiguous: true }));
  assert.equal(ambiguous.previews.length, 2);
  assert.ok(ambiguous.previews.every((p) => p.pageOffset === undefined));
  assert.throws(() => inspectOpju(opjuFixture().subarray(0, 100)), OpjuError);
  assert.throws(() => inspectOpju(Buffer.from('not an OPJU file')), OpjuError);
});
