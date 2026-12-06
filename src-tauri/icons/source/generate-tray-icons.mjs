// Regenerates the notification-area (tray) icons in src-tauri/icons/tray from the concept A "Pierścień" glyph.
// Owner decision 06.12.2026 (premium-ui-makiety/09-ikony-marka.html, section 3): a monochrome glyph without a plate,
// in three states — idle (the mark), running (accent-filled centre), attention (amber badge) — and in two variants
// for a light and a dark taskbar (Windows setting SystemUsesLightTheme, not the app theme).
//
//   node src-tauri/icons/source/generate-tray-icons.mjs
//
// Like generate-icons.mjs, rendering uses headless Microsoft Edge: every size is drawn from vectors on the 16 px grid
// of the mockup, not scaled from a bitmap. The badge is cut out of the ring with real transparency (not a disc in the
// taskbar colour), because the Windows 11 taskbar can be translucent. The output is raw straight-alpha RGBA
// (width × height × 4 bytes, rows top to bottom), which src-tauri/src/tray_state.rs hands to Tauri unchanged, so the
// app needs no image decoder feature.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(dirname(here), 'tray');

export const TRAY_SIZES = [16, 20, 24, 32];
export const TRAY_STATES = ['idle', 'running', 'attention'];
export const TRAY_THEMES = {
  light: { fg: '#1b1b1b', accent: '#2b7a78', warn: '#a3660c' },
  dark: { fg: '#ffffff', accent: '#5bb0ac', warn: '#f0b44c' },
};

// The glyph on the 16 px grid of the mockup: a 3/4 ring (r 5.4, stroke 1.6) with a dot at its open end.
const r = 5.4, d = 8 - r * Math.SQRT1_2;
export function traySvg(state, theme) {
  const { fg, accent } = TRAY_THEMES[theme];
  let body = `<path d="M8 ${8 - r} A${r} ${r} 0 1 1 ${8 - r} 8" fill="none" stroke="${fg}" stroke-width="1.6" stroke-linecap="round"/>`
    + `<circle cx="${d}" cy="${d}" r="1.35" fill="${fg}"/>`;
  if (state === 'running') body += `<circle cx="8" cy="8" r="2.4" fill="${accent}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`;
}
// Attention badge (grid units): a transparent gap of radius 3.5 around an amber dot of radius 2.6.
export const BADGE = { cx: 12.4, cy: 12.4, gap: 3.5, dot: 2.6 };

const jobs = [];
for (const state of TRAY_STATES) for (const theme of Object.keys(TRAY_THEMES)) for (const size of TRAY_SIZES) {
  jobs.push({ name: `${state}-${theme}-${size}.rgba`, size, svg: traySvg(state, theme), badge: state === 'attention' ? TRAY_THEMES[theme].warn : null });
}

function render() {
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter((root) => root && isAbsolute(root))
    .map((root) => join(root, 'Microsoft/Edge/Application/msedge.exe'))
    .find((p) => existsSync(p));
  if (!edge) throw new Error('Microsoft Edge was not found; it renders the tray glyph.');
  const page = `<!doctype html><meta charset="utf-8"><pre id="out">pending</pre><script>
const jobs = ${JSON.stringify(jobs)};
const badge = ${JSON.stringify(BADGE)};
const load = (svg, size) => new Promise((ok, fail) => { const i = new Image(); i.onload = () => ok(i); i.onerror = fail;
  i.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.replace('<svg ', '<svg width="' + size + '" height="' + size + '" ')); });
(async () => {
  const result = {};
  for (const job of jobs) {
    const c = document.createElement('canvas'); c.width = job.size; c.height = job.size;
    const x = c.getContext('2d');
    x.drawImage(await load(job.svg, job.size), 0, 0, job.size, job.size);
    if (job.badge) {
      const k = job.size / 16;
      x.globalCompositeOperation = 'destination-out';
      x.beginPath(); x.arc(badge.cx * k, badge.cy * k, badge.gap * k, 0, Math.PI * 2); x.fill();
      x.globalCompositeOperation = 'source-over';
      x.fillStyle = job.badge;
      x.beginPath(); x.arc(badge.cx * k, badge.cy * k, badge.dot * k, 0, Math.PI * 2); x.fill();
    }
    const data = x.getImageData(0, 0, job.size, job.size).data;
    let binary = ''; for (const byte of data) binary += String.fromCharCode(byte);
    result[job.name] = btoa(binary);
  }
  document.getElementById('out').textContent = JSON.stringify(result);
})().catch((e) => { document.getElementById('out').textContent = 'ERROR ' + e; });
</script>`;
  const temp = mkdtempSync(join(tmpdir(), 'tm-tray-'));
  try {
    const html = join(temp, 'render.html');
    writeFileSync(html, page);
    const dom = execFileSync(edge, [
      '--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${join(temp, 'profile')}`,
      '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(html).href,
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const text = /<pre id="out">([\s\S]*?)<\/pre>/.exec(dom)?.[1];
    if (!text || !text.startsWith('{')) throw new Error(`Rendering failed: ${text ?? 'no output'}`);
    return Object.fromEntries(Object.entries(JSON.parse(text)).map(([k, v]) => [k, Buffer.from(v, 'base64')]));
  } finally {
    try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (error) { console.warn(`Could not remove ${temp}: ${error.message}`); }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const rendered = render();
  // Check every image first and write only when all are right, so a failure leaves no half-updated set.
  for (const { name, size } of jobs) {
    const buf = rendered[name];
    if (!buf || buf.length !== size * size * 4) throw new Error(`${name}: expected ${size * size * 4} bytes, got ${buf?.length}`);
  }
  mkdirSync(out, { recursive: true });
  for (const { name } of jobs) writeFileSync(join(out, name), rendered[name]);
  console.log(`OK: ${jobs.length} tray icons (${TRAY_STATES.join(', ')} × light, dark × ${TRAY_SIZES.join(', ')} px) in ${out}`);
}
