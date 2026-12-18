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
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || (originOnly && url.pathname !== '/')) {
    throw new Error('仓库地址须为有效 HTTPS URL。');
  }
  return url;
}

export async function loadConfig(file, env = process.env) {
  const input = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(input.repositories)) throw new Error('repositories 必须是数组。');
  const repositories = new Map();
  const ids = new Set();
  for (const row of input.repositories) {
    const { id, name, base_url, token_env, root_path = '/', refresh_interval = 30,
      enabled = true, auth_scheme = 'Bearer', download_origins = [] } = row;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id ?? '') || ids.has(id) ||
        typeof id !== 'string' || typeof name !== 'string' || !name.trim() ||
        typeof enabled !== 'boolean') throw new Error('仓库 ID、名称或启用状态无效。');
    ids.add(id);
    if (!enabled) continue;
    if (typeof token_env !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(token_env) ||
        !['Bearer', 'Token'].includes(auth_scheme) || !Array.isArray(download_origins) ||
        !Number.isInteger(refresh_interval) || refresh_interval < 5 || refresh_interval > 300) {
      throw new Error(`仓库 ${id} 的凭据、刷新间隔或下载域名配置无效。`);
    }
    const url = address(base_url);
    const token = env[token_env]?.trim();
    repositories.set(id, {
      id, name, baseUrl: url.href.replace(/\/$/, ''), rootPath: repositoryPath(root_path),
      refreshSeconds: refresh_interval, authScheme: auth_scheme,
      token: /^[\x21-\x7e]+$/.test(token ?? '') ? token : null,
      downloadOrigins: new Set([url.origin, ...download_origins.map((value) => address(value, true).origin)]),
      status: { ready: false, message: '等待连接验证。' }
    });
  }
  return repositories;
}
