export const textExtensions = new Set(['txt', 'log', 'json', 'md', 'markdown', 'csv', 'tsv', 'dat']);
export function decodeText(bytes, encoding = 'auto') {
  if (encoding !== 'auto') return { text: new TextDecoder(encoding).decode(bytes), encoding };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' };
  }
}

export function textPreview(text, formatted) {
  const maxChars = 160_000;
  if (formatted && text.length <= maxChars) {
    try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Show invalid JSON verbatim. */ }
  }
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars };
}
