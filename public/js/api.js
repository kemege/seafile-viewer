export const defaults = { encoding: 'auto', separator: 'auto', header: 'auto' };

export function endpoint(repo, action, path) {
  const search = path === undefined ? '' : '?' + new URLSearchParams({ path });
  return `/api/repositories/${encodeURIComponent(repo.id)}/${action}${search}`;
}

async function json(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `请求失败（HTTP ${response.status}）。`);
  return data;
}

export function repositories() { return json('/api/repositories'); }
export async function listDirectory(repo, path, signal) {
  return (await json(endpoint(repo, 'entries', path), { signal })).entries;
}
export function modes(repo, path, signal) { return json(endpoint(repo, 'view-modes', path), { signal }); }
export function inspect(repo, path, options, signal) {
  return post('inspect', { repoId: repo.id, path, options }, signal);
}
export function compare(selection, signal) { return post('compare', selection, signal); }
function post(action, body, signal) {
  return json('/api/datasets/' + action, { method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' } });
}
export function joinPath(parent, name) { return (parent === '/' ? '' : parent) + '/' + name; }
