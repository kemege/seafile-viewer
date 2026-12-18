export const pixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhHsAAAAASUVORK5CYII=', 'base64'
);

function page(name, kind) {
  return Buffer.concat([Buffer.from([128, 1, name.length + 2, 0, 0]), Buffer.from(name), Buffer.from([kind, 12])]);
}

export function opjuFixture({ count = 2, noPreviews = false, ambiguous = false } = {}) {
  const firstLine = Buffer.from('CPYUA 4.3445 200\n');
  const header = Buffer.alloc(21 + 115 + 6);
  header.write('PrvwOPJU');
  header.writeUInt32LE(115, 16);
  header[20] = 10;
  header.writeDoubleLE(9.8002, 21 + 0x1b);
  header[21 + 115] = 10;
  header[header.length - 1] = 10;
  const book = page('Book1', 145);
  const sheet = Buffer.concat([Buffer.from([148, 6]), Buffer.from('Sheet1')]);
  const graph = page('Graph1', 144);
  const png1 = firstLine.length + header.length + book.length + sheet.length;
  const png2 = png1 + pixelPng.length + graph.length;
  const index = Buffer.alloc(48);
  if (!noPreviews) header.writeBigUInt64LE(BigInt(png2 + pixelPng.length), 8);
  index.writeBigUInt64LE(BigInt(count), 0);
  index.writeUInt32LE(32, 12);
  index.writeBigUInt64LE(BigInt(png2), 16);
  index.writeBigUInt64LE(BigInt(pixelPng.length), 24);
  index.writeBigUInt64LE(BigInt(png1), 32);
  index.writeBigUInt64LE(BigInt(pixelPng.length), 40);
  const secondPage = ambiguous ? Buffer.alloc(graph.length) : graph;
  return noPreviews ? Buffer.concat([firstLine, header, book, sheet, graph]) :
    Buffer.concat([firstLine, header, book, sheet, pixelPng, secondPage, pixelPng, index]);
}

