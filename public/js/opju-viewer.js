import { element } from './dom.js';

const typeLabels = { workbook: '工作簿', graph: '图页' };
const statusLabels = { present: '已读取索引', absent: '本项目未保存预览索引',
  partial: '部分图片可用', invalid: '预览索引异常' };

function nameList(title, names) {
  const details = element('details');
  details.append(element('summary', title + '（' + names.length + '）'));
  const list = element('ul', undefined, 'opju-names');
  for (const { name, offset } of names) {
    list.append(element('li', name + ' · 偏移 ' + offset));
  }
  details.append(list);
  return details;
}

function imageCard(preview, title, imageUrl, queue) {
  const card = element('figure', undefined, 'opju-thumbnail');
  const link = element('a');
  link.href = imageUrl(preview.index);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const img = element('img');
  img.alt = title + '的内嵌预览';
  img.decoding = 'async';
  img.width = preview.width;
  img.height = preview.height;
  queue.push({ img, link });
  link.append(img);
  card.append(link, element('figcaption', '预览 ' + preview.index + ' · ' + preview.width + ' × ' + preview.height, 'subtle'));
  return card;
}

export function showOpju(host, project, imageUrl, signal) {
  const root = element('article', undefined, 'opju');
  const { header, pages, previews } = project;
  const queue = [];
  const summary = element('dl', undefined, 'opju-summary');
  const books = pages.filter(({ type }) => type === 'workbook').length;
  for (const [term, value] of [
    ['Origin 版本', header.version],
    ['格式记号', header.formatToken + ' / ' + header.buildToken],
    ['工作簿候选', books],
    ['图页候选', pages.length - books],
    ['内嵌 PNG', previews.length + ' 张 · ' + statusLabels[project.previewStatus]]
  ]) {
    summary.append(element('dt', term), element('dd', String(value)));
  }
  root.append(summary);
  for (const warning of project.warnings) root.append(element('p', warning, 'subtle'));

  root.append(element('h3', '项目对象'));
  if (!pages.length) root.append(element('p', '当前记录模式未识别到工作簿或图页。', 'subtle'));
  const linked = new Map(previews.filter(({ pageOffset }) => pageOffset !== undefined).map((p) => [p.pageOffset, p]));
  for (const page of pages) {
    const section = element('section', undefined, 'opju-object');
    section.append(element('h4', typeLabels[page.type] + ' · ' + page.name),
      element('span', '名称偏移 ' + page.offset, 'subtle'));
    if (page.type === 'workbook') {
      if (page.sheets.length) {
        const list = element('ul', undefined, 'opju-names');
        for (const { name, offset } of page.sheets) list.append(element('li', '工作表 · ' + name + ' · 偏移 ' + offset));
        section.append(list);
      }
      if (page.columns.length) section.append(nameList('列名称候选', page.columns));
    }
    const preview = linked.get(page.offset);
    section.append(preview ? imageCard(preview, page.name, imageUrl, queue) : element('p', '无内嵌预览', 'subtle'));
    root.append(section);
  }
  const unassigned = previews.filter(({ pageOffset }) => pageOffset === undefined);
  if (unassigned.length) {
    const gallery = element('div', undefined, 'opju-gallery');
    for (const preview of unassigned) gallery.append(imageCard(preview, '未关联对象', imageUrl, queue));
    root.append(element('h3', '未关联预览'), gallery);
  }
  for (const [title, names] of [
    ['未归组工作表候选', project.unassignedSheets],
    ['未归组列名称候选', project.unassignedColumns],
    ['虚拟矩阵／序列名称线索', project.virtualNames]
  ]) if (names.length) root.append(nameList(title, names));
  const details = element('details');
  details.append(element('summary', '文件结构与可读片段'));
  const structure = [
    '全局头标记 · 偏移 ' + header.markerOffset,
    '全局头载荷 · ' + header.globalHeaderBytes + ' 字节',
    '对象流 · 偏移 ' + header.objectOffset,
    '预览索引 · ' + (header.indexOffset === '0' ? '无' : '偏移 ' + header.indexOffset)
  ];
  for (const [name, offsets] of Object.entries(project.projectMarkers)) {
    if (offsets.length) structure.push(name + ' · 偏移 ' + offsets.join(', '));
  }
  details.append(element('pre', structure.join('\n')));
  if (project.excerpts.length) {
    details.append(element('h4', 'UTF-8 片段（最多 80 条）'));
    details.append(element('pre', project.excerpts.map(({ offset, text }) => offset + ' · ' + text).join('\n')));
  }
  root.append(details, element('p', '对象归属基于已知记录模式，内嵌图片为项目保存时的缩略图。', 'subtle'));
  host.append(root);
  // Share the server's request slots with directory polling and file navigation.
  function loadNext() {
    if (signal.aborted || !queue.length) return;
    const { img, link } = queue.shift();
    const finished = () => {
      signal.removeEventListener('abort', cancel);
      img.onload = img.onerror = null;
      loadNext();
    };
    const cancel = () => { img.onload = img.onerror = null; img.removeAttribute('src'); };
    signal.addEventListener('abort', cancel, { once: true });
    img.onload = finished;
    img.onerror = () => {
      link.replaceChildren(element('span', '预览图片无法加载。'));
      finished();
    };
    img.src = link.href;
  }
  loadNext();
  loadNext();
}
