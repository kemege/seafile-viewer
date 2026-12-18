import { listDirectory, endpoint, joinPath, repositories, modes, inspect, defaults } from './api.js';
import { button, element } from './dom.js';
import { parserControls, showText, showMarkdown, showTable, showImage, showPlot, showJsonTree } from './viewers.js';
import { showOpju } from './opju-viewer.js';

const ui = Object.fromEntries([
  'repository', 'tree', 'breadcrumbs', 'status', 'refresh', 'entries', 'file-title', 'file-meta',
  'download', 'expand', 'modes', 'update', 'preview', 'compare-bar', 'compare-count', 'compare-files', 'clear-compare'
].map((id) => [id, document.getElementById(id)]));
const basketLimit = 8;
const modeNames = { text: '文本', table: '表格', plot: '图表', json: '格式化 JSON', tree: 'JSON 树', markdown: 'Markdown', image: '图片' };
const state = {
  repositories: [], directories: new Map(), expanded: new Set(), treeJobs: new Map(), basket: new Map(),
  repo: null, path: '/', directoryRequest: null, timer: undefined, failures: 0, active: null,
  changes: new Map()
};
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });

function fileKey(repo, path) { return JSON.stringify([repo.id, path]); }
function fileVersion(file) { return JSON.stringify([file.id, file.mtime, file.size]); }
function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}
function info(file) {
  const date = typeof file.mtime === 'number' ? new Date(file.mtime * 1000) : new Date(file.mtime ?? NaN);
  return [formatSize(file.size), Number.isFinite(date.valueOf()) ? timestamp.format(date) : ''].filter(Boolean).join(' · ');
}

function renderCrumbs() {
  const { rootPath, name } = state.repo;
  const trail = [button(name, () => openDirectory(rootPath))];
  let path = rootPath;
  for (const part of state.path.slice(rootPath === '/' ? 1 : rootPath.length + 1).split('/').filter(Boolean)) {
    path = joinPath(path, part);
    const current = path;
    trail.push(element('span', '/'), button(part, () => openDirectory(current)));
  }
  ui.breadcrumbs.replaceChildren(...trail);
}

function renderTree() {
  if (!state.repo) return;
  function branch(path, name) {
    const item = element('li'), row = element('div', undefined, 'tree-row');
    const children = state.directories.get(path)?.filter((file) => file.type === 'dir');
    const open = state.expanded.has(path);
    const toggle = button(open ? '−' : '+', () => void toggleFolder(path), 'tree-toggle');
    toggle.setAttribute('aria-label', `${open ? '折叠' : '展开'} ${name}`);
    toggle.setAttribute('aria-expanded', String(open));
    if (children?.length === 0 && !open) toggle.disabled = true;
    const label = button(name, () => openDirectory(path), 'tree-name');
    if (path === state.path) label.setAttribute('aria-current', 'true');
    row.append(toggle, label);
    item.append(row);
    if (open && children?.length) {
      const list = element('ul');
      list.append(...children.map((child) => branch(child.path, child.name)));
      item.append(list);
    }
    return item;
  }
  const list = element('ul');
  list.append(branch(state.repo.rootPath, state.repo.name));
  ui.tree.replaceChildren(list);
}

async function toggleFolder(path) {
  if (state.expanded.has(path)) { state.expanded.delete(path); renderTree(); return; }
  state.expanded.add(path);
  renderTree();
  if (state.directories.has(path) || state.treeJobs.has(path)) return;
  const controller = new AbortController(), repo = state.repo;
  state.treeJobs.set(path, controller);
  try {
    const entries = await listDirectory(repo, path, controller.signal);
    if (controller.signal.aborted || repo !== state.repo) return;
    state.directories.set(path, entries);
    renderTree();
  } catch (error) {
    if (controller.signal.aborted) return;
    state.expanded.delete(path);
    renderTree();
    ui.status.textContent = error.message;
  } finally {
    if (state.treeJobs.get(path) === controller) state.treeJobs.delete(path);
  }
}

function renderEntries() {
  const { repo, path, active } = state;
  const entries = state.directories.get(path);
  const previousScroll = ui.entries.scrollTop;
  const focused = ui.entries.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  const rows = [];
  if (entries?.length === 0) rows.push(element('li', '此目录为空。', 'empty'));
  for (const file of entries ?? []) {
    const row = element('li', undefined, 'entry');
    const isDir = file.type === 'dir';
    const key = fileKey(repo, file.path);
    const name = button(file.name, (event) => {
      if (isDir) openDirectory(file.path);
      else if (event.ctrlKey && file.comparable) {
        if (!state.basket.has(key)) toggleBasket(repo, file);
      } else void openFile(repo, file);
    }, 'entry-name');
    name.dataset.focusKey = `entry:${key}`;
    if (active?.key === key) name.setAttribute('aria-current', 'true');
    name.append(element('span', isDir ? '文件夹' : info(file), 'entry-details'));
    const change = state.changes.get(file.path);
    if (change) name.append(element('span', change, 'change'));
    row.append(name);
    if (!isDir && file.comparable) {
      name.title = 'Ctrl + 点击加入对比篮';
      const added = state.basket.has(key);
      const add = button(added ? '已加入' : '加入对比', () => toggleBasket(repo, file), 'entry-add');
      add.dataset.focusKey = `compare:${key}`;
      add.setAttribute('aria-pressed', String(added));
      add.setAttribute('aria-label', `${added ? '从对比篮移除' : '加入对比'} ${file.name}`);
      row.append(add);
    }
    rows.push(row);
  }
  ui.entries.replaceChildren(...rows);
  if (focused) [...ui.entries.querySelectorAll('button')].find((node) => node.dataset.focusKey === focused)?.focus({ preventScroll: true });
  ui.entries.scrollTop = previousScroll;
}

function notifyUpdates(repo, path, entries) {
  const entriesByPath = new Map(entries.map((file) => [file.path, file]));
  function mark(item) {
    if (item.repo !== repo || item.parent !== path) return;
    const latest = entriesByPath.get(item.file.path);
    item.latest = latest?.type === 'file' && fileVersion(latest) !== fileVersion(item.file) ? latest : null;
    item.missing = latest?.type !== 'file';
  }
  for (const item of state.basket.values()) mark(item);
  if (state.active?.key) {
    mark(state.active);
    if (state.active.missing) {
      state.active.controller.abort();
      state.active = null;
      ui['file-title'].textContent = '文件预览';
      ui['file-meta'].textContent = '';
      ui.download.hidden = true;
      ui.modes.replaceChildren();
      ui.preview.replaceChildren(element('p', '正在查看的文件已删除。', 'empty'));
      renderEntries();
    }
  }
  for (const item of state.active?.comparison ?? []) mark(item);
  renderUpdate();
  renderBasket();
}

function scheduleRefresh() {
  clearTimeout(state.timer);
  if (document.hidden || !state.repo) return;
  const milliseconds = Math.min(300_000, state.repo.refreshSeconds * 1000 * 2 ** Math.min(4, state.failures));
  state.timer = setTimeout(() => void refreshDirectory(), milliseconds);
}

async function refreshDirectory() {
  clearTimeout(state.timer);
  const { repo, path } = state;
  if (!repo || state.directoryRequest) return;
  const controller = new AbortController();
  state.directoryRequest = controller;
  ui.refresh.disabled = true;
  if (!state.directories.has(path)) ui.status.textContent = '正在读取目录…';
  try {
    const entries = await listDirectory(repo, path, controller.signal);
    if (controller.signal.aborted) return;
    const previous = state.directories.get(path);
    state.failures = 0;
    state.directories.set(path, entries);
    const older = new Map(previous?.map((file) => [file.path, file]));
    const current = new Set(entries.map((file) => file.path));
    const removed = previous?.filter((file) => !current.has(file.path)).length ?? 0;
    const hadChanges = state.changes.size > 0;
    state.changes.clear();
    if (previous) {
      for (const entry of entries) {
        const before = older.get(entry.path);
        if (!before) state.changes.set(entry.path, '新增');
        else if (fileVersion(before) !== fileVersion(entry)) state.changes.set(entry.path, '已修改');
      }
    }
    if (hadChanges || JSON.stringify(previous) !== JSON.stringify(entries)) {
      renderEntries();
      renderTree();
    }
    notifyUpdates(repo, path, entries);
    ui.status.textContent = `${entries.length} 项 · ${time.format(new Date())} 已刷新 · 每 ${repo.refreshSeconds} 秒${removed ? ` · 已删除 ${removed} 项` : ''}`;
  } catch (error) {
    if (controller.signal.aborted) return;
    state.failures++;
    ui.status.textContent = error.message;
  } finally {
    if (state.directoryRequest === controller) {
      state.directoryRequest = null;
      ui.refresh.disabled = false;
      scheduleRefresh();
    }
  }
}

function openDirectory(path) {
  state.directoryRequest?.abort();
  state.directoryRequest = null;
  state.path = path;
  state.changes.clear();
  state.failures = 0;
  state.expanded.add(path);
  renderCrumbs();
  renderEntries();
  renderTree();
  ui.status.textContent = '正在读取目录…';
  ui.entries.scrollTop = 0;
  void refreshDirectory();
}

function switchRepository(repo) {
  if (!repo) return;
  for (const job of state.treeJobs.values()) job.abort();
  state.treeJobs.clear();
  state.directories.clear();
  state.expanded.clear();
  state.repo = repo;
  openDirectory(repo.rootPath);
}

function toggleBasket(repo, file) {
  const key = fileKey(repo, file.path);
  if (state.basket.has(key)) state.basket.delete(key);
  else if (state.basket.size < basketLimit) state.basket.set(key, { repo, file, parent: state.path });
  else { ui.status.textContent = `对比篮最多容纳 ${basketLimit} 个文件。`; return; }
  syncBasket();
}

function syncBasket() {
  renderBasket();
  renderEntries();
  if (state.basket.size >= 2) {
    void openComparison();
  } else if (state.active?.comparison) {
    const remaining = state.basket.values().next().value;
    if (remaining && !remaining.missing) {
      void openFile(remaining.repo, remaining.latest ?? remaining.file, 'plot');
    } else {
      newView('文件预览', '');
      state.active = null;
      ui.preview.replaceChildren(element('p', '选择文件开始预览。', 'empty'));
    }
  }
}

function renderBasket() {
  ui['compare-bar'].hidden = state.basket.size === 0;
  ui['compare-count'].textContent = `对比篮（${state.basket.size}）`;
  const entries = Array.from(state.basket, ([key, entry]) => {
    const { repo, file, latest, missing } = entry;
    const item = element('li');
    const suffix = missing ? '（已移除）' : latest ? '（有更新）' : '';
    const remove = button(`${repo.name} / ${file.path.split('/').filter(Boolean).join('/')} ${suffix} ×`, () => {
      state.basket.delete(key);
      syncBasket();
    });
    remove.setAttribute('aria-label', `移除 ${repo.name} ${file.path}`);
    item.append(remove);
    return item;
  });
  ui['compare-files'].replaceChildren(...entries);
}

function newView(title, details) {
  state.active?.controller.abort();
  const view = { controller: new AbortController(), options: { ...defaults }, mode: null };
  state.active = view;
  ui['file-title'].textContent = title;
  ui['file-meta'].textContent = details;
  ui.modes.replaceChildren();
  ui.update.hidden = true;
  ui.download.hidden = true;
  ui.preview.replaceChildren(element('p', '正在加载…', 'empty'));
  return view;
}

function renderUpdate() {
  const view = state.active;
  const changed = view?.comparison?.filter((item) => item.latest || item.missing) ?? [];
  ui.update.hidden = !view?.latest && !view?.missing && !changed.length;
  if (ui.update.hidden) return;
  if (changed.length) {
    ui.update.replaceChildren(document.createTextNode(`有 ${changed.length} 个对比文件已更新或移除。`));
    if (state.basket.size >= 2) ui.update.append(button('重新载入对比篮', () => void openComparison()));
    return;
  }
  ui.update.replaceChildren(document.createTextNode(view.missing ? '此文件已从当前目录移除。' : '仓库中的文件已更新。'));
  if (view.latest) ui.update.append(button('重新加载', () => void openFile(view.repo, view.latest, view.mode)));
}

function viewError(view, error) {
  if (!view.controller.signal.aborted) ui.preview.replaceChildren(element('p', error.message, 'empty'));
}

function drawFile(view) {
  if (view.controller.signal.aborted) return;
  view.renderController?.abort();
  const controller = new AbortController();
  view.renderController = controller;
  const available = view.data?.modes ?? view.modes;
  if (!available.includes(view.mode)) view.mode = available[0];
  const controls = available.length > 1 ? available.map((mode) => {
    const control = button(modeNames[mode], () => {
      view.mode = mode;
      saveLocal('viewer-mode:' + view.extension, mode);
      drawFile(view);
    });
    control.setAttribute('aria-pressed', String(mode === view.mode));
    return control;
  }) : [];
  ui.modes.replaceChildren(...controls);
  ui.preview.replaceChildren();
  if (view.mode === 'image') { showImage(ui.preview, endpoint(view.repo, 'image', view.file.path), view.file.name); return; }
  if (view.mode === 'pptx-cover') {
    if (view.details.status === 'available') {
      showImage(ui.preview, endpoint(view.repo, 'image', view.file.path), view.file.name + ' 封面');
    } else {
      const messages = {
        absent: '此 PPTX 未保存封面缩略图。',
        missing: '此 PPTX 的封面图片缺失。',
        unsupported: '此 PPTX 的封面图片格式不受支持。'
      };
      ui.preview.append(element('p', messages[view.details.status], 'empty'));
    }
    return;
  }
  if (view.mode === 'opju') {
    showOpju(ui.preview, view.details, (index) =>
      endpoint(view.repo, 'preview-image', view.file.path) + '&index=' + index, controller.signal);
    return;
  }
  if (!view.data) {
    ui.preview.append(element('p', '可通过「下载原件」打开此文件。', 'empty'));
    return;
  }
  ui.preview.append(parserControls(view.options, view.file.comparable && view.extension !== 'json', async (options) => {
    view.options = options;
    const revision = (view.inspection ?? 0) + 1;
    view.inspection = revision;
    try {
      const data = await inspect(view.repo, view.file.path, options, view.controller.signal);
      if (revision === view.inspection && !view.controller.signal.aborted) { view.data = data; drawFile(view); }
    } catch (error) { if (revision === view.inspection) viewError(view, error); }
  }));
  ui.preview.append(element('p', `编码 ${view.data.encoding.toUpperCase()}`, 'subtle'));
  if (view.mode === 'plot') {
    showPlot(ui.preview, [{ repoId: view.repo.id, path: view.file.path }],
      view.data.table, view.options, controller.signal);
  } else if (view.mode === 'table') showTable(ui.preview, view.data.table);
  else if (view.mode === 'markdown') showMarkdown(ui.preview, view.data.raw);
  else if (view.mode === 'tree') showJsonTree(ui.preview, view.data.raw);
  else showText(ui.preview, view.mode === 'json' ? view.data.formatted : view.data.raw);
}

async function openFile(repo, file, preferredMode) {
  const view = newView(file.name, `${repo.name} · ${info(file)}`);
  const parent = file.path.slice(0, file.path.lastIndexOf('/')) || '/';
  Object.assign(view, { repo, file, parent, key: fileKey(repo, file.path), mode: preferredMode });
  const { signal } = view.controller;
  signal.addEventListener('abort', () => {
    view.renderController?.abort();
  }, { once: true });
  ui.download.hidden = false;
  ui.download.disabled = false;
  ui.download.onclick = () => {
    const link = element('a');
    link.href = endpoint(repo, 'content', file.path);
    link.download = file.name;
    link.click();
  };
  renderEntries();
  try {
    const descriptor = await modes(repo, file.path, signal);
    view.modes = descriptor.modes;
    view.details = descriptor.details;
    view.extension = descriptor.extension;
    view.mode ||= readLocal('viewer-mode:' + view.extension);
    if (view.modes.includes('text')) view.data = await inspect(repo, file.path, view.options, signal);
    drawFile(view);
  } catch (error) { viewError(view, error); }
}

async function openComparison() {
  if (state.basket.size < 2) return;
  const selection = [...state.basket.values()].map(({ repo, file, parent, latest, missing }) =>
    ({ repo, file: latest ?? file, parent, missing }));
  for (const item of state.basket.values()) {
    if (item.latest) { item.file = item.latest; item.latest = null; }
  }
  const view = newView('多文件对比', `${selection.length} 个文件`);
  view.comparison = selection;
  renderBasket();
  const { signal } = view.controller;
  renderEntries();
  const datasets = selection.map(({ repo, file }) => ({
    repoId: repo.id, path: file.path
  }));
  const first = datasets[0];
  const parserKey = 'viewer-parser:' + fileKey(selection[0].repo, first.path);
  let options = { ...defaults, ...readLocal(parserKey, true) };
  const config = element('fieldset', undefined, 'dataset');
  config.append(element('legend', '解析设置 · ' + selection[0].file.name));
  const chart = element('div');
  const parseStatus = element('p', '', 'subtle');
  let revision = 0;
  async function load(nextOptions) {
    options = nextOptions;
    const current = ++revision;
    view.renderController?.abort();
    chart.replaceChildren();
    config.replaceChildren(config.firstChild,
      parserControls(options, !first.path.toLowerCase().endsWith('.json'), load), parseStatus);
    parseStatus.textContent = '正在识别第一个文件…';
    try {
      if (selection[0].missing) throw new Error('第一个对比文件已移除，请从对比篮移除后重试。');
      const data = await inspect({ id: first.repoId }, first.path, options, signal);
      if (signal.aborted || revision !== current) return;
      saveLocal(parserKey, JSON.stringify(options));
      parseStatus.textContent = [
        data.encoding.toUpperCase(),
        data.table ? `${data.table.columns.length} 列 · ${data.table.count} 行` : '',
        data.table?.warning
      ].filter(Boolean).join(' · ');
      view.renderController = new AbortController();
      showPlot(chart, datasets, data.table, options, view.renderController.signal, true);
    } catch (error) {
      if (!signal.aborted && revision === current) parseStatus.textContent = error.message;
    }
  }
  signal.addEventListener('abort', () => view.renderController?.abort(), { once: true });
  ui.preview.replaceChildren(config, chart);
  await load(options);
}

ui.repository.onchange = () => switchRepository(state.repositories.find((repo) => repo.id === ui.repository.value));
ui.refresh.onclick = () => void refreshDirectory();
ui['clear-compare'].onclick = () => {
  state.basket.clear();
  syncBasket();
  (ui.refresh.disabled ? ui.repository : ui.refresh).focus();
};
ui.expand.onclick = () => {
  const expanded = document.body.classList.toggle('expanded');
  ui.expand.setAttribute('aria-pressed', String(expanded));
  ui.expand.textContent = expanded ? '恢复布局' : '展开预览';
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(state.timer);
  else void refreshDirectory();
});

async function start() {
  try {
    const config = await repositories();
    state.repositories = config.repositories;
    if (!state.repositories.length) {
      ui.repository.replaceChildren(new Option('暂无仓库'));
      ui.status.textContent = '请在 config.json 中添加仓库。';
      return;
    }
    ui.repository.replaceChildren(...state.repositories.map((repo) => new Option(repo.name, repo.id)));
    ui.repository.disabled = false;
    switchRepository(state.repositories.find((repo) => repo.status?.ready) ?? state.repositories[0]);
    ui.repository.value = state.repo.id;
  } catch (error) {
    ui.repository.replaceChildren(new Option('配置不可用'));
    ui.status.textContent = error.message;
  }
}

function readLocal(key, parse = false) {
  try { const value = localStorage.getItem(key); return parse ? JSON.parse(value) : value; }
  catch { return null; }
}

function saveLocal(key, value) {
  try { localStorage.setItem(key, value); } catch { /* Storage may be disabled. */ }
}
void start();
