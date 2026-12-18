import { repositoryPath } from './config.js';

export class HttpError extends Error {
  constructor(status, message, diagnostic) {
    super(message);
    this.status = status;
    this.diagnostic = diagnostic;
  }
}

export function scopedPath(repo, path) {
  let canonical;
  try { canonical = repositoryPath(path); }
  catch { throw new HttpError(400, '仓库路径无效。'); }
  if (repo.rootPath !== '/' && canonical !== repo.rootPath && !canonical.startsWith(repo.rootPath + '/')) {
    throw new HttpError(403, '请求路径超出配置目录。');
  }
  return canonical;
}

export async function readBytes(stream, limit) {
  if (!stream) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '文件或请求超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function upstream(url, options, signal) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      redirect: 'manual', cache: 'no-store' });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error.name === 'TimeoutError') {
      throw new HttpError(504, 'Seafile 响应超时。', { reason: 'upstream_timeout' });
    }
    const code = error.cause?.code;
    throw new HttpError(502, '无法连接 Seafile。', {
      reason: 'upstream_connection',
      ...(/^[A-Z][A-Z0-9_]{1,63}$/.test(code ?? '') ? { code } : {})
    });
  }
}

async function checked(response) {
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 404) throw new HttpError(404, 'Seafile 中找不到仓库或文件。');
  if (response.status === 401 || response.status === 403) throw new HttpError(403, 'Seafile 拒绝读取，请检查仓库凭据。');
  throw new HttpError(502, 'Seafile 返回了异常响应。', {
    reason: 'upstream_http_status', upstreamStatus: response.status
  });
}

async function jsonResponse(response) {
  try { return JSON.parse((await readBytes(response.body, 8 * 1024 * 1024)).toString('utf8')); }
  catch (error) {
    throw new HttpError(502, 'Seafile 返回了无法读取的元数据。', {
      reason: error instanceof SyntaxError ? 'upstream_invalid_json' :
        error instanceof HttpError && error.status === 413 ? 'upstream_metadata_too_large' : 'upstream_body_read'
    });
  }
}

async function api(repo, endpoint, path, signal) {
  if (!repo.token) throw new HttpError(503, '此仓库尚未配置只读 Repo-Token。');
  const url = new URL(repo.baseUrl + '/api/v2.1/via-repo-token/' + endpoint + '/');
  if (path !== undefined) url.searchParams.set('path', path);
  return jsonResponse(await checked(await upstream(url, {
    headers: { Authorization: repo.authScheme + ' ' + repo.token }
  }, signal)));
}

export async function listDirectory(repo, path, signal) {
  const result = await api(repo, 'dir', path, signal);
  if (!Array.isArray(result?.dirent_list)) {
    throw new HttpError(502, 'Seafile 目录数据格式无效。', { reason: 'upstream_directory_shape' });
  }
  return result.dirent_list.filter((item) => item && ['dir', 'file'].includes(item.type) &&
    typeof item.name === 'string' && item.name && !['.', '..'].includes(item.name) &&
    !/[/\\\x00-\x1f\x7f]/.test(item.name)).map((item) => ({
    name: item.name, path: (path === '/' ? '' : path) + '/' + item.name, type: item.type,
    id: typeof item.id === 'string' ? item.id : null,
    size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : null,
    mtime: typeof item.mtime === 'number' || typeof item.mtime === 'string' ? item.mtime : null
  })).sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') ||
    a.name.localeCompare(b.name, 'zh-Hans', { numeric: true }));
}

export async function fileInfo(repo, path, signal) {
  if (path === repo.rootPath) throw new HttpError(400, '请选择文件。');
  const item = await api(repo, 'file', path, signal);
  if (!item || Array.isArray(item) || typeof item !== 'object') throw new HttpError(502, 'Seafile 文件信息无效。');
  return { name: path.split('/').at(-1), path, id: typeof item.id === 'string' ? item.id : null,
    size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : null,
    mtime: typeof item.mtime === 'number' || typeof item.mtime === 'string' ? item.mtime : null };
}

export async function download(repo, path, signal) {
  const link = await api(repo, 'download-link', path, signal);
  if (typeof link !== 'string') throw new HttpError(502, 'Seafile 未返回文件地址。');
  let target = link, base = repo.baseUrl + '/';
  for (let redirects = 0; redirects <= 3; redirects++) {
    let url;
    try { url = new URL(target, base); }
    catch { throw new HttpError(502, 'Seafile 返回了无效文件地址。'); }
    if (!repo.downloadOrigins.has(url.origin) || url.username || url.password) {
      throw new HttpError(502, '文件服务域名未列入仓库配置。');
    }
    const response = await upstream(url, {}, signal);
    if (![301, 302, 303, 307, 308].includes(response.status)) return checked(response);
    await response.body?.cancel();
    target = response.headers.get('Location');
    if (!target) break;
    base = url;
  }
  throw new HttpError(502, '文件下载重定向无效。');
}

export async function checkRepository(repo, onError) {
  const signal = AbortSignal.timeout(12_000);
  try {
    if (!repo.token) throw new HttpError(503, '此仓库尚未配置只读 Repo-Token。');
    const serverUrl = repo.baseUrl + '/api2/server-info/';
    let version;
    try {
      const result = await jsonResponse(await checked(await upstream(serverUrl, {}, signal)));
      if (typeof result?.version === 'string' && /^[0-9.]{1,24}$/.test(result.version)) version = result.version;
    } catch { /* Older installations may hide server info. Continue checking the repo. */ }
    await api(repo, 'repo-info', undefined, signal);
    await listDirectory(repo, repo.rootPath, signal);
    repo.status = { ready: true, version };
  } catch (error) {
    repo.status = { ready: false, message: error instanceof HttpError ? error.message : '仓库连接验证超时。' };
    onError?.(error);
  }
  return repo.status;
}
