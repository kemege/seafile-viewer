import { element, button, select, labeled } from './dom.js';
import { compare } from './api.js';

let chartLibrary;
function loadECharts() {
  if (!chartLibrary) {
    chartLibrary = new Promise((resolve, reject) => {
      const script = element('script');
      script.src = '/vendor/echarts.min.js';
      script.onload = () => globalThis.echarts ? resolve(globalThis.echarts) : reject(new Error('绘图库不可用。'));
      script.onerror = () => { script.remove(); reject(new Error('绘图库加载失败，请检查部署资源。')); };
      document.head.append(script);
    }).catch((error) => { chartLibrary = undefined; throw error; });
  }
  return chartLibrary;
}

export function parserControls(options, isTable, onChange) {
  const host = element('div', undefined, 'controls');
  function add(key, label, choices) {
    const input = select(choices, options[key]);
    input.onchange = () => onChange({ ...options, [key]: input.value });
    host.append(labeled(label, input));
  }
  add('encoding', '编码', [['auto', '自动'], ['utf-8', 'UTF-8'], ['gb18030', 'GB18030']]);
  if (isTable) {
    add('separator', '分隔符', [['auto', '自动'], ['comma', '逗号'], ['tab', '制表符'],
      ['whitespace', '空白'], ['semicolon', '分号']]);
    add('header', '表头', [['auto', '自动'], ['yes', '首行为表头'], ['no', '无表头']]);
  }
  return host;
}

export function showText(host, result) {
  if (result.truncated) host.append(element('p', '仅显示文件开头，可下载原件查看全文。', 'subtle'));
  const pre = element('pre', result.text);
  pre.tabIndex = 0;
  host.append(pre);
}

export function showMarkdown(host, result) {
  if (result.truncated) host.append(element('p', '仅显示文件开头。', 'subtle'));
  const article = element('article', undefined, 'markdown');
  let codeLines = null, list;
  for (const line of result.text.split(/\r?\n/).slice(0, 2000)) {
    if (line.startsWith('```')) {
      if (codeLines) { article.append(element('pre', codeLines.join('\n'))); codeLines = null; }
      else codeLines = [];
      list = undefined;
      continue;
    }
    if (codeLines) { codeLines.push(line); continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { article.append(element(`h${Math.min(6, heading[1].length + 1)}`, heading[2])); list = undefined; }
    else if (/^[-*+]\s+/.test(line)) {
      if (!list) { list = element('ul'); article.append(list); }
      list.append(element('li', line.slice(2)));
    } else {
      list = undefined;
      if (line.trim()) article.append(element('p', line));
    }
  }
  if (codeLines) article.append(element('pre', codeLines.join('\n')));
  host.append(article);
}

export function showTable(host, data) {
  const text = [`显示 ${data.sample.length} / ${data.count} 行`, data.columns.length > 32 ? '前 32 列' : '',
    data.limited ? '已达到解析上限' : '', data.warning].filter(Boolean).join(' · ');
  host.append(element('p', text, 'subtle'));
  const wrap = element('div', undefined, 'table-wrap');
  wrap.tabIndex = 0;
  const table = element('table');
  const head = table.createTHead().insertRow();
  const columns = data.columns.slice(0, 32);
  for (const name of columns) {
    const th = element('th', name);
    th.scope = 'col';
    head.append(th);
  }
  const body = table.createTBody();
  for (const values of data.sample) {
    const row = body.insertRow();
    for (let i = 0; i < columns.length; i++) row.insertCell().textContent = values[i] ?? '';
  }
  wrap.append(table);
  host.append(wrap);
}

export function showImage(host, url, name) {
  const image = element('img');
  const frame = element('div', undefined, 'image-scroll');
  frame.tabIndex = 0;
  image.src = url;
  image.alt = name;
  const zoom = select([['fit', '适应窗口'], ['100', '100%'], ['150', '150%'], ['200', '200%']], 'fit');
  function resize() {
    image.style.maxWidth = zoom.value === 'fit' ? '100%' : 'none';
    image.style.width = zoom.value === 'fit' ? 'auto' : `${image.naturalWidth * Number(zoom.value) / 100}px`;
  }
  image.onload = resize;
  image.onerror = () => frame.replaceChildren(element('p', '无法解码图片。', 'empty'));
  zoom.onchange = resize;
  frame.append(image);
  host.append(labeled('缩放', zoom), frame);
}

export function showJsonTree(host, result) {
  try {
    const value = JSON.parse(result.text);
    let remaining = 1000;
    function node(name, value, depth) {
      if (value === null || typeof value !== 'object') return element('div', name + ' · ' + JSON.stringify(value));
      const details = element('details');
      const keys = Object.keys(value);
      details.open = depth === 0;
      details.append(element('summary', name + ' · ' + (Array.isArray(value) ? '数组' : '对象') + ' (' + keys.length + ')'));
      if (depth >= 12) return details;
      for (const key of keys) {
        if (--remaining <= 0) { details.append(element('div', '其余内容请在文本视图中查看。')); break; }
        details.append(node(key, value[key], depth + 1));
      }
      return details;
    }
    host.append(node('根节点', value, 0));
  } catch {
    host.append(element('p', 'JSON 无效或预览已截断。', 'subtle'));
    showText(host, result);
  }
}

const palette = ['#3376bd', '#c15232', '#328567', '#8760b0', '#9c661b', '#377d88'];
const lineTypes = [['solid', '实线'], ['dashed', '虚线'], ['dotted', '点线']];
const symbols = [['circle', '圆'], ['triangle', '三角'], ['diamond', '菱形'], ['rect', '方形']];
const validChoice = (choices, value, fallback) => choices.some(([key]) => value === key) ? value : fallback;

export function showPlot(host, datasets, table, options, signal, remember = false) {
  const numeric = table?.numericColumns ?? [];
  if (numeric.length < 2) {
    host.append(element('p', '需要至少两列数值才能绘图。', 'subtle'));
    return;
  }
  const columns = numeric.map((i) => [String(i), `${i + 1}. ${table.columns[i]}`]);
  const fileKeys = datasets.map(({ repoId, path }) => JSON.stringify([repoId, path]));
  const key = 'viewer-plot-reference:' + fileKeys[0];
  let saved = {};
  if (remember) {
    try {
      const previousKey = 'viewer-plot:' + JSON.stringify(fileKeys.map((fileKey) => JSON.parse(fileKey)));
      saved = JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(previousKey)) ?? {};
    } catch {}
  }
  const settings = element('div', undefined, 'controls');
  const chartTypes = [['line', '折线'], ['scatter', '散点']];
  const axisTypes = [['value', '线性'], ['log', '对数']];
  const alignments = [['overlay', '原始叠加'], ['exact', '共同 X 值']];
  const chartType = select(chartTypes, validChoice(chartTypes, saved.type, 'line'));
  const axisType = select(axisTypes, validChoice(axisTypes, saved.axis, 'value'));
  const alignment = select(alignments, validChoice(alignments, saved.alignment, 'overlay'));
  const x = select(columns, validChoice(columns, saved.x ?? saved.files?.[0]?.x, String(numeric[0])));
  const oldY = Object.entries(saved.files?.[0]?.series ?? {}).find(([, style]) => style.selected)?.[0];
  const y = select(columns, validChoice(columns, saved.y ?? oldY, String(numeric[1])));
  const scales = [['same', '公共坐标轴'], ['separate', '分面独立纵轴']];
  const scale = select(scales, validChoice(scales, saved.scale, 'same'));
  const chartNode = element('div', undefined, 'chart');
  chartNode.setAttribute('aria-label', '实验数据图表');
  chartNode.setAttribute('role', 'img');
  const note = element('p', '', 'subtle');
  const png = button('导出 PNG', () => exportChart('png'));
  const svg = button('导出 SVG', () => exportChart('svg'));
  png.disabled = svg.disabled = true;
  settings.append(labeled('X 列', x), labeled('Y 列', y), labeled('图型', chartType), labeled('Y 轴', axisType));
  if (datasets.length > 1) settings.append(labeled('对齐', alignment), labeled('坐标轴', scale));
  settings.append(png, svg);
  host.append(settings);

  const stylePanel = element('details');
  stylePanel.append(element('summary', '系列样式'));
  const filenames = datasets.map(({ path }) => path.split('/').at(-1));
  const styles = filenames.map((filename, index) => {
    const style = saved.fileStyles?.[fileKeys[index]] ?? saved.styles?.[index] ?? saved.files?.[index]?.series?.[y.value];
    const row = element('div', undefined, 'controls');
    const color = element('input'); color.type = 'color'; color.value = style?.color ?? palette[index % palette.length];
    const line = select(lineTypes, validChoice(lineTypes, style?.line, 'solid'));
    const symbol = select(symbols, validChoice(symbols, style?.symbol, 'circle'));
    row.append(element('span', filename), labeled('颜色', color), labeled('线型', line), labeled('点型', symbol));
    stylePanel.append(row);
    return { color, line, symbol };
  });
  host.append(stylePanel, note, chartNode);

  let chart, observer, rendered, timer, request, cachedData;
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    request?.abort();
    observer?.disconnect();
    chart?.dispose();
  }, { once: true });

  function exportChart(type) {
    try {
      let href;
      if (type === 'png') href = chart.getDataURL({ type, pixelRatio: 2, backgroundColor: chart.getOption().backgroundColor });
      else {
        const copy = globalThis.echarts.init(null, rendered.theme, { renderer: 'svg', ssr: true,
          width: chart.getWidth(), height: chart.getHeight() });
        try {
          const { legend, dataZoom } = chart.getOption();
          copy.setOption({ ...rendered.option, legend, dataZoom });
          href = URL.createObjectURL(new Blob([copy.renderToSVGString()], { type: 'image/svg+xml' }));
        } finally { copy.dispose(); }
      }
      const link = element('a'); link.href = href; link.download = 'seafile-chart.' + type; link.click();
      if (type === 'svg') setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch { note.textContent = '图表导出失败。'; }
  }

  function scheduleRender() {
    clearTimeout(timer);
    request?.abort();
    png.disabled = svg.disabled = true;
    timer = setTimeout(() => void render(), 120);
  }
  settings.addEventListener('change', scheduleRender);
  stylePanel.addEventListener('change', scheduleRender);

  async function render() {
    const controller = new AbortController();
    request = controller;
    note.textContent = '正在准备图表…';
    try {
      const requested = { x: x.value, y: y.value, type: chartType.value, axis: axisType.value,
        alignment: alignment.value, scale: scale.value,
        styles: styles.map(({ color, line, symbol }) => ({
          color: color.value, line: line.value, symbol: symbol.value
        })) };
      const dataKey = JSON.stringify([requested.x, requested.y, requested.alignment]);
      if (cachedData?.key !== dataKey) {
        const result = await compare({
          files: datasets.map(({ repoId, path }) => ({ repoId, path })), options,
          x: Number(requested.x), y: Number(requested.y), alignment: requested.alignment
        }, controller.signal);
        if (controller.signal.aborted) return;
        cachedData = { key: dataKey, result };
      }
      const { series: pointsByFile, commonCount } = cachedData.result;
      const echarts = await loadECharts();
      if (controller.signal.aborted) return;
      const theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : undefined;
      const separate = requested.scale === 'separate' && datasets.length > 1;
      chartNode.style.height = separate ? `${200 * datasets.length + 70}px` : '';
      if (!chart) {
        chart = echarts.init(chartNode, theme);
        observer = new ResizeObserver(() => chart.resize());
        observer.observe(chartNode);
      }
      const series = [];
      const summaries = [];
      for (const [index, row] of pointsByFile.entries()) {
        const style = requested.styles[index];
        const name = filenames[index];
        const points = requested.axis === 'log'
          ? row.points.map(([x, y]) => [x, y > 0 ? y : null]) : row.points;
        let uniqueName = name;
        for (let suffix = 2; series.some((series) => series.name === uniqueName); suffix++) {
          uniqueName = name + ' · ' + suffix;
        }
        series.push({ name: uniqueName, type: requested.type, data: points, showSymbol: points.length < 150,
          lineStyle: { type: style.line, color: style.color }, itemStyle: { color: style.color },
          symbol: style.symbol, connectNulls: false, symbolSize: 5, animation: false,
          xAxisIndex: separate ? index : 0, yAxisIndex: separate ? index : 0 });
        if (row.sampled || row.missingY || row.invalidX || row.limited) {
          const shown = points.filter(([, y]) => y !== null).length;
          summaries.push(`${uniqueName}：显示 ${shown} 点 / ${row.valid} 个有效点${row.sampled ? '，已降采样' : ''}${row.missingY ? `，缺失 Y ${row.missingY}` : ''}${row.invalidX ? `，无效 X ${row.invalidX}` : ''}${row.limited ? '，受解析上限限制' : ''}`);
        }
      }
      const grid = separate ? datasets.map((_, i) => ({ top: 45 + 200 * i, left: 62, right: 36, height: 118 }))
        : { top: 50, left: 62, right: 36, bottom: 82 };
      const xAxis = (gridIndex) => ({ gridIndex, type: 'value', scale: true,
        name: table.columns[requested.x].slice(0, 35), nameLocation: 'middle', nameGap: 28 });
      const yAxis = (gridIndex) => ({ gridIndex, type: requested.axis, scale: true,
        name: table.columns[requested.y].slice(0, 35) });
      const option = {
        animation: false,
        backgroundColor: theme ? '#181e28' : '#ffffff',
        tooltip: { trigger: 'item', renderMode: 'richText' },
        legend: { type: 'scroll', top: 0 },
        grid,
        xAxis: separate ? datasets.map((_, i) => xAxis(i)) : xAxis(0),
        yAxis: separate ? datasets.map((_, i) => yAxis(i)) : yAxis(0),
        dataZoom: separate ? datasets.flatMap((_, i) => [{ type: 'inside', xAxisIndex: i },
          { type: 'slider', xAxisIndex: i, top: 200 + 200 * i, height: 16 }])
          : [{ type: 'inside' }, { type: 'slider', bottom: 6 }],
        series
      };
      chart.resize();
      chart.setOption(option, { notMerge: true });
      rendered = { option, theme };
      png.disabled = svg.disabled = false;
      if (commonCount !== undefined) summaries.push(`共同 X 值 ${commonCount} 个。`);
      if (requested.axis === 'log') summaries.push('对数轴仅显示正 Y 值。');
      note.textContent = summaries.join(' ｜ ');
      if (remember) {
        const { styles, ...settings } = requested;
        const fileStyles = { ...saved.fileStyles, ...Object.fromEntries(fileKeys.map((fileKey, i) => [fileKey, styles[i]])) };
        saved = { ...settings, fileStyles };
        try { localStorage.setItem(key, JSON.stringify(saved)); } catch {}
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        chart?.clear();
        note.textContent = error.message;
      }
    }
  }
  void render();
}
