// 参考 md 的段落替换工具（避开编辑工具对个别 Unicode 的匹配问题）
// 用法: node md-replace.cjs <file> <startHeading> <endHeading> <newContentFile>
const fs = require('fs');
const [file, startHeading, endHeading, newContentFile] = process.argv.slice(2);
let s = fs.readFileSync(file, 'utf8');
const newContent = fs.readFileSync(newContentFile, 'utf8');
const a = s.indexOf(startHeading);
if (a < 0) { console.error('start heading not found: ' + startHeading); process.exit(1); }
const b = s.indexOf(endHeading, a);
if (b < 0) { console.error('end heading not found: ' + endHeading); process.exit(1); }
s = s.slice(0, a) + newContent + '\n' + s.slice(b);
fs.writeFileSync(file, s);
console.log('replaced section in', file);
