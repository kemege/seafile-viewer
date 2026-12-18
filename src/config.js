import { readFile } from 'node:fs/promises';

export function repositoryPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 ||
      /[\\\x00-\x1f\x7f]/.test(value)) throw new Error('仓库路径无效。');
  const parts = value.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) throw new Error('仓库路径无效。');
  return '/' + parts.join('/');
}

function address(value, originOnly = false) {
  if (typeof value !== 'string') throw new Error('缺少 HTTPS 地址。');
  let url;
  try { url = new URL(value); }
  catch { throw new Error('地址不是有效的 URL。'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || (originOnly && url.pathname !== '/')) {
    throw new Error('仓库地址须为有效 HTTPS URL。');
  }
  return url;
}

export async function loadConfig(file, env = process.env) {
  const source = await readFile(file, 'utf8');
  let input;
  try {
    input = JSON.parse(source);
  } catch (error) {
    // JSON.parse can quote input values in its error message.
    const location = /\(line (\d+) column (\d+)\)$/.exec(error.message);
    const detail = location ? `（第 ${location[1]} 行，第 ${location[2]} 列）` :
      error.message === 'Unexpected end of JSON input' ? '（文件为空或内容未结束）' : '';
    throw new Error(`配置文件的 JSON 格式无效${detail}。`);
  }
  if (!Array.isArray(input?.repositories)) throw new Error('repositories 必须是数组。');
  const repositories = new Map();
  const ids = new Set();
  for (const row of input.repositories) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('repositories 的每项必须是对象。');
    const { id, name, base_url, token_env, root_path = '/', refresh_interval = 30,
      enabled = true, auth_scheme = 'Bearer', download_origins = [] } = row;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id ?? '') || ids.has(id) ||
        typeof id !== 'string' || typeof name !== 'string' || !name.trim() ||
        typeof enabled !== 'boolean') throw new Error('仓库 ID、名称或启用状态无效。');
    ids.add(id);
    if (!enabled) continue;
    const configError = (field, message) => new Error(`仓库 ${id} 的 ${field}：${message}`);
    if (typeof token_env !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(token_env)) {
      throw configError('token_env', '须填写环境变量名。');
    }
    if (!['Bearer', 'Token'].includes(auth_scheme)) throw configError('auth_scheme', '须为 Bearer 或 Token。');
    if (!Number.isInteger(refresh_interval) || refresh_interval < 5 || refresh_interval > 300) {
      throw configError('refresh_interval', '须为 5 到 300 之间的整数（秒）。');
    }
    if (!Array.isArray(download_origins)) throw configError('download_origins', '须为数组。');
    let url, rootPath, downloadOrigins;
    try { url = address(base_url); }
    catch (error) { throw configError('base_url', error.message); }
    try { rootPath = repositoryPath(root_path); }
    catch (error) { throw configError('root_path', error.message); }
    try { downloadOrigins = new Set([url.origin, ...download_origins.map((value) => address(value, true).origin)]); }
    catch (error) { throw configError('download_origins', error.message); }
    const token = env[token_env]?.trim();
    repositories.set(id, {
      id, name, baseUrl: url.href.replace(/\/$/, ''), rootPath,
      refreshSeconds: refresh_interval, authScheme: auth_scheme,
      token: /^[\x21-\x7e]+$/.test(token ?? '') ? token : null,
      downloadOrigins,
      status: { ready: false, message: '等待连接验证。' }
    });
  }
  return repositories;
}
