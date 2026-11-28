// DEV-41b: screenshots and timing of the History search in the UI preview (headless Edge, Chromium like WebView2).
// Usage: start `npm run preview:ui` (or with `-- --port N`), then
//   node docs/tech14/history-search-preview.mjs http://127.0.0.1:1430 [screenshotDir]
// Screenshots: 1280×720 and the same window at 125% (1024×576 CSS px, device scale 1.25). Timing: ?scenario=search-large
// (10 000 fictional entries), from the input event to the painted result line, median / max of 5 runs per phrase.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const base = (process.argv[2] ?? 'http://127.0.0.1:1430').replace(/\/$/, '');
const shots = resolve(process.argv[3] ?? 'docs/screenshots');
const edge = process.env.EDGE_PATH ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const port = 9300 + (process.pid % 500);
const profile = mkdtempSync(join(tmpdir(), 'dev41b-edge-'));
mkdirSync(shots, { recursive: true });
const browser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank'], { stdio: 'ignore' });

let socket, nextId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((done, fail) => {
  const id = ++nextId;
  pending.set(id, { done, fail });
  socket.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function waitFor(label, expression, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await evaluate(expression).catch(() => false)) return; await delay(100); }
  throw new Error(`Timeout: ${label}`);
}
const ready = `Boolean(document.querySelector('#history-search')) && !document.querySelector('#history-search').disabled`;
async function open(query, width, height, scale) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  await send('Page.navigate', { url: `${base}/${query}` });
  await waitFor('preview ready', ready);
  await delay(500);
}
// Types like a user (one input event per call) and waits for the result line.
const page = `
  window.__tm = {
    input: () => document.querySelector('#history-search'),
    set(value) { const input = this.input(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); },
    range(value) { const select = document.querySelector('.history-search-range select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value); select.dispatchEvent(new Event('change', { bubbles: true })); },
    frame: () => new Promise(done => requestAnimationFrame(() => setTimeout(done, 0))),
    line: () => document.querySelector('.history-search-summary')?.innerText ?? '',
    async settled() { const start = performance.now(); while (performance.now() - start < 120000) { await this.frame(); const text = this.line(); if (/wpis/.test(text) && !/Liczenie/.test(text)) return text; } throw new Error('no result: ' + this.line()); },
    async search(value) { this.input().focus(); this.set(''); await this.frame(); await this.frame(); const start = performance.now(); this.set(value); const text = await this.settled(); return { ms: performance.now() - start, text }; },
  }; true`;
async function screenshot(name, selector = 'section.history') {
  const box = await evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); node.scrollIntoView({ block: 'start' }); window.scrollBy(0, -8);
    const rect = node.getBoundingClientRect(); return { x: Math.max(0, rect.left + scrollX - 8), y: Math.max(0, rect.top + scrollY - 8), width: Math.ceil(rect.width) + 16, height: Math.min(Math.ceil(rect.height) + 16, 1400) }; })()`);
  await delay(200);
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...box, scale: 1 } });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  console.log(`screenshot ${name}.png ${box.width}x${box.height}`);
}
const layout = `(() => {
  const size = node => { const rect = node.getBoundingClientRect(); return [Math.round(rect.width), Math.round(rect.height)]; };
  const controls = [...document.querySelectorAll('.history-search input, .history-search select, .history-search button, .history-search-result > .empty button, .history-search-more button')].filter(node => node.getClientRects().length);
  return { width: innerWidth, scale: devicePixelRatio, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    controls: controls.map(node => [node.tagName.toLowerCase(), ...size(node)]), smallest: Math.min(...controls.map(node => node.getBoundingClientRect().height)) };
})()`;

try {
  let version;
  for (let i = 0; i < 100 && !version; i++) { version = await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.json()).catch(() => null); if (!version) await delay(100); }
  const target = (await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())).find(item => item.type === 'page');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.onmessage = event => { const message = JSON.parse(event.data); const waiting = pending.get(message.id); if (!waiting) return; pending.delete(message.id); if (message.error) waiting.fail(new Error(message.error.message)); else waiting.done(message.result); };
  await new Promise(done => { socket.onopen = done; });
  await send('Page.enable');
  console.log(`Edge ${version.Browser}`);

  for (const [suffix, width, height, scale] of [['1280x720', 1280, 720, 1], ['1280x720-dpi125', 1024, 576, 1.25]]) {
    await open('?view=timer', width, height, scale);
    await evaluate(page);
    await evaluate(`__tm.range('all'); true`);
    const found = await evaluate(`__tm.search('zolc')`);
    console.log(`${suffix} zolc: ${found.text.split('\n')[0]}`);
    console.log(`UI_LAYOUT history-search-${suffix} ${JSON.stringify(await evaluate(layout))}`);
    await screenshot(`history-search-result-${suffix}`);
    await evaluate(`__tm.search('studio lak')`);
    await screenshot(`history-search-pending-sleep-${suffix}`);
    await evaluate(`__tm.search('xyz brak')`);
    console.log(`UI_LAYOUT history-search-empty-${suffix} ${JSON.stringify(await evaluate(layout))}`);
    await screenshot(`history-search-empty-${suffix}`);
  }

  await open('?scenario=search-large&view=timer', 1280, 720, 1);
  await evaluate(page);
  const timing = {};
  for (const range of ['year', 'all']) {
    await evaluate(`__tm.range(${JSON.stringify(range)}); true`);
    const first = await evaluate(`__tm.search('a')`);
    const rows = {};
    for (const phrase of ['zolc', 'zolc w', 'lodz', 'studio lak', 'cwiczenia', 'spotkanie', 'a', 'xyz']) {
      const runs = [];
      let text = '';
      for (let i = 0; i < 5; i++) { const run = await evaluate(`__tm.search(${JSON.stringify(phrase)})`); runs.push(run.ms); text = run.text.split('\n')[0]; }
      runs.sort((a, b) => a - b);
      rows[phrase] = { median: Math.round(runs[2]), max: Math.round(runs[4]), result: text };
    }
    timing[range] = { first: { ms: Math.round(first.ms), result: first.text.split('\n')[0] }, rows };
  }
  console.log('\n| Okres | Fraza | Wynik | Od wpisania do wyniku: mediana / maks. (ms) |\n|---|---|---|---:|');
  for (const [range, value] of Object.entries(timing)) {
    console.log(`| ${range} | pierwsze wyszukiwanie (baza liczona od zera) | ${value.first.result} | ${value.first.ms} |`);
    for (const [phrase, row] of Object.entries(value.rows)) console.log(`| ${range} | \`${phrase}\` | ${row.result} | ${row.median} / ${row.max} |`);
  }
} finally {
  socket?.close();
  browser.kill();
  await delay(500);
  rmSync(profile, { recursive: true, force: true });
}
