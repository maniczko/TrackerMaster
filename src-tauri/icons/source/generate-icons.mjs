// Regenerates the Windows app icons in src-tauri/icons from the two SVG masters in this folder.
// Concept A "Pierścień", chosen by the product owner on 06.12.2026.
//
//   node src-tauri/icons/source/generate-icons.mjs
//
// Rendering uses headless Microsoft Edge (signed by Microsoft, present on Windows 11): the masters are drawn into a
// <canvas> at each target size, so every size is rasterised from vectors, not scaled from a bitmap. Sizes up to 24 px
// use app-small.svg (flat plate, heavier ring); larger sizes use app-large.svg. icon.ico embeds PNG frames
// (16, 24, 32, 48, 64, 256), like the file it replaces. Android, iOS and icon.icns are not generated (not shipped on
// Windows) and stay as they are.
//
// The output is byte-identical between runs on the same Edge version. Another Edge version may antialias edges a
// little differently and so produce different bytes for the same image; tests/appIcons.test.mjs checks sizes and
// sampled pixels, not bytes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const icons = dirname(here);
const SMALL_MAX = 24;

const png = {
  '32x32.png': 32,
  '64x64.png': 64,
  '128x128.png': 128,
  '128x128@2x.png': 256,
  'icon.png': 512,
  'Square30x30Logo.png': 30,
  'Square44x44Logo.png': 44,
  'Square71x71Logo.png': 71,
  'Square89x89Logo.png': 89,
  'Square107x107Logo.png': 107,
  'Square142x142Logo.png': 142,
  'Square150x150Logo.png': 150,
  'Square284x284Logo.png': 284,
  'Square310x310Logo.png': 310,
  'StoreLogo.png': 50,
};
const ico = [16, 24, 32, 48, 64, 256];

// Only absolute install folders: an unset variable must not turn into a path relative to the current directory.
const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
  .filter((root) => root && isAbsolute(root))
  .map((root) => join(root, 'Microsoft/Edge/Application/msedge.exe'))
  .find((p) => existsSync(p));
if (!edge) throw new Error('Microsoft Edge was not found; it renders the SVG masters.');

const masters = {
  small: readFileSync(join(here, 'app-small.svg'), 'utf8'),
  large: readFileSync(join(here, 'app-large.svg'), 'utf8'),
};
const sizes = [...new Set([...Object.values(png), ...ico])].sort((a, b) => a - b);
const jobs = sizes.map((size) => ({ size, master: size <= SMALL_MAX ? 'small' : 'large' }));

const page = `<!doctype html><meta charset="utf-8"><pre id="out">pending</pre><script>
const masters = ${JSON.stringify(masters)};
const jobs = ${JSON.stringify(jobs)};
const load = (svg) => new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail;
  i.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
(async () => {
  const out = {};
  for (const { size, master } of jobs) {
    const svg = masters[master].replace('<svg ', '<svg width="' + size + '" height="' + size + '" ');
    const img = await load(svg);
    const c = document.createElement('canvas'); c.width = size; c.height = size;
    c.getContext('2d').drawImage(img, 0, 0, size, size);
    out[size] = c.toDataURL('image/png').split(',')[1];
  }
  document.getElementById('out').textContent = JSON.stringify(out);
})().catch((e) => { document.getElementById('out').textContent = 'ERROR ' + e; });
</script>`;

const temp = mkdtempSync(join(tmpdir(), 'tm-icons-'));
try {
  const html = join(temp, 'render.html');
  writeFileSync(html, page);
  const dom = execFileSync(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(temp, 'profile')}`,
    '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(html).href,
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = /<pre id="out">([\s\S]*?)<\/pre>/.exec(dom)?.[1];
  if (!text || !text.startsWith('{')) throw new Error(`Rendering failed: ${text ?? 'no output'}`);
  const rendered = Object.fromEntries(Object.entries(JSON.parse(text)).map(([k, v]) => [k, Buffer.from(v, 'base64')]));

  // Check every rendered size first and write only when all are right, so a failure leaves no half-updated set.
  const dimensions = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  for (const size of sizes) {
    const buf = rendered[size];
    if (!buf) throw new Error(`Rendering returned no ${size} px image`);
    const [w, h] = dimensions(buf);
    if (w !== size || h !== size) throw new Error(`${size} px: rendered ${w}x${h}`);
  }

  // ICO with PNG frames: ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes each) + PNG data.
  const frames = ico.map((size) => rendered[size]);
  const header = Buffer.alloc(6 + 16 * frames.length);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach((buf, i) => {
    const size = ico[i], at = 6 + 16 * i;
    header[at] = size >= 256 ? 0 : size; header[at + 1] = size >= 256 ? 0 : size;
    header[at + 2] = 0; header[at + 3] = 0;
    header.writeUInt16LE(1, at + 4); header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(buf.length, at + 8); header.writeUInt32LE(offset, at + 12);
    offset += buf.length;
  });

  for (const [name, size] of Object.entries(png)) writeFileSync(join(icons, name), rendered[size]);
  writeFileSync(join(icons, 'icon.ico'), Buffer.concat([header, ...frames]));
  console.log(`OK: ${Object.keys(png).length} PNG files and icon.ico (${ico.join(', ')} px) in ${icons}`);
} finally {
  // Edge may still hold its profile for a moment; a failed clean-up must not hide the real error.
  try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) { console.warn(`Could not remove ${temp}: ${error.message}`); }
}
