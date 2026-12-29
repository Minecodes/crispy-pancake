import fs from 'fs';

const src = '.js/plugins';
const dest = '.js/src/plugins';

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync('.js/src', { recursive: true });
fs.cpSync(src, dest, { recursive: true, force: true });

console.log(`Copied ${src} -> ${dest}`);
