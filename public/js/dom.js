export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(label, onClick, className) {
  const node = element('button', label, className);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

export function select(options, value) {
  const node = element('select');
  for (const [key, label] of options) node.add(new Option(label, key));
  node.value = value;
  return node;
}

export function labeled(label, input) {
  const wrapper = element('label');
  wrapper.append(label, ' ', input);
  return wrapper;
}
