import { createServer } from 'node:http';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { HttpError, scopedPath, listDirectory, fileInfo, download, readBytes, checkRepository } from './seafile.js';
import { extension, formatFor, inspectText, tableSummary, parseOptions, plotSeries, sharedX } from './formats/index.js';
import { OpjuError } from './formats/opju.js';

const staticRoot = new URL('../public/', import.meta.url);
const MiB = 1024 * 1024;
const version = '2.0.0';
const headers = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
};
const mime = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', txt: 'text/plain; charset=utf-8' };

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
  res.end(JSON.stringify(value));
}

function publicRepo(repo) {
  return { id: repo.id, name: repo.name, rootPath: repo.rootPath, refreshSeconds: repo.refreshSeconds,
    status: repo.status };
}

async function requestData(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, '请提交 JSON 请求。');
  }
  if (Number(req.headers['content-length']) > 64 * 1024) throw new HttpError(413, '请求太大。');
  const body = await readBytes(req.iterator({ destroyOnReturn: false }), 64 * 1024);
  try { return JSON.parse(body.toString('utf8')); }
  catch { throw new HttpError(400, '请求不是有效的 JSON。'); }
}

class PreviewCache {
  entries = new Map();
  size = 0;

  get(key) {
    const bytes = this.entries.get(key);
    if (bytes) { this.entries.delete(key); this.entries.set(key, bytes); }
    return bytes;
  }

  remove(key) {
    const bytes = this.entries.get(key);
    if (bytes) { this.size -= bytes.length; this.entries.delete(key); }
  }

  set(key, bytes) {
    this.remove(key);
    while (this.size + bytes.length > 48 * MiB || this.entries.size >= 256) {
      this.remove(this.entries.keys().next().value);
    }
    this.entries.set(key, bytes);
    this.size += bytes.length;
  }
}

async function asset(req, res, path) {
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!/^(?:index\.html|styles\.css|js\/[a-z-]+\.js|vendor\/echarts(?:\.min\.js|-(?:LICENSE|NOTICE)\.txt))$/.test(name)) {
    throw new HttpError(404, '页面不存在。');
  }
  const file = new URL(name, staticRoot);
  const metadata = await stat(file).catch(() => null);
  if (!metadata?.isFile()) throw new HttpError(404, '静态资源不存在，请先运行 npm ci。');
  res.writeHead(200, { 'Content-Type': mime[extension(name)], 'Content-Length': metadata.size,
    'Cache-Control': name.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(file), res);
}

const repositoryRoute = /^\/api\/repositories\/([a-z0-9_-]+)\/(status|entries|file-info|view-modes|preview-image|image|content)$/i;

function failureDetails(error) {
  if (error instanceof HttpError) return { status: error.status, ...error.diagnostic };
  if (error instanceof OpjuError) return { status: 422 };
  return error.name === 'TimeoutError' ? { status: 504, reason: 'request_timeout' } : { status: 500 };
}

function logFailure(event, context, error) {
  console.warn(JSON.stringify({ event, ...context, ...failureDetails(error) }));
}

export function createViewer(repositories, reportFailure = logFailure) {
  const cache = new PreviewCache();
  let active = 0;
  function repository(id) {
    if (typeof id !== 'string' || !repositories.has(id)) throw new HttpError(404, '该仓库未配置。');
    return repositories.get(id);
  }

  async function preview(repo, path, signal) {
    const name = path.split('/').at(-1);
    const format = formatFor(name);
    if (!format) return { name, modes: [] };
    const info = await fileInfo(repo, path, signal);
    if (info.size > format.limit) throw new HttpError(413, '文件超过预览上限，可下载原件。');
    const key = info.id || info.mtime != null ? JSON.stringify([repo.id, path, info.id, info.size, info.mtime]) : null;
    let bytes = key ? cache.get(key) : undefined;
    if (!bytes) {
      const response = await download(repo, path, signal);
      if (Number(response.headers.get('content-length')) > format.limit) {
        await response.body?.cancel();
        throw new HttpError(413, '文件超过预览上限，可下载原件。');
      }
      bytes = await readBytes(response.body, format.limit);
      if (key) cache.set(key, bytes);
    }
    if (format.matches && !format.matches(bytes, extension(name))) throw new HttpError(415, '图片内容与格式不符。');
    return { name, info, format, bytes, modes: format.modes };
  }

  async function dataset(input, signal, includePreview) {
    if (!input || typeof input !== 'object') throw new HttpError(400, '缺少数据文件。');
    const repo = repository(input.repoId);
    const file = await preview(repo, scopedPath(repo, input.path), signal);
    if (!file.modes.includes('text')) throw new HttpError(415, '此格式不支持文本解析。');
    const result = inspectText(file.bytes, file.name, parseOptions(input.options), includePreview);
    return { ...result, info: file.info };
  }

  async function route(req, res, url, signal) {
    const path = url.pathname, method = req.method;
    const get = method === 'GET';
    if (get && path === '/api/health') return json(res, 200, { ok: true });
    if (get && path === '/api/version') return json(res, 200, { version });
    if (get && path === '/api/capabilities') return json(res, 200, { chartExport: ['png', 'svg'], presentation: false, opju: true });
    if (get && path === '/api/repositories') return json(res, 200, { repositories: [...repositories.values()].map(publicRepo) });

    const match = repositoryRoute.exec(path);
    if (get && match) {
      const repo = repository(match[1]);
      const action = match[2];
      if (action === 'status') {
        const status = await checkRepository(repo, (error) => reportFailure('repository_check_failed', { repoId: repo.id }, error));
        return json(res, 200, status);
      }
      const target = scopedPath(repo, url.searchParams.get('path') ?? (action === 'entries' ? repo.rootPath : null));
      if (action === 'entries') {
        const entries = await listDirectory(repo, target, signal);
        return json(res, 200, { entries: entries.map((entry) => ({
          ...entry, comparable: entry.type === 'file' && !!formatFor(entry.name)?.comparable
        })) });
      }
      if (action === 'file-info') return json(res, 200, await fileInfo(repo, target, signal));
      if (action === 'content') {
        const info = await fileInfo(repo, target, signal);
        const limit = 128 * MiB;
        if (info.size > limit) throw new HttpError(413, '原件超过下载上限。');
        const response = await download(repo, target, signal);
        if (Number(response.headers.get('content-length')) > limit) {
          await response.body?.cancel();
          throw new HttpError(413, '原件超过下载上限。');
        }
        const filename = encodeURIComponent(info.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store',
          'Content-Disposition': "attachment; filename*=UTF-8''" + filename });
        let sent = 0;
        const enforceLimit = new Transform({ transform(chunk, encoding, done) {
          sent += chunk.length;
          if (sent > limit) return done(new Error('下载超过限制'));
          done(null, chunk);
        } });
        if (response.body) await pipeline(Readable.fromWeb(response.body), enforceLimit, res, { signal });
        else res.end();
        return;
      }
      const file = await preview(repo, target, signal);
      if (action === 'preview-image') {
        if (!file.format?.previewImage) throw new HttpError(415, '此格式不支持内嵌图片。');
        const index = url.searchParams.get('index');
        if (!/^[1-9]\d{0,5}$/.test(index ?? '')) throw new HttpError(400, '内嵌图片序号无效。');
        const png = file.format.previewImage(file.bytes, Number(index));
        if (!png) throw new HttpError(404, '找不到该内嵌预览。');
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, no-store' });
        return res.end(png);
      }
      if (action === 'image') {
        if (file.format?.coverImage) {
          const image = await file.format.coverImage(file.bytes);
          if (!image) throw new HttpError(404, '找不到可显示的 PPTX 封面。');
          res.writeHead(200, { 'Content-Type': image.mime, 'Content-Length': image.data.length, 'Cache-Control': 'private, no-store' });
          return res.end(image.data);
        }
        if (!file.modes.includes('image')) throw new HttpError(415, '此格式不支持图片预览。');
        res.writeHead(200, { 'Content-Type': file.format.mime(extension(file.name)), 'Cache-Control': 'private, no-store' });
        return res.end(file.bytes);
      }
      const result = file.modes.includes('text') ? inspectText(file.bytes, file.name, parseOptions()) : file;
      return json(res, 200, { modes: result.modes, extension: extension(file.name),
        comparable: !!file.format?.comparable, info: file.info, details: await file.format?.inspect?.(file.bytes) });
    }

    if (method === 'POST' && ['/api/datasets/inspect', '/api/datasets/preview', '/api/datasets/compare'].includes(path)) {
      const input = await requestData(req);
      if (path !== '/api/datasets/compare') {
        const result = await dataset(input, signal, true);
        return json(res, 200, { ...result, table: tableSummary(result.table) });
      }
      if (!input || !Array.isArray(input.files) || !input.files.length || input.files.length > 8 ||
          !Number.isInteger(input.x) || input.x < 0 || !Number.isInteger(input.y) || input.y < 0 ||
          !['overlay', 'exact'].includes(input.alignment ?? 'overlay')) throw new HttpError(400, '对比参数无效。');
      const { x, y, alignment } = input;
      let options = parseOptions(input.options);
      let comparedCells = 0;
      const loaded = [];
      for (const file of input.files) {
        if (!file || typeof file.path !== 'string') throw new HttpError(400, '缺少数据文件。');
        const name = file.path.split('/').at(-1);
        let data;
        try { data = await dataset({ repoId: file.repoId, path: file.path, options }, signal, false); }
        catch (error) {
          if (!(error instanceof HttpError)) throw error;
          throw new HttpError(error.status, name + '：' + error.message, error.diagnostic);
        }
        const { table } = data;
        if (!table?.numericColumns.includes(x) || !table.numericColumns.includes(y) ||
            (loaded.length && table.columns.length !== loaded[0].table.columns.length)) {
          throw new HttpError(400, name + '：列结构或所选数值列与第一个文件不一致。');
        }
        if (!loaded.length) options = {
          encoding: data.encoding,
          separator: table.separator ?? options.separator,
          header: typeof table.hasHeader === 'boolean' ? (table.hasHeader ? 'yes' : 'no') : options.header
        };
        for (const row of table.rows) comparedCells += row.length;
        if (comparedCells > 1_200_000) throw new HttpError(413, '对比数据超过解析上限，请减少文件数量。');
        loaded.push({ table, x });
      }
      const common = alignment === 'exact' && loaded.length > 1 ? sharedX(loaded) : undefined;
      return json(res, 200, { commonCount: common?.size, series: loaded.map(({ table }) =>
        plotSeries(table, x, y, alignment, common)) });
    }
    if ((get || method === 'HEAD') && !path.startsWith('/api/')) return asset(req, res, path);
    throw new HttpError(404, '接口不存在。');
  }

  return createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, async (req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    let url;
    try { url = new URL(req.url ?? '/', 'http://viewer.invalid'); }
    catch { return json(res, 400, { error: '请求地址无效。' }); }
    const costly = url.pathname.startsWith('/api/') && !['/api/health', '/api/version', '/api/capabilities',
      '/api/repositories'].includes(url.pathname);
    if (costly && active >= 4) {
      res.setHeader('Retry-After', '3');
      return json(res, 503, { error: '服务繁忙，请稍后重试。' });
    }
    if (costly) active++;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      await route(req, res, url, AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]));
    } catch (error) {
      if (!controller.signal.aborted && failureDetails(error).status >= 500) {
        const match = repositoryRoute.exec(url.pathname);
        const repo = match && repositories.get(match[1]);
        reportFailure('request_failed', repo ? { repoId: repo.id, operation: match[2] } : {}, error);
      }
      if (res.headersSent || res.destroyed) { if (!res.writableEnded) res.destroy(); }
      else if (error instanceof HttpError) json(res, error.status, { error: error.message });
      else if (error instanceof OpjuError) json(res, 422, { error: error.message });
      else if (error.name === 'TimeoutError') json(res, 504, { error: '请求超时。' });
      else json(res, 500, { error: '查看器无法处理请求。' });
    } finally {
      if (costly) active--;
    }
  });
}

async function main() {
  const configFile = process.env.VIEWER_CONFIG ?? 'config.json';
  let repositories;
  try {
    repositories = await loadConfig(configFile);
  } catch (error) {
    throw new Error(`读取配置 ${configFile} 失败：${error.message}`);
  }
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT 必须是 0 到 65535 之间的整数。');
  }
  const server = createViewer(repositories);
  await once(server.listen(port, host), 'listening');
  console.log(`Seafile Viewer listening on http://${host}:${server.address().port}`);
  const pending = [...repositories.values()];
  const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (pending.length) {
      const repo = pending.pop();
      await checkRepository(repo, (error) => logFailure('repository_check_failed', { repoId: repo.id }, error));
    }
  });
  try {
    await Promise.all(workers);
  } catch (error) {
    server.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`启动失败：${error.message}`);
    process.exitCode = 1;
  });
}
