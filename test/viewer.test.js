import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createViewer } from '../src/server.js';
import { loadConfig, repositoryPath } from '../src/config.js';
import { checkRepository, scopedPath } from '../src/seafile.js';
import { parseOptions, inspectText, sharedX, plotSeries } from '../src/formats/index.js';
import { extractSeries } from '../src/formats/tabular.js';
import { opjuFixture, pixelPng } from '../fixtures/opju.js';

test('configuration uses an environment token and validates the directory boundary', async () => {
  const configured = await loadConfig(new URL('../config.example.json', import.meta.url),
    { SEAFILE_REPO_A_TOKEN: 'test-only-token' });
  const repo = configured.get('lab-a');
  assert.equal(repo.token, 'test-only-token');
  assert.equal(repo.refreshSeconds, 30);
  assert.equal(repositoryPath('//测量//记录'), '/测量/记录');
  assert.throws(() => repositoryPath('/a/../b'));
  assert.throws(() => scopedPath({ rootPath: '/lab' }, '/laboratory/run.csv'), { status: 403 });
});

test('backend declares supported modes for CSV, mixed text, JSON and images', () => {
  const options = parseOptions();
  assert.deepEqual(inspectText(Buffer.from('x,y\n0,1\n1,\n'), 'test.csv', options).modes, ['table', 'text', 'plot']);
  assert.deepEqual(inspectText(Buffer.from('ordinary text'), 'notes.txt', options).modes, ['text']);
  const json = inspectText(Buffer.from('[{"x":0,"y":2},{"x":1,"y":3}]'), 'data.json', options);
  assert.deepEqual(json.modes, ['json', 'tree', 'text', 'table', 'plot']);
  assert.deepEqual(json.table.columns, ['x', 'y']);
  assert.throws(() => parseOptions({ encoding: 'invalid' }), { status: 400 });
});

test('common X alignment is an intersection, preserves missing samples and downsamples peaks', () => {
  const inspect = (source) => inspectText(Buffer.from(source), 'data.csv', parseOptions()).table;
  const a = inspect('x,y\n1,10\n2,20\n3,\n2,99\n');
  const b = inspect('x,y\n0,3\n3,30\n2,60\n');
  const xs = sharedX([{ table: a, x: 0 }, { table: b, x: 0 }]);
  assert.deepEqual([...xs].sort(), [2, 3]);
  assert.deepEqual(plotSeries(a, 0, 1, 'exact', xs).points, [[2, 99], [3, null]]);
  const points = Array.from({ length: 10000 }, (_, i) => [String(i), i === 50 ? '999' : '1']);
  const sampled = extractSeries(points, 0, 1, 100);
  assert.ok(sampled.sampled && sampled.points.length <= 100);
  assert.ok(sampled.points.some(([, y]) => y === 999));
});

async function listen(server, t) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('viewer proxies only scoped Seafile data, caches by version and keeps credentials and links server-side', async (t) => {
  const source = 'x,y\n1,2\n2,4\n';
  let downloads = 0, storageCredentials = 0, rejectedCredentials = 0, revision = 'v1';
  const origin = await listen(createServer((req, res) => {
    const url = new URL(req.url, 'http://test.invalid');
    const send = (value) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (url.pathname === '/api2/server-info/') return send({ version: '11.0.8' });
    if (url.pathname.startsWith('/seafhttp/files/fake-link/')) {
      downloads++;
      if (req.headers.authorization) storageCredentials++;
      const filename = url.pathname.split('/').at(-1);
      const contents = {
        'pixel.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        'project.opju': opjuFixture(),
        // The extension suggests tabs and the header looks numeric. Both must follow the first file.
        'shared.tsv': '8,9\n1,12\n2,14\n',
        'mismatch.csv': 'x,y,z\n1,12,20\n2,14,21\n'
      };
      res.end(contents[filename] ?? source);
      return;
    }
    if (req.headers.authorization !== 'Bearer fake-test-token') {
      rejectedCredentials++;
      res.writeHead(401).end();
      return;
    }
    const size = Buffer.byteLength(source);
    if (url.pathname.endsWith('/repo-info/')) return send({ repo_name: 'test' });
    if (url.pathname.endsWith('/dir/')) {
      if (url.searchParams.get('path') === '/lab/upstream-failure') {
        res.writeHead(503).end('sensitive upstream detail');
        return;
      }
      return send({ dirent_list: [{ type: 'file', name: 'data.csv', id: revision, mtime: 10, size }] });
    }
    if (url.pathname.endsWith('/file/')) return send({ id: revision, mtime: 10, size });
    if (url.pathname.endsWith('/download-link/')) {
      if (url.searchParams.get('path')?.endsWith('/blocked.csv')) return send('https://outside.example.test/data.csv');
      return send('/seafhttp/files/fake-link/' + url.searchParams.get('path').split('/').at(-1));
    }
    res.writeHead(404).end();
  }), t);
  const repos = new Map(['a', 'b'].map((id) => [id, {
    id, name: id, baseUrl: origin, token: 'fake-test-token', authScheme: 'Bearer',
    rootPath: '/lab', refreshSeconds: 30, downloadOrigins: new Set([origin]), status: { ready: false }
  }]));
  assert.deepEqual(await checkRepository(repos.get('a')), { ready: true, version: '11.0.8' });
  const failures = [];
  const viewer = await listen(createViewer(repos, (event, context, error) => {
    failures.push({ event, ...context, ...error.diagnostic });
  }), t);
  const get = (path) => fetch(viewer + path);
  const post = (action, data) => fetch(viewer + '/api/datasets/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });

  const page = await get('/');
  assert.match(await page.text(), /实验数据查看器/);
  const { repositories } = await (await get('/api/repositories')).json();
  assert.deepEqual(Object.keys(repositories[0]), ['id', 'name', 'rootPath', 'refreshSeconds', 'status']);
  assert.equal((await get('/api/repositories/a/entries?path=%2Foutside')).status, 403);
  const failed = await get('/api/repositories/a/entries?path=%2Flab%2Fupstream-failure');
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: 'Seafile 返回了异常响应。' });
  assert.deepEqual(failures[0], { event: 'request_failed', repoId: 'a', operation: 'entries',
    reason: 'upstream_http_status', upstreamStatus: 503 });
  assert.equal((await get('/api/repositories/a/entries?path=%2Flab%2F..%2Fother')).status, 400);
  const list = await (await get('/api/repositories/a/entries')).json();
  assert.equal(list.entries[0].comparable, true);
  const file = { repoId: 'a', path: '/lab/data.csv' };
  const modes = await (await get('/api/repositories/a/view-modes?path=%2Flab%2Fdata.csv')).json();
  assert.deepEqual(modes.modes, ['table', 'text', 'plot']);
  const parsed = await (await post('inspect', file)).json();
  assert.deepEqual(parsed.table.sample, [['1', '2'], ['2', '4']]);
  assert.equal(downloads, 1);
  revision = 'v2';
  await post('preview', file);
  assert.equal(downloads, 2);
  const files = [file, { repoId: 'b', path: '/lab/shared.tsv' }];
  const plots = await (await post('compare', { files, x: 0, y: 1, alignment: 'exact' })).json();
  assert.equal(plots.commonCount, 2);
  assert.deepEqual(plots.series.map(({ points }) => points), [[[1, 2], [2, 4]], [[1, 12], [2, 14]]]);
  const overlay = await (await post('compare', { files, x: 0, y: 1 })).json();
  assert.deepEqual(overlay.series[1].points, [[1, 12], [2, 14]]);
  const mismatch = await post('compare', { files: [file, { repoId: 'b', path: '/lab/mismatch.csv' }], x: 0, y: 1 });
  assert.equal(mismatch.status, 400);
  assert.match((await mismatch.json()).error, /mismatch\.csv/);
  const original = await get('/api/repositories/a/content?path=%2Flab%2Fdata.csv');
  assert.match(original.headers.get('Content-Disposition'), /^attachment/);
  assert.equal(await original.text(), source);
  const image = await get('/api/repositories/a/image?path=%2Flab%2Fpixel.png');
  assert.equal(image.headers.get('Content-Type'), 'image/png');
  assert.equal((await image.arrayBuffer()).byteLength, 8);
  assert.equal((await get('/api/repositories/a/image?path=%2Flab%2Fbad.png')).status, 415);
  const projectPath = 'path=%2Flab%2Fproject.opju';
  const descriptor = await (await get('/api/repositories/a/view-modes?' + projectPath)).json();
  assert.deepEqual(descriptor.modes, ['opju']);
  assert.equal(descriptor.details.header.version, '9.800200');
  assert.equal(descriptor.comparable, false);
  const thumbnailUrl = '/api/repositories/a/preview-image?' + projectPath + '&index=';
  const thumbnail = await get(thumbnailUrl + '1');
  assert.equal(thumbnail.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), pixelPng);
  assert.equal((await get(thumbnailUrl + '0')).status, 400);
  assert.equal((await get(thumbnailUrl + '3')).status, 404);
  assert.equal((await get('/api/repositories/a/view-modes?path=%2Flab%2Finvalid.opju')).status, 422);
  assert.equal((await get('/js/opju-viewer.js')).status, 200);
  assert.equal((await post('inspect', { repoId: 'a', path: '/lab/blocked.csv' })).status, 502);
  assert.equal(storageCredentials, 0);
  assert.equal(rejectedCredentials, 0);

  const frontend = await readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
  assert.equal(frontend.includes('/config.json'), false);
});
