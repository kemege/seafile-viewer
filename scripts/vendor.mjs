import { copyFile, mkdir } from 'node:fs/promises';

const vendor = new URL('../public/vendor/', import.meta.url);
const echarts = new URL('../node_modules/echarts/', import.meta.url);
await mkdir(vendor, { recursive: true });
await Promise.all([
  copyFile(new URL('dist/echarts.min.js', echarts), new URL('echarts.min.js', vendor)),
  copyFile(new URL('LICENSE', echarts), new URL('echarts-LICENSE.txt', vendor)),
  copyFile(new URL('NOTICE', echarts), new URL('echarts-NOTICE.txt', vendor))
]);
