import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync, watch, writeSync } from 'node:fs';
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat, statfs, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectZipStore } from '../src/zipStore.ts';

// Registry settings are temporary, scoped to the test executable on a disposable runner.
assert.equal(process.platform, 'win32');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(process.env.RUNNER_TEMP && process.env.APPDATA);
const exe = resolve('src-tauri/target/release/tracker-master.exe');
const testDb = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'tracker.sqlite3');
// The running app reads the database every few seconds (rollback journal, no WAL). A commit needs the
// readers' shared locks released, and node:sqlite waits 0 ms by default, so a test write that met an app
// read failed with "database is locked" (main 91e2451, run 45233029351). Every test connection now waits
// for such short locks like the app's own connections do (rusqlite default 5 s); a lock held longer is a
// real failure. Tests that hold the write lock on purpose (holdWriteLock) are unaffected.
const SQLITE_BUSY_WAIT_MS = 15_000;
const openTestDb = (options = {}) => new DatabaseSync(testDb, { timeout: SQLITE_BUSY_WAIT_MS, ...options });
const normalDb = join(process.env.APPDATA, 'pl.tracker.personal', 'tracker.sqlite3');
await access(exe);
await assert.rejects(stat(testDb), { code: 'ENOENT' });
await assert.rejects(stat(normalDb), { code: 'ENOENT' });

const temp = await mkdtemp(join(process.env.RUNNER_TEMP, 'TrackerMaster-WebView-'));
const csvDirectory = await mkdtemp(join(temp, 'download-'));
const csvEvents = [];
const csvWatcher = watch(csvDirectory, (event, filename) => {
  csvEvents.push({ at: new Date().toISOString(), event, filename: filename?.toString() ?? null });
});
const csvSnapshot = async () => {
  try { return await readdir(csvDirectory); }
  catch (error) { return { error: error.code ?? error.message }; }
};
// UIQ-01/08 layout evidence: screenshots are uploaded as a CI artifact. These helpers only observe the app.
const screenshotDirectory = resolve('test-results', 'ui-screenshots');
await mkdir(screenshotDirectory, { recursive: true });
async function saveScreenshot(cdp, sessionId, name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
  await writeFile(join(screenshotDirectory, `${name}.png`), Buffer.from(data, 'base64'));
}
const inspectMainLayout = `(() => {
  const root = document.documentElement;
  const timer = document.querySelector('[aria-label="Pomiar czasu"]');
  const action = timer?.querySelector('.timer-stop button') ?? timer?.querySelector('.timer-start button');
  const box = action?.getBoundingClientRect();
  const area = element => { const rect = element?.getBoundingClientRect(); return rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom) } : null; };
  return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, scrollY: window.scrollY,
    card: area(timer), clock: area(timer?.querySelector('.clock')),
    action: box ? { text: action.textContent.trim(), top: Math.round(box.top), bottom: Math.round(box.bottom),
      left: Math.round(box.left), right: Math.round(box.right), height: Math.round(box.height) } : null };
})()`;
// UIQ-05 / WCAG 2.5.8: the project search is a 40 px field and every checkbox in the timer card has a target of
// at least 24×24 (the control or the label that wraps it). Collapsed settings are opened only for the measurement.
const inspectControlSizes = `(() => {
  const timer = document.querySelector('[aria-label="Pomiar czasu"]');
  const closed = [...(timer?.querySelectorAll('details:not([open])') ?? [])];
  closed.forEach(item => { item.open = true; });
  try {
    const size = element => { const rect = element.getBoundingClientRect(); return { width: Math.round(rect.width), height: Math.round(rect.height) }; };
    const frame = timer?.querySelector('.timer-picker .qp-search');
    const field = frame?.querySelector('input');
    const checkboxes = [...(timer?.querySelectorAll('input[type="checkbox"]') ?? [])].filter(item => item.getClientRects().length)
      .map(item => ({ name: (item.getAttribute('aria-label') || item.closest('label')?.textContent || '').trim().slice(0, 40), box: size(item), target: size(item.closest('label') ?? item) }));
    return { search: frame && field ? { frame: size(frame).height, field: size(field).height } : null, checkboxes };
  } finally { closed.forEach(item => { item.open = false; }); }
})()`;
// Detailed report with the saved client filter and reporting time zone (UIQ evidence; observation only).
async function captureReportDetail(cdp, sessionId, state) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  for (const [width, height] of [[1280, 720], [1920, 1080]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    try {
      await waitFor('report ' + state + ' at ' + width + 'x' + height, () => evaluate('window.innerWidth === ' + width + ' && window.innerHeight === ' + height));
      await delay(300);
      const box = await evaluate(`(() => {
        const report = document.querySelector('[aria-label="Raport czasu"]');
        if (!report?.querySelector('.report-detail tbody tr') || !report.querySelector('.report-scope-summary li')) return null;
        report.scrollIntoView({ block: 'start' });
        const rect = report.getBoundingClientRect();
        return { x: Math.max(0, rect.left + window.scrollX), y: Math.max(0, rect.top + window.scrollY),
          width: Math.ceil(rect.width), height: Math.ceil(rect.height),
          scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
      })()`);
      assert.ok(box, state + ': Detailed report with the scope summary is not visible');
      console.log('UI_LAYOUT report-detail-' + state + ' ' + width + 'x' + height + ' ' + JSON.stringify(box));
      assert.ok(box.scrollWidth <= box.clientWidth, 'report ' + state + ' ' + width + 'x' + height + ': the page scrolls horizontally');
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
        clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 } }, sessionId);
      await writeFile(join(screenshotDirectory, 'report-detail-' + state + '-' + width + 'x' + height + '.png'), Buffer.from(data, 'base64'));
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
}
// Reports Summary (DEV-30/31, package R1) on the selected client and the wide fixed range of the first window:
// final KPIs, the SVG chart driven by real keys, the legend and the client → project → task groups all equal
// the Detailed contribution of the single entry. Layout at 1280/1920 and at 125% scaling, with screenshots.
async function verifyReportSummary(cdp, sessionId, seconds) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const hms = value => [String(Math.floor(value / 3600)), ...[Math.floor(value % 3600 / 60), value % 60].map(part => String(part).padStart(2, '0'))].join(':');
  const report = '[aria-label="Raport czasu"]';
  const tab = label => `[...document.querySelectorAll(${JSON.stringify(report + ' button')})].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${tab('Podsumowanie')}.click()`);
  await waitFor('summary KPIs', () => evaluate(`document.querySelector('.report-kpis strong')?.textContent.trim() === ${JSON.stringify(hms(seconds))}`));
  const kpi = await evaluate(`[...document.querySelectorAll('.report-kpis > div')].map(tile => ({
    label: tile.querySelector('small').textContent.trim(), value: tile.querySelector('strong').textContent.trim(), note: tile.querySelectorAll('small')[1]?.textContent.trim() ?? '' }))`);
  console.log(`REPORT_SUMMARY kpi ${JSON.stringify(kpi)}`);
  assert.deepEqual(kpi.map(tile => tile.label), ['Łączny czas', 'Rozliczalny czas', '% rozliczalny', 'Średnio na dzień z pracą']);
  // The fixture project is not billable by default (D12 billable B: false unless the project says otherwise).
  assert.deepEqual([kpi[1].value, kpi[2].value], ['0:00:00', '0%']);
  const workDays = Number(kpi[3].note.match(/^(\d+)/)?.[1]);
  assert.ok(workDays === 1 || workDays === 2, `days with work: ${kpi[3].note}`);
  assert.equal(kpi[3].value, hms(Math.floor(seconds / workDays)), 'average over days with work (D12 variant B)');
  assert.equal(await evaluate(`Boolean(document.querySelector('.report-live'))`), false, 'no running or pending time in this window');

  const chart = await evaluate(`(() => {
    const bars = [...document.querySelectorAll('.report-chart-bar')];
    return { caption: document.querySelector('.report-chart h3')?.textContent, bars: bars.length,
      sum: bars.reduce((total, bar) => total + Number(bar.dataset.seconds), 0), tabbable: bars.filter(bar => bar.getAttribute('tabindex') === '0').length,
      legend: [...document.querySelectorAll('.report-chart-legend li')].map(item => item.textContent) };
  })()`);
  console.log(`REPORT_SUMMARY chart ${JSON.stringify(chart)}`);
  assert.equal(chart.caption, 'Czas według miesięcy', 'the 14-month range is shown by month');
  assert.equal(chart.bars, 14);
  assert.equal(chart.sum, seconds, 'chart buckets add up to the KPI total');
  assert.equal(chart.tabbable, 1, 'one tab stop (roving focus)');
  assert.equal(chart.legend.length, 1);
  assert.ok(chart.legend[0].includes(project) && chart.legend[0].includes(primaryClient) && chart.legend[0].includes(hms(seconds)));
  // Real keys through CDP: focus the bar with data, move left (tooltip follows), back right, Escape hides it.
  await evaluate(`document.querySelector('.report-chart-bar[tabindex="0"]').focus()`);
  const focused = () => evaluate(`({ from: document.activeElement?.dataset?.from ?? null, seconds: Number(document.activeElement?.dataset?.seconds ?? -1),
    tooltip: document.querySelector('[role="tooltip"]')?.textContent ?? null,
    described: Boolean(document.activeElement?.getAttribute('aria-describedby')) })`);
  const start = await focused();
  assert.equal(start.seconds, seconds);
  assert.ok(start.described && start.tooltip.includes(`Łącznie ${hms(seconds)}`) && start.tooltip.includes(project), `tooltip: ${start.tooltip}`);
  const press = async (key, code, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode }, sessionId);
  };
  await press('ArrowLeft', 'ArrowLeft', 37);
  const left = await waitFor('ArrowLeft moves the chart focus', async () => { const state = await focused(); return state.from !== start.from ? state : null; });
  assert.ok(left.tooltip?.includes('Łącznie') && left.described, 'the tooltip follows the keyboard');
  await press('ArrowRight', 'ArrowRight', 39);
  await waitFor('ArrowRight returns to the bar with data', async () => (await focused()).from === start.from);
  await press('Escape', 'Escape', 27);
  await waitFor('Escape hides the tooltip', async () => (await focused()).tooltip === null);

  const groupRows = () => evaluate(`[...document.querySelectorAll('.report-groups tbody tr')].map(row => ({ level: row.dataset.level,
    name: row.querySelector('th').textContent.replace(/^[▾▸]/, '').trim(), time: row.cells[1].textContent.trim(), share: row.cells[2].textContent.trim() }))`);
  const initial = await groupRows();
  assert.deepEqual(initial, [{ level: 'client', name: primaryClient, time: hms(seconds), share: '100%' }, { level: 'project', name: project, time: hms(seconds), share: '100%' }]);
  await evaluate(`[...document.querySelectorAll('.report-groups tbody tr[data-level="project"] button')][0].click()`);
  await waitFor('task level expands', async () => (await groupRows()).length === 3);
  assert.deepEqual((await groupRows())[2], { level: 'task', name: task, time: hms(seconds), share: '100%' });
  assert.equal(await evaluate(`document.querySelector('.report-groups tbody tr[data-level="project"] button').getAttribute('aria-expanded')`), 'true');
  assert.equal(await evaluate(`document.querySelector('.report-groups tfoot td').textContent.trim()`), hms(seconds));
  console.log('PASS: Reports Summary KPIs, chart (keyboard tooltip), legend and client → project → task groups equal the Detailed entry');

  await captureSection(cdp, sessionId, report, `Boolean(document.querySelector('.report-chart-bar'))`, 'report-summary');
  // 125% Windows scaling of a 1280×720 window: 1024×576 CSS px at device scale 1.25.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 576, deviceScaleFactor: 1.25, mobile: false }, sessionId);
  try {
    await waitFor('125% scaling applied', () => evaluate('window.innerWidth === 1024 && window.devicePixelRatio === 1.25'));
    await delay(300);
    const box = await evaluate(`(() => {
      const section = document.querySelector(${JSON.stringify(report)});
      section.scrollIntoView({ block: 'start' });
      const rect = section.getBoundingClientRect();
      const kpis = [...document.querySelectorAll('.report-kpis > div')].map(tile => tile.getBoundingClientRect());
      const overflowing = [...section.querySelectorAll('.report-kpis strong, .report-chart-legend li, .report-groups th')]
        .filter(element => element.scrollWidth > element.clientWidth + 1).length;
      return { x: Math.max(0, rect.left + window.scrollX), y: Math.max(0, rect.top + window.scrollY), width: Math.ceil(rect.width), height: Math.ceil(rect.height),
        scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, kpiTop: kpis.map(item => Math.round(item.top)), overflowing };
    })()`);
    console.log(`UI_LAYOUT report-summary-125pct 1024x576@1.25 ${JSON.stringify(box)}`);
    assert.ok(box.scrollWidth <= box.clientWidth, 'report summary at 125%: the page scrolls horizontally');
    assert.equal(box.overflowing, 0, 'report summary at 125%: text is clipped');
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 } }, sessionId);
    await writeFile(join(screenshotDirectory, 'report-summary-125pct-1024x576.png'), Buffer.from(data, 'base64'));
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  }
  await evaluate(`${tab('Szczegóły')}.click()`);
  await waitFor('Detailed shown after the summary check', () => evaluate(`Boolean(document.querySelector('.report-detail tbody tr'))`));
}
// Mini timer bar: 48×48 Start/Stop in a fixed place, title/clock/action not overlapping or covered, no page overflow.
const inspectCompactLayout = `(() => {
  const box = selector => {
    const rect = document.querySelector(selector)?.getBoundingClientRect();
    return rect ? { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top),
      bottom: Math.round(rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height) } : null;
  };
  const uncovered = selector => {
    const element = document.querySelector(selector);
    const rect = element?.getBoundingClientRect();
    const hit = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return Boolean(hit && (hit === element || element.contains(hit)));
  };
  const title = document.querySelector('.qp-context strong');
  return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    context: box('.qp-context'), clock: box('.qp-clock'), action: box('.qp-toggle'),
    clockUncovered: uncovered('.qp-clock'), actionUncovered: uncovered('.qp-toggle'),
    title: title?.textContent ?? null, titleTruncated: title ? title.scrollWidth > title.clientWidth : null };
})()`;
function assertCompactLayout(layout, label, reference) {
  console.log(`UI_LAYOUT widget-${label.replace(' ', '-')} ${JSON.stringify(layout)}`);
  assert.ok(layout.scrollWidth <= layout.clientWidth, `${label}: the mini timer scrolls horizontally`);
  assert.ok(layout.action && layout.action.width === 48 && layout.action.height === 48, `${label}: Start/Stop is not 48×48`);
  assert.ok(layout.context && layout.clock && layout.context.right <= layout.clock.left && layout.clock.right <= layout.action.left,
    `${label}: the title overlaps the clock or the clock overlaps Start/Stop`);
  assert.ok(layout.clockUncovered && layout.actionUncovered, `${label}: the clock or Start/Stop is covered`);
  if (reference) {
    assert.equal(layout.action.left, reference.action.left, `${label}: Start/Stop moved horizontally`);
    assert.equal(layout.action.top, reference.action.top, `${label}: Start/Stop moved vertically`);
  }
}
// UIQ evidence for a whole page section (beyond the viewport); observation plus layout checks.
async function captureSection(cdp, sessionId, selector, ready, name) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await waitFor(`${name} ready`, () => evaluate(ready));
  for (const [width, height] of [[1280, 720], [1920, 1080]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    try {
      await waitFor(`${name} at ${width}x${height}`, () => evaluate(`window.innerWidth === ${width} && window.innerHeight === ${height}`));
      await delay(300);
      const box = await evaluate(`(() => {
        const section = document.querySelector(${JSON.stringify(selector)});
        if (!section) return null;
        section.scrollIntoView({ block: 'start' });
        const rect = section.getBoundingClientRect();
        return { x: Math.max(0, rect.left + window.scrollX), y: Math.max(0, rect.top + window.scrollY), width: Math.ceil(rect.width), height: Math.ceil(rect.height),
          scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
      })()`);
      assert.ok(box, `${name}: section is missing`);
      console.log(`UI_LAYOUT ${name} ${width}x${height} ${JSON.stringify(box)}`);
      assert.ok(box.scrollWidth <= box.clientWidth, `${name} ${width}x${height}: the page scrolls horizontally`);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
        clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 } }, sessionId);
      await writeFile(join(screenshotDirectory, `${name}-${width}x${height}.png`), Buffer.from(data, 'base64'));
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
}
const historyByDayReady = `Boolean(document.querySelector('section.history tr.history-day .history-day-total'))`;
const reportCardReady = `(() => { const values = [...document.querySelectorAll('.report-glance dd')]; return values.length === 3 && values.every(node => /^\\d+:\\d{2}:\\d{2}$/.test(node.textContent.trim())); })()`;
async function captureMainLayout(cdp, sessionId, state, { requireTimerAction = true, requireTimerCard = false } = {}) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  for (const [width, height] of [[1280, 720], [1920, 1080]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    try {
      await waitFor(`${state} layout at ${width}x${height}`, () => evaluate(`window.innerWidth === ${width} && window.innerHeight === ${height}`));
      await evaluate('window.scrollTo(0, 0)');
      await delay(300);
      const layout = await evaluate(inspectMainLayout);
      console.log(`UI_LAYOUT main-${state} ${width}x${height} ${JSON.stringify(layout)}`);
      assert.ok(layout.scrollWidth <= layout.clientWidth,
        `${state} ${width}x${height}: the page scrolls horizontally (${layout.scrollWidth} > ${layout.clientWidth})`);
      if (requireTimerAction) {
        assert.ok(layout.action, `${state}: Start/Stop button is missing`);
        assert.equal(layout.scrollY, 0);
        assert.ok(layout.action.top >= 0 && layout.action.bottom <= height && layout.action.left >= 0 && layout.action.right <= width,
          `${state} ${width}x${height}: Start/Stop is not visible without scrolling`);
        assert.ok(layout.action.height >= 40, `${state}: Start/Stop is lower than 40px`);
      }
      if (requireTimerCard) {
        // Package 3: the review banner is compact, so the timer card and its clock stay in view without scrolling.
        assert.equal(layout.scrollY, 0);
        assert.ok(layout.card && layout.clock, `${state}: the timer card or its clock is missing`);
        assert.ok(layout.card.top >= 0 && layout.card.top < height && layout.clock.top >= layout.card.top && layout.clock.bottom <= height,
          `${state} ${width}x${height}: the timer card and its clock are not visible without scrolling (${JSON.stringify(layout)})`);
      }
      await saveScreenshot(cdp, sessionId, `main-${state}-${width}x${height}`);
      if (width === 1280) {
        const controls = await evaluate(inspectControlSizes);
        console.log(`UI_LAYOUT controls-${state} ${width}x${height} ${JSON.stringify(controls)}`);
        assert.ok(controls.search, `${state}: the project search is missing`);
        assert.ok(controls.search.frame >= 40 && controls.search.field >= 40, `${state}: the project search is lower than 40px (${JSON.stringify(controls.search)})`);
        assert.ok(controls.checkboxes.length > 0, `${state}: no checkbox measured in the timer card`);
        for (const item of controls.checkboxes) {
          assert.ok(item.target.width >= 24 && item.target.height >= 24, `${state}: checkbox "${item.name}" has a target below 24×24 (${JSON.stringify(item)})`);
        }
      }
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
}
const primaryClient = 'Klient Żuraw QA';
const secondClient = 'Klient Beta QA';
const project = 'Projekt kontrolny';
const task = 'Zadanie QA';
const primaryDescription = 'Pomiar klienta Żuraw';
const secondDescription = 'Pomiar wyłącznie klienta Beta';
const interruptedDescription = 'Pomiar przerwany przez zakończenie procesu';

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(label, operation) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(150);
  }
  // PR #83 review B3: a phase may log the state it waited for before the same failure (diagnostics only).
  if (waitForDiagnostic) await waitForDiagnostic(label).catch(error => console.log(`waitFor diagnostic failed: ${error.message}`));
  throw new Error(`Timed out: ${label}`);
}
let waitForDiagnostic = null;

async function connect(port, child) {
  let lastObservation = 'No response received';
  const endpoints = await waitFor('TrackerMaster WebView2 endpoints', async () => {
    assert.equal(child.exitCode ?? child.signalCode, null, 'TrackerMaster exited before its window was available');
    try {
      const base = `http://127.0.0.1:${port}/json`;
      const json = name => fetch(`${base}/${name}`, { signal: AbortSignal.timeout(1_000), redirect: 'error' }).then(r => r.json());
      const [browser, pages] = await Promise.all([json('version'), json('list')]);
      const page = pages.find(target => target.type === 'page' && /^https?:\/\/tauri\.localhost(?::\d+)?(?:\/|$)/.test(target.url));
      lastObservation = `${browser.Browser ?? 'WebView2'} responded with ${pages.length} targets, isolated page found: ${Boolean(page)}`;
      return browser.webSocketDebuggerUrl && page ? { browser: browser.webSocketDebuggerUrl, id: page.id } : null;
    } catch (error) {
      lastObservation = `${error.name}: ${error.cause?.code ?? error.message}`;
      return null;
    }
  }).catch(error => { throw new Error(`${error.message}. Last observation: ${lastObservation}`); });
  const endpoint = new URL(endpoints.browser);
  assert.equal(endpoint.protocol, 'ws:');
  assert.ok(['127.0.0.1', 'localhost'].includes(endpoint.hostname));
  assert.equal(endpoint.port, String(port));
  endpoint.hostname = '127.0.0.1';
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  const downloadEvents = [];
  let lastId = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Browser.downloadWillBegin' || message.method === 'Browser.downloadProgress') {
      const { guid, state, receivedBytes, totalBytes, suggestedFilename } = message.params;
      downloadEvents.push({ at: new Date().toISOString(), method: message.method, guid, state, receivedBytes, totalBytes, suggestedFilename });
    }
    pending.get(message.id)?.(message);
  });
  const opened = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 10_000);
    const complete = result => { clearTimeout(timer); resolve(result); };
    socket.addEventListener('open', () => complete(true), { once: true });
    socket.addEventListener('error', () => complete(false), { once: true });
  });
  if (!opened) {
    socket.close();
    throw new Error('Could not connect to the isolated WebView2 instance');
  }
  return {
    pageId: endpoints.id,
    downloadEvents,
    close: () => socket.close(),
    async send(method, params = {}, sessionId) {
      const id = ++lastId;
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`WebView2 did not respond to ${method}`)), 90_000);
          pending.set(id, message => message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result));
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        });
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
}

async function exercisePage(data, phase) {
  const fail = message => { throw new Error(message); };
  async function until(label, read) {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const found = read();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    fail(`Window did not reach: ${label}`);
  }
  const pick = selector => document.querySelector(selector);
  const normalizedText = element => element.textContent.trim();
  const report = '[aria-label="Raport czasu"]';
  const timer = '[aria-label="Pomiar czasu"]';
  const textButton = (parent, label) => [...document.querySelectorAll(`${parent} button`)].find(button => normalizedText(button) === label);
  const enabled = element => element && !element.disabled && element.getClientRects().length > 0 && element;
  async function click(label, read) {
    const button = await until(label, () => enabled(read()));
    button.click();
  }
  async function setValue(selector, value, event, index = 0) {
    const element = await until(selector, () => enabled(document.querySelectorAll(selector)[index]));
    const prototype = event === 'change' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event(event, { bubbles: true }));
  }
  const selected = select => select?.selectedOptions[0]?.textContent;
  const reportClient = () => pick('#report-client');
  const historyRow = description => [...document.querySelectorAll('section.history tbody tr')].find(row => row.textContent.includes(description));
  const recoveryMessage = () => [...document.querySelectorAll('[role="alert"] strong')].find(node => node.textContent === 'Pomiar wymaga weryfikacji.');
  async function waitForMeasurement() {
    await until('running timer', () => pick(`${timer} .status.running`));
    await until('at least five measured seconds', () => {
      const digits = pick(`${timer} .clock`).textContent.split(':').map(Number);
      return digits.length === 3 && digits.reduce((seconds, field) => seconds * 60 + field, 0) >= 5;
    });
  }
  const testProfileVisible = () => document.querySelector('[role="note"]')?.textContent.includes('Wersja testowa.');
  // Current data: the lists are enabled and the quick-start picker exists. The picker is disabled on
  // purpose only while a recovered timer awaits its end time (Start is blocked then), so it must be
  // enabled exactly when the "Pomiar wymaga weryfikacji." alert is absent.
  const pickerReady = () => {
    const search = pick(`${timer} .timer-picker [role="combobox"]`);
    return Boolean(search) && search.disabled === Boolean(recoveryMessage());
  };
  await until('test build and current data', () => testProfileVisible() && !pick(`${timer} select`)?.disabled &&
    pickerReady() && pick('#new-client'));

  if (phase === 'hotkey-restart' || phase === 'write-failure' || phase === 'write-failure-reopen' || phase === 'disk-full' || phase === 'short-sleep' || phase === 'idle-reminders' || phase === 'dev36-polish' || phase === 'calendar' || phase === 'calendar-month' || phase === 'calendar-entry' || phase === 'history-search' || phase === 'calendar-modes' || phase === 'calendar-drag' || phase === 'outside-decision' || phase === 'project-colours-internal' || phase === 'calendar-toggl-ux') return null;

  if (phase === 'recover' || phase === 'verify-recovery' || phase === 'draft-reopen') {
    if (phase === 'recover') {
      await until('interrupted timer requires verification', recoveryMessage);
      if (!pick(`${timer} .active-info`)?.textContent.includes(data.interruptedDescription) ||
          pick(`${timer} .clock`)?.textContent !== '—:—:—' || historyRow(data.interruptedDescription)) {
        fail('Restart presented the interrupted entry as confirmed work');
      }
      async function submitEnd(utc) {
        const date = new Date(utc);
        const pad = value => String(value).padStart(2, '0');
        const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
        const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
        await setValue('[role="alert"] input[type="datetime-local"]', `${day}T${time}`, 'input');
        await click('submit recovery end', () => textButton('.app-shell', 'Zapisz zakończenie'));
      }
      await submitEnd(data.recovery.invalidEnd);
      await until('end before start rejected', () => [...document.querySelectorAll('[role="alert"]')]
        .some(node => node.textContent.includes('Zakończenie nie może być przed rozpoczęciem pomiaru.')));
      if (!recoveryMessage() || historyRow(data.interruptedDescription)) fail('Rejected recovery changed the interrupted entry');
      await submitEnd(data.recovery.end);
    }
    const row = await until('resolved entry visible in History', () => historyRow(data.interruptedDescription));
    if (recoveryMessage() || !row.textContent.includes('wskazane ręcznie') ||
        row.querySelector('.duration')?.textContent !== data.recovery.displayDuration) {
      fail('History did not retain the manual recovery and its duration');
    }
    return null;
  }

  const restarted = phase !== 'initial';
  if (!restarted) {
    const navTo = label => click(`switch view to ${label}`, () => [...document.querySelectorAll('.view-switch button')].find(b => normalizedText(b) === label));
    async function create(kind, name, selectedIndex) {
      const input = `#new-${kind}`;
      await setValue(input, name, 'input');
      await click(`create ${kind}`, () => pick(input)?.form?.querySelector('button'));
      await until(`selected ${kind} ${name}`, () => selected(document.querySelectorAll(`${timer} select`)[selectedIndex]) === name);
    }
    async function measure(client, description, taskName, first = false) {
      await navTo('Projekty');
      await create('client', client, 0);
      await create('project', data.project, 1);
      if (taskName) await create('task', taskName, 2);
      await navTo('Timer');
      if (first) {
        // The quick-start picker reflects the same selection as the lists (no recent items yet).
        await until('picker shows the created target', () => pick(`${timer} .timer-picker [role="option"][aria-selected="true"]`)
          ?.getAttribute('aria-label') === `${taskName ?? 'Bez zadania'} — ${client} / ${data.project}`);
      }
      await setValue(`${timer} .timer-description input`, description, 'input');
      // Package 3: one main action under the clock; Start (idle) and Stop (running) share its place and size.
      const mainBox = () => {
        const card = pick(timer)?.getBoundingClientRect();
        const box = pick(`${timer} .timer-main button`)?.getBoundingClientRect();
        return card && box ? [box.left - card.left, box.top - card.top, box.width, box.height].map(Math.round).join(',') : null;
      };
      const idleBox = first ? mainBox() : null;
      if (first && (!idleBox || !pick(`${timer} .timer-main.timer-start button`))) fail('The main Start action is missing under the clock');
      if (first) {
        // A fast double click must send one start: the second click finds the request gate closed.
        const start = await until('start enabled', () => enabled(pick(`${timer} .timer-start button`)));
        start.click(); start.click();
      } else await click('start timer', () => pick(`${timer} .timer-start button`));
      await waitForMeasurement();
      if (first) {
        const runningBox = mainBox();
        if (!pick(`${timer} .timer-main.timer-stop button`) || runningBox !== idleBox) fail(`The main action moved or changed size between idle and running: ${idleBox} -> ${runningBox}`);
        console.log(`UI_LAYOUT main-action idle=${idleBox} running=${runningBox}`);
      }
      if ([...document.querySelectorAll('[role="alert"]')].some(node => node.textContent.includes('Nie udało się potwierdzić operacji'))) fail('A double click sent a second start');
      if (first) {
        // Package 3: Start and Stop are one button. A double click on Stop must not start a new timer: the second
        // click lands right after the button turned back into Start (quiet period from the end of the write).
        const stop = await until('stop enabled', () => enabled(pick(`${timer} .timer-main.timer-stop button`)));
        stop.click();
        const restart = await until('main action back to Start', () => enabled(pick(`${timer} .timer-main.timer-start button`)));
        restart.click();
        await new Promise(resolve => setTimeout(resolve, 1500));
        const entryRows = () => [...document.querySelectorAll('section.history tbody tr')].filter(row => row.textContent.includes(description) && row.querySelector('.entry-menu-trigger'));
        await until('completed entry in History', () => historyRow(description));
        if (pick(`${timer} .status.running`) || pick(`${timer} .timer-main.timer-stop button`) || entryRows().length !== 1) {
          fail(`A double click on Stop started a new timer (running: ${Boolean(pick(`${timer} .status.running`))}, entries: ${entryRows().length})`);
        }
      } else await click('stop timer', () => pick(`${timer} .timer-stop button`));
      await until('completed entry in History', () => historyRow(description));
      if (first) {
        await until('day and week totals next to the timer', () => /^Dziś \d+ (h \d+ )?min · Tydzień \d+ (h \d+ )?min/.test(pick(`${timer} .timer-totals`)?.textContent ?? ''));
        await until('History grouped by day', () => historyRow(description)?.closest('tbody')?.querySelector('tr.history-day th .history-day-total'));
      }
    }
    await measure(data.primaryClient, data.primaryDescription, data.task, true);
    await measure(data.secondClient, data.secondDescription);
    const archiveToggle = await until('show archived records', () =>
      [...document.querySelectorAll(`${timer} label`)].find(label => label.textContent.includes('Pokaż archiwum'))?.querySelector('input'));
    archiveToggle.click();
    await click('archive the second client project', () => textButton(timer, 'Archiwizuj projekt'));
    await until('project is archived', () => enabled(textButton(timer, 'Przywróć projekt')));
    if (!historyRow(data.primaryDescription) || !historyRow(data.secondDescription)) fail('Archiving the project removed history');
    await click('restore the second client project', () => textButton(timer, 'Przywróć projekt'));
    await until('project is restored', () => enabled(textButton(timer, 'Archiwizuj projekt')));
    await click('archive project before its client', () => textButton(timer, 'Archiwizuj projekt'));
    await until('project is archived before its client', () => enabled(textButton(timer, 'Przywróć projekt')));
    await click('archive the second client', () => textButton(timer, 'Archiwizuj klienta'));
    await until('client is archived', () => enabled(textButton(timer, 'Przywróć klienta')));
    if (!historyRow(data.primaryDescription) || !historyRow(data.secondDescription)) fail('Archiving the client removed history');
    await click('restore the second client', () => textButton(timer, 'Przywróć klienta'));
    await until('client is restored', () => enabled(textButton(timer, 'Archiwizuj klienta')));
    await until('client project remains archived', () => enabled(textButton(timer, 'Przywróć projekt')));
    await click('restore project after client', () => textButton(timer, 'Przywróć projekt'));
    await until('project restored after its client', () => enabled(textButton(timer, 'Archiwizuj projekt')));
    if (!historyRow(data.primaryDescription) || !historyRow(data.secondDescription)) fail('Restoring the client or project changed history');
    archiveToggle.click();
    console.log('PASS: archived and restored a project and client without removing either client history');
  }

  await click('open report', () => textButton(report, 'Otwórz raport'));
  await until('initial report', () => pick(`${report} .report-summary`));
  if (!restarted) {
    if (!textButton(report, 'Przygotuj podgląd CSV').disabled) fail('CSV was available without choosing a client');
    const option = [...reportClient().options].find(item => item.textContent === data.primaryClient);
    if (!option) fail('Created client missing from the report');
    await setValue('#report-client', option.value, 'change');
    // Fix a range around the test instant so crossing local midnight cannot hide the fixture.
    const year = new Date().getUTCFullYear();
    await setValue(`${report} input[type="date"]`, `${year - 1}-12-01`, 'input');
    await setValue(`${report} input[type="date"]`, `${year + 1}-01-31`, 'input', 1);
  }
  await until('selected client report', () => selected(reportClient()) === data.primaryClient &&
    pick(`${report} .report-scope-summary`)?.textContent.includes(data.primaryClient));
  await click('open detailed report', () => textButton(report, 'Szczegóły'));
  await until('client A entry in Detailed', () => pick('.report-detail tbody')?.textContent.includes(data.primaryDescription));
  const detailed = pick('.report-detail tbody');
  if (detailed.rows.length !== 1 || detailed.textContent.includes(data.secondDescription)) fail('Detailed report returned a foreign entry');
  const contribution = detailed.querySelectorAll('.duration')[1]?.textContent.trim();
  if (!/^\d+:\d{2}:\d{2}$/.test(contribution)) fail('Missing detailed duration');
  // Kept from main: the client total must match the single exported entry (Detailed and CSV preview).
  await click('open report summary', () => textButton(report, 'Podsumowanie'));
  await until('report total matches Detailed', () => pick(report + ' .report-summary strong')?.textContent.trim() === contribution);
  await click('reopen detailed report', () => textButton(report, 'Szczegóły'));
  await until('Detailed shown again', () => pick('.report-detail tbody')?.textContent.includes(data.primaryDescription));
  if (!restarted) {
    await click('prepare CSV', () => textButton(report, 'Przygotuj podgląd CSV'));
    await until('client CSV preview', () => pick('.export-preview tbody')?.textContent.includes(data.primaryDescription));
    const previewRows = pick('.export-preview tbody').rows;
    if (previewRows.length !== 1 || previewRows[0].textContent.includes(data.secondDescription)) fail('CSV preview returned a foreign entry');
    const previewContribution = previewRows[0].cells[8]?.textContent.match(/^(\d{2,}:\d{2}:\d{2}) \(\d+ s\)$/)?.[1];
    // The preview rows keep the export format (HH:MM:SS); the screen shows H:MM:SS (decision 3). Same seconds required.
    const seconds = value => value.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    if (!previewContribution || seconds(previewContribution) !== seconds(contribution)) fail('CSV preview duration differs from Detailed');
  } else {
    await click('open Settings view', () => [...document.querySelectorAll('.view-switch button')].find(b => normalizedText(b) === 'Ustawienia'));
    const settings = '[aria-label="Skrót klawiaturowy"]';
    await setValue(`${settings} select`, 'Alt', 'change');
    await setValue(`${settings} select`, 'F11', 'change', 1);
    await click('save custom mini timer shortcut', () => textButton(settings, 'Zapisz skrót'));
    await until('custom shortcut saved', () => pick(`${settings} [role="status"]`)?.textContent.includes('Ctrl + Alt + F11'));
    await click('return to Reports view', () => [...document.querySelectorAll('.view-switch button')].find(b => normalizedText(b) === 'Raporty'));
  }
  return contribution.split(':').reduce((seconds, field) => seconds * 60 + Number(field), 0);
}

function inspectWindow(action, primaryPid, windowHandle = '0') {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-File', 'tests/windows-window.ps1', action, String(primaryPid), windowHandle,
  ], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim();
}

async function verifySecondLaunch(primary, env) {
  const original = readInterruptedTimer();
  const window = await waitFor('native main window', () => inspectWindow('Find', primary.pid) || null);
  assert.equal(inspectWindow('Close', primary.pid, window), 'posted');
  await waitFor('X hides the existing window', () => inspectWindow('Visibility', primary.pid, window) === 'hidden');
  assert.deepEqual(readInterruptedTimer(), original);

  const secondary = spawn(exe, [], { env, stdio: 'ignore', windowsHide: true });
  try {
    const exit = await once(secondary, 'exit', { signal: AbortSignal.timeout(12_000) });
    assert.deepEqual(exit, [0, null], 'The second launch should activate the first process and exit');
  } finally {
    if (secondary.pid && secondary.exitCode === null && secondary.signalCode === null) {
      const stopped = once(secondary, 'exit');
      secondary.kill();
      await stopped;
    }
  }
  await waitFor('second launch restores the original window', () =>
    inspectWindow('Visibility', primary.pid, window) === 'visible');
  assert.equal(primary.exitCode, null);
  assert.deepEqual(readInterruptedTimer(), original);
  console.log(`PASS: X hid the original window, second launch restored it, and active entry #${original.id} was unchanged`);
}

async function verifyOccupiedShortcut(cdp, session) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-occupy-hotkey.ps1'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '', errors = '';
  helper.stdout.on('data', chunk => { output += chunk.toString(); });
  helper.stderr.on('data', chunk => { errors += chunk.toString(); });
  const exited = once(helper, 'exit');
  const selectAndSave = async key => {
    await evaluate(`(() => {
    const section = document.querySelector('[aria-label="Skrót klawiaturowy"]');
    const select = section.querySelectorAll('select')[1];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(key)});
    select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    // By its text: the section also has "Lista skrótów (?)" (#106) before the save button.
    await evaluate(`(() => { const save = [...document.querySelectorAll('[aria-label="Skrót klawiaturowy"] button')].find(button => button.textContent.trim() === 'Zapisz skrót'); if (!save) throw new Error('Missing Zapisz skrót'); save.click(); })()`);
  };
  try {
    await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Ustawienia')?.click()`);
    await waitFor('shortcut settings visible', () => evaluate(`!document.querySelector('.settings-view')?.hidden`));
    await waitFor('another process reserves Ctrl+Alt+F10', () => {
      assert.equal(helper.exitCode, null, `Shortcut reservation failed: ${errors}`);
      return output.includes('reserved');
    });
    await selectAndSave('F10');
    await waitFor('occupied shortcut is rejected', () => evaluate(`document.querySelector('[aria-label="Skrót klawiaturowy"] [role="alert"]')?.textContent.includes('niedostępny lub zajęty')`));
    assert.equal(await evaluate(`document.querySelector('[aria-label="Skrót klawiaturowy"] strong')?.textContent`), 'Ctrl + Alt + F11');
    assert.equal(await readFile(join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'shortcut.txt'), 'utf8'), 'Ctrl+Alt+F11');
    assert.equal(helper.exitCode, null, 'The other process must still own the shortcut during rejection');
    await verifyMiniTimer(cdp, session);
    assert.equal(helper.exitCode, null, 'The conflicting shortcut must still be reserved while testing the previous one');
    helper.stdin.end('\n');
    assert.deepEqual(await exited, [0, null], errors);
    await selectAndSave('F10');
    await waitFor('released shortcut can be saved', () => evaluate(`document.querySelector('[aria-label="Skrót klawiaturowy"] strong')?.textContent === 'Ctrl + Alt + F10'`));
    await selectAndSave('F11');
    await waitFor('original shortcut restored', () => evaluate(`document.querySelector('[aria-label="Skrót klawiaturowy"] strong')?.textContent === 'Ctrl + Alt + F11'`));
    assert.equal(await readFile(join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'shortcut.txt'), 'utf8'), 'Ctrl+Alt+F11');
    console.log('PASS: an actual shortcut conflict preserved the working old shortcut; releasing and retrying succeeded');
  } finally {
    if (helper.exitCode === null && helper.signalCode === null) {
      helper.stdin.end('\n');
      await exited;
    }
  }
}

async function verifyMiniTimer(cdp, mainSession) {
  const evaluate = async (session, expression) => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (result.exceptionDetails) {
      const cause = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`${cause} while checking ${expression.slice(0, 120)}`);
    }
    return result.result.value;
  };
  const findOtherWindow = async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find(target => target.type === 'page' && target.targetId !== cdp.pageId &&
      /^https?:\/\/tauri\.localhost(?::\d+)?\//.test(target.url));
  };
  const openWidget = async () => {
    await evaluate(mainSession, 'document.querySelector(".widget-open").click()');
    const target = await waitFor('native mini timer WebView2', findOtherWindow);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await waitFor('mini timer reads the configured shortcut', () => evaluate(sessionId,
      'document.querySelector(".qp-toggle")?.title.includes("Ctrl + Alt + F11") ?? false'
    ).catch(error => {
      if (!/Execution context was destroyed|Cannot find context/i.test(error.message)) throw error;
      return false;
    }));
    return sessionId;
  };
  const widget = await openWidget();
  const inspectTimerBar = () => evaluate(widget, `(() => {
    const clock = document.querySelector('.qp-clock').getBoundingClientRect();
    const action = document.querySelector('.qp-toggle').getBoundingClientRect();
    const bar = document.querySelector('.qp-bar').getBoundingClientRect();
    return { clockRight: clock.right, actionLeft: action.left, actionRight: action.right,
      actionWidth: action.width, actionHeight: action.height, barRight: bar.right };
  })()`);
  const idleBar = await inspectTimerBar();
  assert.ok(idleBar.actionWidth >= 44 && idleBar.actionHeight >= 44, 'Timer action should have a 44px target');
  assert.ok(idleBar.clockRight <= idleBar.actionLeft && idleBar.actionRight <= idleBar.barRight,
    'Timer action should follow the clock and fit inside the bar');
  const compactIdle = await evaluate(widget, inspectCompactLayout);
  assertCompactLayout(compactIdle, 'compact idle');
  await saveScreenshot(cdp, widget, 'widget-compact-idle');
  await evaluate(widget, `document.querySelector('[aria-label="Rozwiń panel"]').click()`);
  await waitFor('mini timer opens the focused project search', () => evaluate(widget,
    `document.activeElement === document.querySelector('[role="combobox"]')`));
  // UIQ-05: the same 40 px search field in the expanded mini timer (440×390).
  const widgetSearch = await evaluate(widget, `(() => { const size = element => Math.round(element.getBoundingClientRect().height); return { frame: size(document.querySelector('.qp-search')), field: size(document.querySelector('.qp-search input')) }; })()`);
  console.log(`UI_LAYOUT widget-search ${JSON.stringify(widgetSearch)}`);
  assert.ok(widgetSearch.frame >= 40 && widgetSearch.field >= 40, `mini timer search is lower than 40px: ${JSON.stringify(widgetSearch)}`);
  await evaluate(widget, `(() => {
    const input = document.activeElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(secondClient)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('search returns the second client project only', () => evaluate(widget, `(() => {
    const options = [...document.querySelectorAll('[role="option"]')];
    return options.length === 1 && options[0].getAttribute('aria-label') === ${JSON.stringify(`Bez zadania — ${secondClient} / ${project}`)};
  })()`));
  await saveScreenshot(cdp, widget, 'widget-expanded-search');
  const press = key => evaluate(widget, `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
  await press('ArrowDown');
  await waitFor('keyboard highlights the search result', () => evaluate(widget,
    `Boolean(document.querySelector('[role="combobox"]')?.getAttribute('aria-activedescendant'))`));
  await press('Enter');
  await waitFor('keyboard selection focuses the description', () => evaluate(widget, 'document.activeElement.id === "qp-description"'));
  await evaluate(widget, `(() => {
    const input = document.activeElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(interruptedDescription)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const pin = '[aria-label="Przypięcie na wierzchu"]';
  await waitFor('native pin preference is loaded', () => evaluate(widget,
    `document.querySelector(${JSON.stringify(pin)})?.getAttribute('aria-disabled') === 'false'`));
  await evaluate(widget, `document.querySelector(${JSON.stringify(pin)}).click()`);
  await waitFor('pinning succeeds', () => evaluate(widget,
    `document.querySelector(${JSON.stringify(pin)})?.getAttribute('aria-pressed') === 'true'`));
  assert.equal(await readFile(join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'widget-on-top.txt'), 'utf8'), 'true');
  await evaluate(widget, 'document.querySelector(".qp-toggle").focus()');
  const oldShortcut = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, modifiers: 2 | 8 }; // CDP: Control and Shift
  await cdp.send('Input.dispatchKeyEvent', { ...oldShortcut, type: 'keyDown' }, widget);
  await cdp.send('Input.dispatchKeyEvent', { ...oldShortcut, type: 'keyUp' }, widget);
  await delay(250);
  assert.equal(await evaluate(widget, 'document.querySelector(".qp-mini").dataset.mode'), 'idle',
    'The old shortcut must not activate a focused Start button');
  const focusTest = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-hotkey.ps1'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let focusOutput = '', focusErrors = '';
  focusTest.stdout.on('data', chunk => { focusOutput += chunk.toString(); });
  focusTest.stderr.on('data', chunk => { focusErrors += chunk.toString(); });
  const focusExit = once(focusTest, 'exit');
  try {
    await waitFor('hotkey sent with independent window focused', () => {
      assert.equal(focusTest.exitCode, null, `Focus helper stopped early: ${focusErrors}`);
      return focusOutput.includes('hotkey-sent');
    });
    await waitFor('timer starts while independent window remains open', async () => {
      assert.equal(focusTest.exitCode, null, `Focus helper stopped before timer started: ${focusErrors}`);
      return evaluate(widget, `document.querySelector('.qp-mini')?.dataset.mode === 'running'`);
    });
    assert.deepEqual(await focusExit, [0, null], focusErrors);
    assert.ok(focusOutput.includes('independent-window-focused'));
  } finally {
    if (focusTest.exitCode === null && focusTest.signalCode === null) {
      focusTest.kill();
      await focusExit;
    }
  }
  await waitFor('mini timer starts native measurement', () => evaluate(widget, `(() => {
    const clock = document.querySelector('.qp-clock');
    const elapsed = clock?.textContent.split(':').reduce((seconds, field) => seconds * 60 + Number(field), 0);
    return document.querySelector('.qp-mini')?.dataset.mode === 'running' && elapsed >= 5;
  })()`));
  const runningBar = await inspectTimerBar();
  assert.equal(runningBar.actionWidth, idleBar.actionWidth, 'Timer action width changes when running');
  assert.equal(runningBar.actionHeight, idleBar.actionHeight, 'Timer action height changes when running');
  assert.equal(runningBar.actionLeft, idleBar.actionLeft, 'Timer action moves when running');
  await saveScreenshot(cdp, widget, 'widget-expanded-running');
  const started = readInterruptedTimer();
  const close = session => evaluate(session, `document.querySelector('[aria-label="Zamknij mini timer"]').click()`)
    .catch(error => { if (!/Execution context was destroyed|Target closed|Session with given id not found/i.test(error.message)) throw error; });
  await close(widget);
  await waitFor('mini timer closes without stopping the timer', async () => !(await findOtherWindow()));
  const reopened = await openWidget();
  await waitFor('native pin and running timer restore in the reopened mini timer', () => evaluate(reopened, `(
    document.querySelector(${JSON.stringify(pin)})?.getAttribute('aria-pressed') === 'true'
    && document.querySelector('.qp-mini')?.dataset.mode === 'running'
  )`));
  assert.deepEqual(readInterruptedTimer(), started);
  const compactRunning = await evaluate(reopened, inspectCompactLayout);
  assertCompactLayout(compactRunning, 'compact running', compactIdle);
  assert.equal(compactRunning.title, interruptedDescription, 'The bar title should show the measurement description');
  await saveScreenshot(cdp, reopened, 'widget-compact-running');
  await close(reopened);
  await waitFor('reopened mini timer closes', async () => !(await findOtherWindow()));
  console.log('PASS: repeated key-downs in another focused window started exactly one timer; keyboard project search and restored pin also passed');
}

async function verifyAutostart(cdp, mainSession) {
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, mainSession);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const autostartKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const approvedKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
  const queryAutostart = () => {
    try {
      return execFileSync('reg.exe', ['query', autostartKey, '/v', 'TrackerMasterTest'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      if (error.status === 1) return null;
      throw error;
    }
  };
  try { execFileSync('reg.exe', ['delete', autostartKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
  try { execFileSync('reg.exe', ['delete', approvedKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
  try {
    // Launch with --autostart must never start an active timer automatically.
    assert.equal(await evaluate(`document.querySelector('.timer .clock')?.textContent?.trim()`), '0:00:00');
    assert.equal(await evaluate(`window.__TAURI_INTERNALS__.invoke('get_snapshot').then(s => s.active)`), null);
    await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Ustawienia')?.click()`);
    await waitFor('settings view visible', () => evaluate(`!document.querySelector('.settings-view')?.hidden`));
    const section = '[aria-label="Autostart Windows"]';
    await waitFor('autostart checkbox loaded', () => evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(`${section} input[type="checkbox"]`)});
      return box && !box.disabled && !box.checked;
    })()`));

    // Error + Ponów retry path before persistence (one-shot isolated test marker consumed by backend).
    const failFlag = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'fail-autostart-once.flag');
    await writeFile(failFlag, '1', 'utf8');
    await evaluate(`document.querySelector(${JSON.stringify(`${section} input[type="checkbox"]`)}).click()`);
    await waitFor('autostart error alert displayed', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(`${section} [role="alert"]`)})?.textContent.includes('Symulowany błąd zapisu autostartu'))`));
    assert.equal(queryAutostart(), null, 'Failed autostart write must not write HKCU\\Run');

    await evaluate(`document.querySelector(${JSON.stringify(`${section} [role="alert"] button`)}).click()`);
    await waitFor('autostart retry enabled setting', () => evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(`${section} input[type="checkbox"]`)});
      const status = document.querySelector(${JSON.stringify(`${section} [role="status"]`)});
      return box?.checked === true && Boolean(status?.textContent.includes('włączony'));
    })()`));
    const regOutput = queryAutostart();
    assert.ok(regOutput && regOutput.includes('TrackerMasterTest') && regOutput.includes('--autostart'), `Unexpected Run entry: ${regOutput}`);

    // Disable autostart and verify clean registry deletion.
    await evaluate(`document.querySelector(${JSON.stringify(`${section} input[type="checkbox"]`)}).click()`);
    await waitFor('autostart disabled in UI', () => evaluate(`(() => {
      const box = document.querySelector(${JSON.stringify(`${section} input[type="checkbox"]`)});
      const status = document.querySelector(${JSON.stringify(`${section} [role="status"]`)});
      return box?.checked === false && Boolean(status?.textContent.includes('wyłączony'));
    })()`));
    assert.equal(queryAutostart(), null, 'Disabling autostart must delete HKCU\\Run value');
    // PR #86 B1 / N5: turned off in Settings → Apps → Startup (StartupApproved\Run, odd first byte). The card says so,
    // the toggle is locked and Windows Settings is offered; the app does not override the user's choice.
    const boxSelector = JSON.stringify(`${section} input[type="checkbox"]`);
    const recheck = () => evaluate(`document.querySelector(${JSON.stringify(`${section} .autostart-recheck`)}).click()`);
    const card = () => evaluate(`(() => {
      const box = document.querySelector(${boxSelector});
      return { state: document.querySelector(${JSON.stringify(`${section} .autostart-state`)})?.dataset.state ?? null,
        checked: box?.checked ?? null, disabled: box?.disabled ?? null,
        settings: Boolean(document.querySelector(${JSON.stringify(`${section} .autostart-open-settings`)})) };
    })()`);
    await evaluate(`document.querySelector(${boxSelector}).click()`);
    await waitFor('autostart enabled before the Settings check', async () => {
      const now = await card();
      return now.state === 'enabled' && now.checked === true && now.disabled === false;
    });
    execFileSync('reg.exe', ['add', approvedKey, '/v', 'TrackerMasterTest', '/t', 'REG_BINARY', '/d', '030000000000000000000000', '/f'], { stdio: 'ignore', windowsHide: true });
    await recheck();
    await waitFor('card shows autostart turned off in Windows Settings', async () => {
      const now = await card();
      return now.state === 'disabled_by_user' && now.checked === false && now.disabled === true && now.settings === true;
    });
    assert.ok(queryAutostart()?.includes('--autostart'), 'Settings-disabled state keeps our own Run value untouched');
    execFileSync('reg.exe', ['delete', approvedKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true });
    await recheck();
    await waitFor('card shows autostart on again after Settings re-enabled it', async () => {
      const now = await card();
      return now.state === 'enabled' && now.checked === true && now.settings === false;
    });
    await evaluate(`document.querySelector(${boxSelector}).click()`);
    await waitFor('autostart disabled before the other-program check', async () => (await card()).state === 'disabled');
    assert.equal(queryAutostart(), null, 'Disabling autostart must delete HKCU\\Run value');

    // N1: a Run value with our name that points to another program is reported as such and never deleted.
    execFileSync('reg.exe', ['add', autostartKey, '/v', 'TrackerMasterTest', '/t', 'REG_SZ', '/d', 'C:\\Other\\other.exe --other', '/f'], { stdio: 'ignore', windowsHide: true });
    await recheck();
    await waitFor('card shows a Run value of another program', async () => {
      const now = await card();
      return now.state === 'other_program' && now.checked === false && now.disabled === false;
    });
    const kept = await evaluate(`window.__TAURI_INTERNALS__.invoke('set_autostart', { enabled: false })`);
    assert.equal(kept.state, 'other_program');
    assert.equal(kept.enabled, false);
    assert.ok(queryAutostart()?.includes('other.exe'), 'Disabling must not delete a Run value of another program');
    execFileSync('reg.exe', ['delete', autostartKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true });
    await recheck();
    await waitFor('card back to off after the other-program check', async () => (await card()).state === 'disabled');
    console.log('PASS: DEV-18 per-user Windows autostart toggles HKCU\\Run cleanly, handles error/retry, shows Settings-disabled and other-program entries without overriding them, and --autostart leaves timer stopped');
  } finally {
    await rm(join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'fail-autostart-once.flag'), { force: true });
    try { execFileSync('reg.exe', ['delete', autostartKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
    try { execFileSync('reg.exe', ['delete', approvedKey, '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
  }
}

async function verifyShortcutAfterRestart(cdp, mainSession) {
  const evaluate = async (session, expression) => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await waitFor('saved shortcut registered after restart', () => evaluate(mainSession, `(() => {
    const section = document.querySelector('[aria-label="Skrót klawiaturowy"]');
    return section?.querySelector('strong')?.textContent === 'Ctrl + Alt + F11' && section.textContent.includes('aktywny globalnie');
  })()`));
  await evaluate(mainSession, 'document.querySelector(".widget-open").click()');
  const target = await waitFor('mini timer after restart', async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find(item => item.type === 'page' && item.targetId !== cdp.pageId && /^https?:\/\/tauri\.localhost(?::\d+)?\//.test(item.url));
  });
  const { sessionId: widget } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await waitFor('mini timer ready after restart', () => evaluate(widget, `document.querySelector('.qp-toggle')?.title.includes('Ctrl + Alt + F11') ?? false`));
  await evaluate(widget, `document.querySelector('[aria-label="Rozwiń panel"]').click()`);
  await waitFor('project search after restart', () => evaluate(widget, `document.activeElement === document.querySelector('[role="combobox"]')`));
  await evaluate(widget, `(() => {
    const input = document.activeElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(secondClient)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('project available after restart', () => evaluate(widget, `(() => {
    const options = [...document.querySelectorAll('[role="option"]')];
    return options.length === 1 && options[0].getAttribute('aria-label') === ${JSON.stringify(`Bez zadania — ${secondClient} / ${project}`)};
  })()`));
  for (const key of ['ArrowDown', 'Enter']) {
    await evaluate(widget, `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
  }
  await waitFor('description focused after restart', () => evaluate(widget, 'document.activeElement.id === "qp-description"'));
  const description = 'Dwa naciśnięcia po restarcie';
  await evaluate(widget, `(() => {
    const input = document.activeElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(description)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const pressShortcut = () => {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'tests/windows-hotkey.ps1'], {
      timeout: 20_000, windowsHide: true, encoding: 'utf8',
    });
    assert.ok(output.includes('independent-window-focused'));
  };
  pressShortcut();
  await waitFor('first press starts measurement after restart', () => evaluate(widget, `document.querySelector('.qp-mini')?.dataset.mode === 'running'`));
  const activeDb = openTestDb({ readOnly: true });
  let entryId;
  try {
    const rows = activeDb.prepare(`SELECT e.id, e.ended_at, d.description FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id ORDER BY e.id`).all();
    assert.equal(rows.length, 4);
    assert.equal(rows[3].description, description);
    assert.equal(rows[3].ended_at, null);
    entryId = rows[3].id;
  } finally { activeDb.close(); }
  await evaluate(mainSession, `[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer')?.click()`);
  await waitFor('main window switched to Timer view', () => evaluate(mainSession, `!document.querySelector('.timer-view')?.hidden`));
  await waitFor('main window shows the active timer', () => evaluate(mainSession, `Boolean(document.querySelector('[aria-label="Pomiar czasu"] .timer-stop button:not(:disabled)'))`));
  await captureMainLayout(cdp, mainSession, 'running');
  await evaluate(mainSession, `(() => {
    const input = document.querySelector('[aria-label="Pomiar czasu"] .timer-picker [role="combobox"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(`${project} ${primaryClient}`)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const switchTarget = `Bez zadania — ${primaryClient} / ${project}`;
  const switchOption = `[...document.querySelectorAll('[aria-label="Pomiar czasu"] .timer-picker [role="option"]')].find(item => item.getAttribute('aria-label') === ${JSON.stringify(switchTarget)})`;
  await waitFor('other client project found by the picker', () => evaluate(mainSession, `Boolean(${switchOption})`));
  await evaluate(mainSession, `${switchOption}.click()`);
  await waitFor('picker choice is the same client and project in the lists', () => evaluate(mainSession, `(() => {
    const lists = document.querySelectorAll('[aria-label="Pomiar czasu"] select');
    return lists[0].selectedOptions[0]?.textContent === ${JSON.stringify(primaryClient)} && lists[1].selectedOptions[0]?.textContent === ${JSON.stringify(project)} && lists[2].value === '';
  })()`));
  await waitFor('switch enabled', () => evaluate(mainSession, `Boolean(document.querySelector('[aria-label="Pomiar czasu"] .timer-start button:not(:disabled)'))`));
  const replacementDescription = 'Przełączenie po błędzie zapisu';
  await evaluate(mainSession, `(() => {
    const input = document.querySelector('[aria-label="Pomiar czasu"] .timer-description input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(replacementDescription)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const switchDb = openTestDb();
  try {
    switchDb.exec("CREATE TRIGGER test_reject_timer_switch AFTER INSERT ON entry_descriptions BEGIN SELECT RAISE(FAIL, 'test switch write failure'); END");
    await evaluate(mainSession, `document.querySelector('[aria-label="Pomiar czasu"] .timer-start button').click()`);
    await waitFor('failed switch shows the write error', () => evaluate(mainSession, `[...document.querySelectorAll('[role="alert"]')].some(item => item.textContent.includes('Nie udało się potwierdzić operacji') && item.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`));
    assert.equal(await evaluate(mainSession, `document.body.textContent.includes('Przełączono zadanie.')`), false);
    const unchanged = switchDb.prepare('SELECT id, ended_at, duration_seconds FROM time_entries ORDER BY id').all();
    assert.equal(unchanged.length, 4);
    assert.equal(unchanged[3].id, entryId);
    assert.equal(unchanged[3].ended_at, null);
    assert.equal(unchanged[3].duration_seconds, null);
    assert.equal(await evaluate(mainSession, `document.querySelector('[aria-label="Pomiar czasu"] .timer-description input').value`), replacementDescription);
  } finally {
    switchDb.exec('DROP TRIGGER IF EXISTS test_reject_timer_switch');
    switchDb.close();
  }
  await waitFor('switch retry enabled', () => evaluate(mainSession, `Boolean(document.querySelector('[aria-label="Pomiar czasu"] .timer-start button:not(:disabled)'))`));
  await evaluate(mainSession, `document.querySelector('[aria-label="Pomiar czasu"] .timer-start button').click()`);
  await waitFor('switch retry succeeds', () => evaluate(mainSession, `document.body.textContent.includes('Przełączono zadanie.')`));
  const switchedDb = openTestDb({ readOnly: true });
  try {
    const rows = switchedDb.prepare(`SELECT e.id, e.started_at, e.ended_at, d.description FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id ORDER BY e.id`).all();
    assert.equal(rows.length, 5);
    assert.equal(rows[3].id, entryId);
    assert.equal(rows[3].ended_at, rows[4].started_at);
    assert.equal(rows[4].description, replacementDescription);
    assert.equal(rows[4].ended_at, null);
    entryId = rows[4].id;
  } finally { switchedDb.close(); }
  await waitFor('widget reflects the switched timer', () => evaluate(widget, `document.querySelector('.qp-mini')?.dataset.mode === 'running' && document.querySelector('.qp-context')?.textContent.includes(${JSON.stringify(primaryClient)})`));
  const failureDb = openTestDb();
  try {
    failureDb.exec("CREATE TRIGGER test_reject_timer_stop BEFORE UPDATE OF ended_at ON time_entries BEGIN SELECT RAISE(FAIL, 'test timer write failure'); END");
    await evaluate(mainSession, `document.querySelector('[aria-label="Pomiar czasu"] .timer-stop button').click()`);
    await waitFor('write failure is shown to the user', () => evaluate(mainSession, `[...document.querySelectorAll('[role="alert"]')].some(item => item.textContent.includes('Nie udało się potwierdzić operacji') && item.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`));
    await waitFor('timer still shown as running after the failed stop', () => evaluate(mainSession, `Boolean(document.querySelector('[aria-label="Pomiar czasu"] .status.running'))`));
    assert.equal(await evaluate(mainSession, `document.body.textContent.includes('Pomiar zatrzymany.')`), false);
    const unchanged = failureDb.prepare('SELECT id, ended_at, duration_seconds FROM time_entries ORDER BY id').all();
    assert.equal(unchanged.length, 5);
    assert.equal(unchanged[4].id, entryId);
    assert.equal(unchanged[4].ended_at, null);
    assert.equal(unchanged[4].duration_seconds, null);
  } finally {
    failureDb.exec('DROP TRIGGER IF EXISTS test_reject_timer_stop');
    failureDb.close();
  }
  await waitFor('switched timer runs for at least six seconds', () => evaluate(widget, `(() => {
    const clock = document.querySelector('.qp-clock');
    const elapsed = clock?.textContent.split(':').reduce((seconds, field) => seconds * 60 + Number(field), 0);
    return document.querySelector('.qp-mini')?.dataset.mode === 'running' && elapsed >= 6;
  })()`));
  pressShortcut();
  await waitFor('second press stops measurement after restart', () => evaluate(widget, `document.querySelector('.qp-mini')?.dataset.mode === 'idle'`));
  const stoppedDb = openTestDb({ readOnly: true });
  try {
    const rows = stoppedDb.prepare('SELECT id, ended_at, duration_seconds FROM time_entries ORDER BY id').all();
    assert.equal(rows.length, 5);
    assert.equal(rows[4].id, entryId);
    assert.ok(rows[4].ended_at && rows[4].duration_seconds >= 5);
  } finally { stoppedDb.close(); }
  console.log('PASS: failed Switch and Stop showed errors, preserved the running entry, and succeeded once on retry');
}

// DEV-24/27/28/29 (calendar package A). Fixed entries in the DST week 23–29.03.2026 of a dedicated client,
// so no assertion depends on the runner's clock. Expected totals follow TECH-09 in Europe/Warsaw and are
// the report's own figures for the same entries (tests/calendarModel.test.ts, "E2E fixture week").
const calendarFixture = {
  client: 'Klient kalendarza E2E', project: 'Tydzień ze zmianą czasu',
  entries: [
    ['2026-03-23T08:00:00Z', '2026-03-23T09:30:00Z', 'Kalendarz: poniedziałek rano'],
    ['2026-03-23T22:50:00Z', '2026-03-23T23:10:00Z', 'Kalendarz: przez północ'],
    ['2026-03-29T00:30:00Z', '2026-03-29T01:30:00Z', 'Kalendarz: zmiana czasu'],
  ],
  heading: '23–29 marca 2026', nextHeading: '30 marca – 5 kwietnia 2026',
  days: ['1:40:00', '0:10:00', '0:00:00', '0:00:00', '0:00:00', '0:00:00', '1:00:00'], week: '2:50:00', blocks: 4,
};
async function verifyCalendar(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  assert.equal((await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } })).time_zone, 'Europe/Warsaw');
  const clientId = await invoke('create_client', { name: calendarFixture.client });
  const projectId = await invoke('create_project', { clientId, name: calendarFixture.project });
  for (const [startedAt, endedAt, description] of calendarFixture.entries) {
    await invoke('create_project_manual_entry', { projectId, taskId: null, startedAt, endedAt, description });
  }
  // A running timer must survive switching views (no stop, no second timer).
  await invoke('start_project_timer', { projectId, taskId: null, expectedActiveId: null, description: 'Kalendarz: pomiar w tle' });
  const active = () => invoke('get_snapshot').then(snapshot => snapshot.active && { id: snapshot.active.id, ended: snapshot.active.ended_at });
  const running = await waitFor('timer running before the calendar', active);
  await waitFor('main window shows the running timer', () => evaluate(`Boolean(document.querySelector('[aria-label="Pomiar czasu"] .status.running'))`));
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('calendar opens', () => evaluate(`Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-week-total')) && document.querySelector('.timer-view').hidden`));
  const setDate = value => evaluate(`(() => {
    const input = document.querySelector('[aria-label="Kalendarz"] input[type="date"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await setDate('2026-03-25');
  const read = `(() => {
    const root = document.querySelector('[aria-label="Kalendarz"]');
    return { heading: root.querySelector('.calendar-range')?.textContent, week: root.querySelector('.calendar-week-total')?.textContent,
      days: [...root.querySelectorAll('.calendar-day-total')].map(node => node.textContent),
      blocks: root.querySelectorAll('.calendar-block').length,
      labels: [...root.querySelectorAll('.calendar-block')].map(node => node.getAttribute('aria-label')) };
  })()`;
  // The entries above were created outside the window's own actions; the shared report read follows the
  // snapshot (2.5 s), so the week is complete well within the wait. The last state is logged on a timeout.
  let lastWeek = null;
  const week = await waitFor('fixture week shown', async () => {
    lastWeek = await evaluate(read);
    return lastWeek.heading === calendarFixture.heading && lastWeek.blocks === calendarFixture.blocks ? lastWeek : null;
  }).catch(error => { throw new Error(`${error.message}; last calendar state: ${JSON.stringify(lastWeek)}`); });
  assert.deepEqual(week.days, calendarFixture.days, 'calendar day totals differ from the report for the fixture week');
  assert.equal(week.week, calendarFixture.week);
  assert.equal(week.blocks, calendarFixture.blocks, 'the midnight entry must give one block on each day');
  assert.ok(week.labels.some(label => label.includes('23:50–24:00')) && week.labels.some(label => label.includes('00:00–00:10')));
  assert.ok(week.labels.some(label => label.includes('01:30–03:30')), 'the DST entry keeps its wall-clock range');
  // UI_LAYOUT at 1280×720: blocks inside their day column, never covering each other, at least 24 px tall.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false }, sessionId);
  try {
    await waitFor('calendar at 1280x720', () => evaluate('window.innerWidth === 1280 && window.innerHeight === 720'));
    await evaluate(`document.querySelector('[aria-label="Kalendarz"] .calendar-block').scrollIntoView({ block: 'center' })`);
    await delay(300);
    const layout = await evaluate(`(() => {
      const columns = [...document.querySelectorAll('.calendar-column')];
      const blocks = columns.flatMap((column, day) => [...column.querySelectorAll('.calendar-block')].map(block => {
        const box = block.getBoundingClientRect(); const area = column.getBoundingClientRect();
        return { day, top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height,
          inside: box.left >= area.left - 0.5 && box.right <= area.right + 0.5 };
      }));
      const overlaps = blocks.filter((a, i) => blocks.some((b, j) => j > i && a.day === b.day && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5)).length;
      window.scrollTo(0, 0);
      const body = document.querySelector('.calendar-body'); const head = document.querySelector('.calendar-head');
      const hour = document.querySelectorAll('.calendar-hours span')[2].getBoundingClientRect().top - document.querySelectorAll('.calendar-hours span')[1].getBoundingClientRect().top;
      const visibleAxis = Math.min(body.getBoundingClientRect().bottom, window.innerHeight) - head.getBoundingClientRect().bottom;
      return { count: blocks.length, minHeight: Math.min(...blocks.map(block => block.height)), allInside: blocks.every(block => block.inside), overlaps,
        visibleAxis: Math.round(visibleAxis), visibleHours: Math.round(10 * visibleAxis / hour) / 10, headSticky: getComputedStyle(head).position,
        scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
    })()`);
    console.log(`UI_LAYOUT calendar-week 1280x720 ${JSON.stringify(layout)}`);
    assert.ok(layout.allInside && layout.overlaps === 0, 'calendar blocks leave their column or cover each other');
    assert.ok(layout.minHeight >= 24, 'a calendar block is lower than 24 px');
    assert.ok(layout.scrollWidth <= layout.clientWidth, 'the calendar page scrolls horizontally');
    // PR #63 review: the grid fills the window; at least 8 hours of the axis are visible at 1280×720.
    assert.ok(layout.visibleHours >= 8, `only ${layout.visibleHours} h of the calendar axis are visible at 1280x720`);
    assert.equal(layout.headSticky, 'sticky');
    await saveScreenshot(cdp, sessionId, 'calendar-week-1280x720');
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  }
  // Keyboard: Enter opens the details of a focused block, Escape closes them.
  await evaluate(`document.querySelector('[aria-label="Kalendarz"] .calendar-block').focus()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, sessionId);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId);
  await waitFor('block details open', () => evaluate(`Boolean(document.querySelector('.calendar-details'))`));
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  await waitFor('block details closed, focus back on the block', () => evaluate(`!document.querySelector('.calendar-details') && document.activeElement?.classList.contains('calendar-block')`));
  // Week navigation.
  await evaluate(`document.querySelector('[aria-label="Następny tydzień"]').click()`);
  await waitFor('next week', async () => { const value = await evaluate(read); return value.heading === calendarFixture.nextHeading && value.week === '0:00:00' && value.blocks === 0; });
  await evaluate(`document.querySelector('[aria-label="Poprzedni tydzień"]').click()`);
  await waitFor('back to the fixture week', async () => { const value = await evaluate(read); return value.heading === calendarFixture.heading && value.week === calendarFixture.week; });
  // Back to the timer: the same timer is still running; then it is stopped for the next phases.
  assert.deepEqual(await active(), running, 'switching views stopped or replaced the timer');
  await evaluate(`${viewButton('Timer')}.click()`);
  await waitFor('timer view again with the same running timer', () => evaluate(`!document.querySelector('.timer-view').hidden && Boolean(document.querySelector('[aria-label="Pomiar czasu"] .status.running'))`));
  assert.deepEqual(await active(), running, 'returning to the timer stopped or replaced the timer');
  await invoke('stop_timer', { expectedActiveId: running.id });
  await waitFor('calendar timer stopped', async () => (await active()) === null);
  console.log('PASS: calendar week equals the report (midnight and DST), navigation and keyboard details, and the timer survives view changes');
}

// DEV-25 / PTT-46 (calendar package C): the month grid. Fixed entries in October 2025 of a dedicated client,
// so nothing depends on the runner's clock; expected figures are the report's own (reportByDay) for the same
// entries in Europe/Warsaw (tests/calendarMonthModel.test.ts, "E2E fixture month").
const calendarMonthFixture = {
  client: 'Klient kalendarza miesięcznego E2E', project: 'Miesiąc z przełomami',
  entries: [
    ['2025-09-30T21:50:00Z', '2025-09-30T22:10:00Z', 'Miesiąc: przełom września 23:50–00:10'],
    ['2025-10-01T08:00:00Z', '2025-10-01T09:30:00Z', 'Miesiąc: pierwszy dzień'],
    ...[0, 15, 30, 45, 60].map((minutes, index) => {
      const at = Date.parse('2025-10-15T07:00:00Z') + minutes * 60_000;
      return [new Date(at).toISOString().replace('.000', ''), new Date(at + 10 * 60_000).toISOString().replace('.000', ''), `Miesiąc: krótki wpis ${index + 1}`];
    }),
    ['2025-10-25T23:00:00Z', '2025-10-26T01:00:00Z', 'Miesiąc: zmiana czasu'],
    ['2025-10-31T22:50:00Z', '2025-10-31T23:10:00Z', 'Miesiąc: przełom października 23:50–00:10'],
  ],
  month: '2025-10', heading: 'październik 2025', rows: 5, total: '4:40:00',
  cells: { '2025-09-30': '00:10', '2025-10-01': '01:40', '2025-10-15': '00:50', '2025-10-26': '02:00', '2025-10-31': '00:10', '2025-11-01': '00:10' },
  outside: ['2025-09-30', '2025-11-01'], many: '2025-10-15', manyCount: 5, week: '13–19 października 2025', weekTotal: '0:50:00',
};
async function verifyCalendarMonth(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const press = async (key, code, keyCode, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }, sessionId);
  };
  assert.equal((await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } })).time_zone, 'Europe/Warsaw');
  const clientId = await invoke('create_client', { name: calendarMonthFixture.client });
  const projectId = await invoke('create_project', { clientId, name: calendarMonthFixture.project });
  for (const [startedAt, endedAt, description] of calendarMonthFixture.entries) {
    await invoke('create_project_manual_entry', { projectId, taskId: null, startedAt, endedAt, description });
  }
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  const modeButton = label => `[...document.querySelectorAll('.calendar-mode button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('calendar opens', () => evaluate(`Boolean(${modeButton('Miesiąc')})`));
  await evaluate(`${modeButton('Miesiąc')}.click()`);
  await waitFor('month view opens', () => evaluate(`Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-month-total')) && ${modeButton('Miesiąc')}.getAttribute('aria-pressed') === 'true'`));
  await evaluate(`(() => {
    const input = document.querySelector('[aria-label="Kalendarz"] input[type="month"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(calendarMonthFixture.month)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const read = `(() => {
    const root = document.querySelector('[aria-label="Kalendarz"]');
    const cells = Object.fromEntries([...root.querySelectorAll('.month-cell')].map(cell => [cell.dataset.date, {
      total: cell.querySelector('.month-day-total')?.textContent ?? '', outside: cell.classList.contains('is-outside'),
      shown: cell.querySelectorAll('.month-entry').length, more: cell.querySelector('.month-more')?.textContent ?? '',
      label: cell.getAttribute('aria-label') }]));
    return { heading: root.querySelector('.calendar-range')?.textContent, total: root.querySelector('.calendar-month-total')?.textContent,
      rows: root.querySelectorAll('.month-row').length - 1, cells };
  })()`;
  // The entries were created outside the window's own actions; the shared report read follows the snapshot.
  let last = null;
  const month = await waitFor('fixture month shown', async () => {
    last = await evaluate(read);
    return last.heading === calendarMonthFixture.heading && last.total === calendarMonthFixture.total ? last : null;
  }).catch(error => { throw new Error(`${error.message}; last month state: ${JSON.stringify(last && { heading: last.heading, total: last.total })}`); });
  assert.equal(month.rows, calendarMonthFixture.rows, 'October 2025 is a 5-row month');
  for (const [date, total] of Object.entries(calendarMonthFixture.cells)) {
    assert.equal(month.cells[date]?.total, total, `cell ${date} differs from the report`);
  }
  for (const date of calendarMonthFixture.outside) assert.equal(month.cells[date].outside, true, `${date} must be styled as a neighbouring month`);
  assert.equal(month.cells['2025-10-01'].outside, false);
  // The neighbouring days' 00:10 are drawn but not added: the month total is the October days only.
  assert.equal(month.cells[calendarMonthFixture.many].shown, 3);
  assert.equal(month.cells[calendarMonthFixture.many].more, `+${calendarMonthFixture.manyCount - 3}`);
  assert.ok(/(^|[^0-9])1:40:00/.test(month.cells['2025-10-01'].label), 'the cell label carries the exact seconds, H:MM:SS without a leading zero');

  // UI_LAYOUT: no cell content overflows, no horizontal page scroll, 40 px controls; 1280×720 and 125 % DPI.
  for (const [name, metrics] of [['calendar-month-1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }],
    ['calendar-month-1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`month at ${name}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(300);
      const layout = await evaluate(`(() => {
        const over = element => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;
        const cells = [...document.querySelectorAll('.month-cell')];
        const entries = [...document.querySelectorAll('.month-entry')];
        const controls = [...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-toolbar button, [aria-label="Kalendarz"] .calendar-toolbar select, [aria-label="Kalendarz"] .calendar-toolbar input')];
        const box = cells[0].getBoundingClientRect();
        window.scrollTo(0, 0);
        return { cells: cells.length, overflowingCells: cells.filter(over).map(cell => cell.dataset.date),
          entriesOutside: entries.filter(entry => { const a = entry.getBoundingClientRect(), b = entry.closest('.month-cell').getBoundingClientRect(); return a.right > b.right + 0.5 || a.bottom > b.bottom + 0.5; }).length,
          smallControls: controls.filter(control => control.getBoundingClientRect().height < 40).map(control => control.getAttribute('aria-label') || control.textContent.trim()),
          cellWidth: Math.round(box.width), cellHeight: Math.round(box.height),
          scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
      })()`);
      console.log(`UI_LAYOUT ${name} ${JSON.stringify(layout)}`);
      assert.equal(layout.cells, calendarMonthFixture.rows * 7);
      assert.deepEqual(layout.overflowingCells, [], 'a month cell overflows');
      assert.equal(layout.entriesOutside, 0, 'an entry leaves its cell');
      assert.deepEqual(layout.smallControls, [], 'a calendar control is lower than 40 px');
      assert.ok(layout.scrollWidth <= layout.clientWidth, 'the month page scrolls horizontally');
      await saveScreenshot(cdp, sessionId, name);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }

  // Keyboard: arrows move between days, Enter opens the day's details, Escape closes them.
  await evaluate(`document.querySelector('.month-cell[data-date="2025-10-14"]').focus()`);
  await press('ArrowRight', 'ArrowRight', 39);
  await waitFor('arrow moves to the next day', () => evaluate(`document.activeElement?.dataset.date === ${JSON.stringify(calendarMonthFixture.many)}`));
  await press('Enter', 'Enter', 13, '\r');
  await waitFor('day details open', () => evaluate(`document.querySelectorAll('.month-details li').length === ${calendarMonthFixture.manyCount}`));
  assert.ok((await evaluate(`document.querySelector('.month-details-total')?.textContent`)).includes(calendarMonthFixture.weekTotal));
  await press('Escape', 'Escape', 27);
  await waitFor('day details closed, focus back on the day', () => evaluate(`!document.querySelector('.month-details') && document.activeElement?.dataset.date === ${JSON.stringify(calendarMonthFixture.many)}`));
  // A day leads to its week, with the same total as the week view.
  await press('Enter', 'Enter', 13, '\r');
  await waitFor('day details open again', () => evaluate(`Boolean(document.querySelector('.month-details'))`));
  await evaluate(`[...document.querySelectorAll('.month-details button')].find(button => button.textContent.trim() === 'Pokaż tydzień').click()`);
  await waitFor('week of the chosen day', () => evaluate(`document.querySelector('.calendar-range')?.textContent === ${JSON.stringify(calendarMonthFixture.week)} && document.querySelector('.calendar-week-total')?.textContent === ${JSON.stringify(calendarMonthFixture.weekTotal)}`));
  // Back to the month: it remembers October 2025; then the calendar is left in the week view for later runs.
  await evaluate(`${modeButton('Miesiąc')}.click()`);
  await waitFor('month remembered', () => evaluate(`document.querySelector('.calendar-range')?.textContent === ${JSON.stringify(calendarMonthFixture.heading)} && document.querySelector('.calendar-month-total')?.textContent === ${JSON.stringify(calendarMonthFixture.total)}`));
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await evaluate(`${viewButton('Timer')}.click()`);
  await waitFor('timer view again', () => evaluate(`!document.querySelector('.timer-view').hidden`));
  console.log('PASS: calendar month equals the report (month ends, DST, neighbouring days not counted), +N, no overflow at 1280x720 and 125 %, keyboard and the way to the week');
}

// DEV-26 (calendar package B): add and edit time from the calendar. Its own client and a fixed past week
// (9–15.03.2026, CET), so nothing depends on the runner's clock; Warsaw wall time = UTC + 1 h in that week.
const calendarEntryFixture = {
  client: 'Klient kalendarza B E2E', project: 'Dodawanie z kalendarza', date: '2026-03-11', heading: '9–15 marca 2026',
  existing: ['2026-03-10T08:00:00Z', '2026-03-10T09:00:00Z', 'Kalendarz B: istniejący wpis'],
  description: 'Kalendarz B: dodany kliknięciem',
};
function calendarEntryRows(client = calendarEntryFixture.client) {
  const db = openTestDb({ readOnly: true });
  try {
    return db.prepare(`SELECT e.id, e.started_at, e.ended_at, e.duration_seconds, COALESCE(d.description, '') AS description,
        EXISTS(SELECT 1 FROM billable_entries b WHERE b.entry_id=e.id) AS billable,
        (SELECT COUNT(*) FROM entry_revisions r WHERE r.entry_id=e.id) AS timeRevisions,
        (SELECT COUNT(*) FROM billing_revisions r WHERE r.entry_id=e.id) AS billingRevisions,
        (SELECT COUNT(*) FROM entry_draft_resolutions r WHERE r.entry_id=e.id) AS resolutions
      FROM time_entries e JOIN projects p ON p.id=e.project_id JOIN clients c ON c.id=p.client_id
      LEFT JOIN entry_descriptions d ON d.entry_id=e.id
      WHERE c.name=? AND NOT EXISTS(SELECT 1 FROM entry_deletions x WHERE x.entry_id=e.id) ORDER BY e.id`).all(client).map(row => ({ ...row }));
  } finally { db.close(); }
}
async function verifyCalendarEntry(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const key = async (name, code, keyCode, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode }, sessionId);
  };
  const dialog = 'dialog.calendar-entry-dialog';
  const inDialog = selector => `document.querySelector(${JSON.stringify(`${dialog} ${selector}`)})`;
  const setValue = (selector, value, event) => evaluate(`(() => {
    const element = ${inDialog(selector)};
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
    return true;
  })()`);
  const alertText = `[...document.querySelectorAll(${JSON.stringify(`${dialog} [role="alert"]`)})].map(node => node.textContent).join(' | ')`;
  const readWeek = `(() => { const root = document.querySelector('[aria-label="Kalendarz"]');
    return { heading: root.querySelector('.calendar-range')?.textContent, week: root.querySelector('.calendar-week-total')?.textContent,
      days: [...root.querySelectorAll('.calendar-day-total')].map(node => node.textContent), blocks: root.querySelectorAll('.calendar-block').length,
      note: root.querySelector('.calendar-entry-note')?.textContent ?? null }; })()`;
  // A real mouse click on an EMPTY slot at a wall-clock minute of a day column (scrolled into view first).
  // The point must hit the column itself: a block there would open that entry instead of a new one.
  const clickSlot = async (date, minute) => {
    const point = await evaluate(`(() => {
      const body = document.querySelector('.calendar-body'); const column = document.querySelector('.calendar-column[data-date="${date}"]');
      body.scrollTop = Math.max(0, ${minute} * column.getBoundingClientRect().height / 1440 - 120);
      const box = column.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + ${minute} * box.height / 1440;
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: hit === column ? 'column' : hit?.closest('.calendar-block') ? 'block: ' + hit.closest('.calendar-block').getAttribute('aria-label') : String(hit?.className) };
    })()`);
    assert.equal(point.hit, 'column', `the slot ${date} ${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')} is not empty`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 }, sessionId);
  };

  const clientId = await invoke('create_client', { name: calendarEntryFixture.client });
  const projectId = await invoke('create_project', { clientId, name: calendarEntryFixture.project });
  const [existingStart, existingEnd, existingDescription] = calendarEntryFixture.existing;
  await invoke('create_project_manual_entry', { projectId, taskId: null, startedAt: existingStart, endedAt: existingEnd, description: existingDescription });
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('calendar opens for package B', () => evaluate(`Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-week-total'))`));
  await evaluate(`(() => { const input = document.querySelector('[aria-label="Kalendarz"] input[type="date"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(calendarEntryFixture.date)});
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await waitFor('fixture week of package B', async () => { const value = await evaluate(readWeek); return value.heading === calendarEntryFixture.heading && value.blocks === 1; });

  // 1. Add: a click at 10:20 opens "Nowy wpis" 10:15–10:45 (quarter-hour, +30 min); Enter saves.
  await clickSlot(calendarEntryFixture.date, 10 * 60 + 20);
  await waitFor('new entry dialog', () => evaluate(`Boolean(${inDialog('h3')}?.textContent === 'Nowy wpis' && document.querySelector(${JSON.stringify(dialog)}).open)`));
  const readOpened = `({ start: ${inDialog('input[type="datetime-local"]')}.value, end: document.querySelectorAll(${JSON.stringify(`${dialog} input[type="datetime-local"]`)})[1].value,
    focus: document.activeElement?.closest('label')?.firstChild?.textContent })`;
  let opened = null;
  await waitFor('focus on the first field of the new entry', async () => { opened = await evaluate(readOpened); return opened.focus === 'Klient'; })
    .catch(error => { throw new Error(`${error.message}; dialog state: ${JSON.stringify(opened)}`); });
  assert.deepEqual(opened, { start: '2026-03-11T10:15', end: '2026-03-11T10:45', focus: 'Klient' });
  await evaluate(`${inDialog('button[type="submit"]')}.click()`);
  await waitFor('missing project is named', async () => (await evaluate(alertText)).includes('Wybierz klienta i projekt.'));
  await setValue('select', String(clientId), 'change');
  await waitFor('project list for the client', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[1].options].some(option => option.value === ${JSON.stringify(String(projectId))})`));
  await evaluate(`(() => { const element = document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[1];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(element, ${JSON.stringify(String(projectId))});
    element.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await evaluate(`${inDialog('.calendar-entry-billable input')}.click()`);
  await evaluate(`${inDialog('textarea')}.focus()`);
  await cdp.send('Input.insertText', { text: calendarEntryFixture.description }, sessionId);
  assert.equal(await evaluate(`${inDialog('.calendar-entry-length strong')}.textContent`), '0:30:00');
  // UI_LAYOUT of the dialog at 1280×720 and at 125 % (1024×576 CSS px): inside the window, controls ≥ 40 px, no horizontal scroll,
  // and no field drawn over another or past the dialog (c6e460a: en-US date-time fields overlapped each other and the length).
  const dialogLayout = `(() => { const box = document.querySelector(${JSON.stringify(dialog)}).getBoundingClientRect();
    const controls = [...document.querySelectorAll(${JSON.stringify(`${dialog} button, ${dialog} select, ${dialog} input[type="datetime-local"]`)})];
    return { inside: box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight + 0.5 && box.right <= innerWidth + 0.5, width: Math.round(box.width), height: Math.round(box.height),
      minControl: Math.min(...controls.map(node => node.getBoundingClientRect().height)), scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
      modal: document.querySelector(${JSON.stringify(dialog)}).matches(':modal'), overlaps: (() => {
      const parts = [...document.querySelectorAll(${JSON.stringify(`${dialog} select, ${dialog} input[type="datetime-local"], ${dialog} textarea, ${dialog} .calendar-entry-length strong, ${dialog} .actions button`)})]
        .map(node => ({ name: node.closest('label')?.firstChild?.textContent?.trim() || node.textContent.trim() || node.tagName, rect: node.getBoundingClientRect() }));
      const pairs = [];
      for (const [i, a] of parts.entries()) for (const b of parts.slice(i + 1)) {
        if (a.rect.left < b.rect.right - 0.5 && b.rect.left < a.rect.right - 0.5 && a.rect.top < b.rect.bottom - 0.5 && b.rect.top < a.rect.bottom - 0.5) pairs.push(a.name + " / " + b.name);
      }
      return pairs.concat(parts.filter(part => part.rect.left < box.left - 0.5 || part.rect.right > box.right + 0.5).map(part => part.name + " / dialog edge")); })() }; })()`;
  for (const [label, metrics] of [['1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }], ['1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`calendar entry dialog at ${label}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(300);
      const layout = await evaluate(dialogLayout);
      console.log(`UI_LAYOUT calendar-entry-dialog ${label} ${JSON.stringify(layout)}`);
      assert.ok(layout.inside && layout.modal, `the entry dialog leaves the window at ${label}`);
      assert.ok(layout.minControl >= 40, `a dialog control is lower than 40 px at ${label}`);
      assert.ok(layout.scrollWidth <= layout.clientWidth, `the page scrolls horizontally at ${label}`);
      assert.deepEqual(layout.overlaps, [], `dialog fields overlap at ${label}`);
      await saveScreenshot(cdp, sessionId, `calendar-entry-dialog-${label}`);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
  await evaluate(`${inDialog('textarea')}.focus()`);
  await key('Enter', 'Enter', 13, '\r');
  await waitFor('new entry saved and dialog closed', async () => { const value = await evaluate(readWeek); return !(await evaluate(`Boolean(document.querySelector(${JSON.stringify(dialog)}))`)) && value.note === 'Dodano wpis.' && value.blocks === 2; });
  let rows = calendarEntryRows();
  assert.equal(rows.length, 2, 'one click and one Enter must add exactly one entry');
  const added = rows[1];
  assert.deepEqual({ ...added, id: 0 }, { id: 0, started_at: '2026-03-11T09:15:00.000Z', ended_at: '2026-03-11T09:45:00.000Z', duration_seconds: 1800,
    description: calendarEntryFixture.description, billable: 1, timeRevisions: 0, billingRevisions: 0, resolutions: 0 });

  // 2. Overlap: a click on the EMPTY slot at 08:50 on 10.03 gives 08:45–09:15, which overlaps the existing 09:00–10:00.
  // (CI run 45294267451 clicked at 09:20, i.e. on the existing block itself, which correctly opened its edit form.)
  await clickSlot('2026-03-10', 8 * 60 + 50);
  const readOverlap = `({ title: ${inDialog('h3')}?.textContent ?? null, start: ${inDialog('input[type="datetime-local"]')}?.value ?? null,
    end: document.querySelectorAll(${JSON.stringify(`${dialog} input[type="datetime-local"]`)})[1]?.value ?? null, alerts: ${alertText} })`;
  let overlap = null;
  await waitFor('overlap is refused in the form', async () => { overlap = await evaluate(readOverlap); return overlap.alerts.includes('Ten czas nakłada się na istniejący pomiar'); })
    .catch(error => { throw new Error(`${error.message}; dialog state: ${JSON.stringify(overlap)}`); });
  assert.deepEqual({ ...overlap, alerts: undefined }, { title: 'Nowy wpis', start: '2026-03-10T08:45', end: '2026-03-10T09:15', alerts: undefined });
  await evaluate(`${inDialog('button[type="submit"]')}.click()`);
  await delay(500);
  assert.equal((await evaluate(readOverlap)).title, 'Nowy wpis', 'a refused overlap must keep the form open');
  // Escape from the description field: the dialog's own cancel, not a date picker's.
  await evaluate(`${inDialog('textarea')}.focus()`);
  await key('Escape', 'Escape', 27);
  await waitFor('overlap dialog closed with Escape', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)}) && document.activeElement?.classList.contains('calendar-add')`));
  assert.deepEqual(calendarEntryRows(), rows, 'a refused overlap changed the database');

  // 3. Edit with a database that cannot be written: error shown, no partial change, the draft kept; one retry saves once.
  const blockOf = description => `[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-block')].find(node => node.getAttribute('aria-label').startsWith(${JSON.stringify(description)}))`;
  await evaluate(`${blockOf(calendarEntryFixture.description)}.focus()`);
  await key('Enter', 'Enter', 13, '\r');
  await waitFor('edit dialog with the entry loaded', () => evaluate(`${inDialog('h3')}?.textContent === 'Edycja wpisu #${added.id}' && ${inDialog('input[type="datetime-local"]')}?.value === '2026-03-11T10:15'`));
  await evaluate(`(() => { const element = document.querySelectorAll(${JSON.stringify(`${dialog} input[type="datetime-local"]`)})[1];
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '2026-03-11T11:15:00');
    element.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`${inDialog('.calendar-entry-billable input')}.click()`);
  assert.equal(await evaluate(`${inDialog('.calendar-entry-length strong')}.textContent`), '1:00:00');
  const draftPath = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'entry-drafts', `entry-${added.id}.json`);
  const lock = holdWriteLock();
  try {
    await evaluate(`${inDialog('button[type="submit"]')}.click()`);
    await waitFor('save error in the edit dialog', async () => {
      const text = await evaluate(alertText);
      return text.includes('Nie zapisano:') && text.includes('Nie udało się zapisać lub odczytać danych lokalnych');
    });
    assert.deepEqual(calendarEntryRows(), rows, 'a failed calendar correction changed the database');
    assert.ok(existsSync(draftPath), 'the failed correction must keep its local draft');
    assert.deepEqual(await evaluate(`({ end: document.querySelectorAll(${JSON.stringify(`${dialog} input[type="datetime-local"]`)})[1].value,
      billable: ${inDialog('.calendar-entry-billable input')}.checked, retry: ${inDialog('button[type="submit"]')}.textContent })`),
      { end: '2026-03-11T11:15', billable: false, retry: 'Spróbuj ponownie' });
  } finally { lock.release(); }
  await evaluate(`${inDialog('button[type="submit"]')}.click()`);
  await waitFor('retried correction saved', async () => (await evaluate(readWeek)).note === 'Zmiany wpisu zostały zapisane.' && !(await evaluate(`Boolean(document.querySelector(${JSON.stringify(dialog)}))`)));
  rows = calendarEntryRows();
  assert.equal(rows.length, 2, 'the retry added an entry');
  assert.deepEqual({ ...rows[1] }, { ...added, ended_at: '2026-03-11T10:15:00.000Z', duration_seconds: 3600, billable: 0, timeRevisions: 1, billingRevisions: 1, resolutions: 1 });
  assert.ok(!existsSync(draftPath), 'the applied draft must be removed');

  // 4. The week equals the report data for the same entries, without duplicates (Tue 1 h, Wed 1 h).
  const week = await waitFor('calendar refreshed after the edit', async () => { const value = await evaluate(readWeek); return value.week === '2:00:00' && value.blocks === 2 ? value : null; });
  assert.deepEqual(week.days, ['0:00:00', '1:00:00', '1:00:00', '0:00:00', '0:00:00', '0:00:00', '0:00:00']);
  const report = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
  const inWeek = report.entries.filter(entry => entry.started_at >= '2026-03-08T23:00:00' && entry.started_at < '2026-03-15T23:00:00');
  assert.deepEqual(inWeek.map(entry => entry.id).sort((a, b) => a - b), rows.map(row => row.id));
  assert.equal(inWeek.reduce((sum, entry) => sum + entry.duration_seconds, 0), 7200, 'the report has other seconds than the calendar for the week');
  await saveScreenshot(cdp, sessionId, 'calendar-entry-saved-1280x720');

  // 5. A running timer only shows details (no edit form) and is not changed by the calendar.
  await invoke('start_project_timer', { projectId, taskId: null, expectedActiveId: null, description: 'Kalendarz B: pomiar w tle' });
  const activeId = await waitFor('package B timer running', () => invoke('get_snapshot').then(snapshot => snapshot.active?.id));
  await evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-nav button')].find(button => button.textContent.trim() === 'Dziś').click()`);
  await waitFor('running block in this week', () => evaluate(`Boolean(document.querySelector('.calendar-block[data-running="true"]'))`));
  await evaluate(`document.querySelector('.calendar-block[data-running="true"]').click()`);
  await waitFor('running block shows details only', () => evaluate(`Boolean(document.querySelector('div.calendar-details')) && !document.querySelector(${JSON.stringify(dialog)})`));
  await key('Escape', 'Escape', 27);
  await invoke('stop_timer', { expectedActiveId: activeId });
  await waitFor('package B timer stopped', () => invoke('get_snapshot').then(snapshot => snapshot.active === null));
  await evaluate(`${viewButton('Timer')}.click()`);
  console.log(`PASS: DEV-26 calendar add (slot 10:15–10:45, Enter), overlap refused, edit with a failed write changed nothing and kept the draft, one retry saved one correction (#${added.id}), week 2:00:00 equals the report`);
}

// DEV-38: moving and resizing calendar blocks (mouse and keyboard). Its own client and a fixed past week
// (16–22.02.2026, CET: Warsaw wall time = UTC + 1 h), so nothing depends on the runner's clock. Real pointer
// input through CDP (press, several moves, release); every save goes through the DEV-26 correction service.
const calendarDragFixture = {
  client: 'Klient przeciągania E2E', project: 'Przeciąganie w kalendarzu', date: '2026-02-18', heading: '16–22 lutego 2026', month: '2026-02',
  moved: ['2026-02-17T08:00:00Z', '2026-02-17T09:00:00Z', 'Przeciąganie: wpis A'],
  obstacle: ['2026-02-17T13:00:00Z', '2026-02-17T14:00:00Z', 'Przeciąganie: przeszkoda'],
  keyboard: ['2026-02-19T08:00:00Z', '2026-02-19T08:30:27Z', 'Przeciąganie: klawiatura'],
};
async function verifyCalendarDrag(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const key = async (name, code, keyCode, modifiers = 0, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: keyCode, modifiers, ...(text ? { text } : {}) }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode, modifiers }, sessionId);
  };
  const mouse = (type, x, y, extra = {}) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra }, sessionId);
  const fixture = calendarDragFixture;
  // The phase's running timer belongs to the same client: `all` has it, `rows` only the three fixture entries
  // (run 45620837329 counted the timer as a fourth row and reported it as a duplicate).
  let runningId = null;
  const all = () => calendarEntryRows(fixture.client);
  const rows = () => all().filter(row => row.id !== runningId);
  const draftPath = id => join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'entry-drafts', `entry-${id}.json`);
  const readWeek = `(() => { const root = document.querySelector('[aria-label="Kalendarz"]');
    return { heading: root.querySelector('.calendar-range')?.textContent, week: root.querySelector('.calendar-week-total')?.textContent,
      days: [...root.querySelectorAll('.calendar-day-total')].map(node => node.textContent), blocks: root.querySelectorAll('.calendar-block').length,
      note: root.querySelector('.calendar-entry-note')?.textContent ?? null, error: root.querySelector('.calendar-move-error')?.textContent ?? null,
      status: root.querySelector('.calendar-move-status')?.textContent ?? '', ghosts: [...root.querySelectorAll('.calendar-ghost')].map(node => node.textContent),
      dialog: Boolean(document.querySelector('dialog.calendar-entry-dialog')) }; })()`;
  const blockOf = description => `[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-block')].find(node => node.getAttribute('aria-label').startsWith(${JSON.stringify(description)}))`;
  const labelOf = description => evaluate(`${blockOf(description)}?.getAttribute('aria-label') ?? null`);
  // Scrolls the page and then the day axis so `minute` is 60 px below the sticky day header (run 45577179918: measured
  // from the top of the scroll area, which the 51 px header covers, the press point landed 51 px too low), then returns the
  // block's box, its column, the point to press (the middle, or 3 px inside an edge handle) and the visible axis.
  const grip = (description, part, minute) => evaluate(`(() => {
    const body = document.querySelector('.calendar-body'); const block = ${blockOf(description)};
    const column = block.closest('.calendar-column');
    // The page first: at 125 % a message above the grid pushes it down, so the day header goes to the window top.
    document.querySelector('[aria-label="Kalendarz"] .calendar-head').scrollIntoView({ block: 'start' });
    const head = () => document.querySelector('[aria-label="Kalendarz"] .calendar-head').getBoundingClientRect().bottom;
    const at = () => column.getBoundingClientRect().top + ${minute} * column.getBoundingClientRect().height / 1440;
    body.scrollTop += at() - (head() + 60);
    const box = block.getBoundingClientRect(); const area = column.getBoundingClientRect(); const scroller = body.getBoundingClientRect();
    const x = box.left + box.width / 2, y = ${JSON.stringify(part)} === 'end' ? box.bottom - 3 : ${JSON.stringify(part)} === 'start' ? box.top + 3 : box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, perMinute: area.height / 1440, hit: hit?.closest('.calendar-block') === block ? (hit.closest('[data-edge]')?.dataset.edge ?? 'block') : String(hit?.className),
      movable: block.hasAttribute('data-movable'), top: Math.max(scroller.top, head()), bottom: Math.min(scroller.bottom, innerHeight), minuteAt: Math.round(at() - head()) };
  })()`);
  // A real drag: press, eight moves (past the 6 px threshold), then release (or not, to look at the ghost).
  const drag = async (point, dx, dy, { release = true } = {}) => {
    // Both ends inside the visible axis and more than 32 px from its edges, where the calendar would autoscroll.
    for (const y of [point.y, point.y + dy]) assert.ok(y > point.top + 32 && y < point.bottom - 32, `drag point ${Math.round(y)} not 32 px inside the visible axis ${Math.round(point.top)}–${Math.round(point.bottom)} (target minute ${point.minuteAt} px below the header)`);
    await mouse('mouseMoved', point.x, point.y, { button: 'none' });
    await mouse('mousePressed', point.x, point.y, { buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 8; step++) {
      await mouse('mouseMoved', point.x + dx * step / 8, point.y + dy * step / 8, { buttons: 1 });
      await delay(25);
    }
    if (release) await mouse('mouseReleased', point.x + dx, point.y + dy, { buttons: 0, clickCount: 1 });
  };
  const reportSeconds = async () => {
    const report = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
    const ids = new Set(rows().map(row => row.id));
    return report.entries.filter(entry => ids.has(entry.id)).reduce((sum, entry) => sum + entry.duration_seconds, 0);
  };
  let last = null;
  const settle = async (label, check) => waitFor(label, async () => { last = await evaluate(readWeek); return check(last) ? last : null; })
    .catch(error => { throw new Error(`${error.message}; last calendar state: ${JSON.stringify(last)}`); });

  // The whole phase at 1280×720 (the UI_LAYOUT block below also checks 125 %), so the drag distances fit the visible axis.
  const standard = { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false };
  await cdp.send('Emulation.setDeviceMetricsOverride', standard, sessionId);
  try {
  await waitFor('drag phase at 1280x720', () => evaluate('window.innerWidth === 1280 && window.innerHeight === 720'));
  const clientId = await invoke('create_client', { name: fixture.client });
  const projectId = await invoke('create_project', { clientId, name: fixture.project });
  for (const [startedAt, endedAt, description] of [fixture.moved, fixture.obstacle, fixture.keyboard]) {
    await invoke('create_project_manual_entry', { projectId, taskId: null, startedAt, endedAt, description });
  }
  const [a, b, c] = rows();
  // A running timer the whole time: moving finished entries must never stop or change it.
  await invoke('start_project_timer', { projectId, taskId: null, expectedActiveId: null, description: 'Przeciąganie: pomiar w tle' });
  const running = await waitFor('drag phase timer running', () => invoke('get_snapshot').then(snapshot => snapshot.active && { id: snapshot.active.id, startedAt: snapshot.active.started_at }));
  runningId = Number(running.id);
  assert.deepEqual(all().map(row => row.id), [a.id, b.id, c.id, runningId], 'the running timer is the only other entry of the client');
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('calendar opens for DEV-38', () => evaluate(`document.querySelectorAll('[aria-label="Kalendarz"] .calendar-mode button').length >= 4`));
  // PR #79 review (7.2): with #83 an earlier phase may leave the 1-day or 5-day mode saved; this phase starts in the 7-day week.
  const modeButton = label => `[...document.querySelectorAll('.calendar-mode button')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await waitFor('7-day week for DEV-38', () => evaluate(`document.querySelectorAll('[aria-label="Kalendarz"] .calendar-column').length === 7 && Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-week-total'))`));
  await evaluate(`(() => { const input = document.querySelector('[aria-label="Kalendarz"] input[type="date"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(fixture.date)});
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await settle('fixture week of DEV-38', value => value.heading === fixture.heading && value.blocks === 3);
  const before = await reportSeconds();
  assert.equal(before, 3600 + 3600 + 1827);

  // AC1: the block 09:00–10:00 dragged by two hours lands at 11:00–12:00; the length stays 3600 s.
  let point = await grip(fixture.moved[2], 'move', 9 * 60);
  assert.equal(point.hit, 'block', 'the press must hit the block itself');
  assert.ok(point.movable, 'a finished entry without sleep must be movable');
  await drag(point, 0, 120 * point.perMinute);
  await settle('AC1 move saved', value => value.note === `Przesunięto wpis #${a.id}: 17.02 11:00–12:00 (1:00:00).` && value.ghosts.length === 0);
  assert.equal(last.dialog, false, 'a drag must not open the edit form');
  let now = rows();
  assert.deepEqual(now[0], { ...a, started_at: '2026-02-17T10:00:00.000Z', ended_at: '2026-02-17T11:00:00.000Z', duration_seconds: 3600, timeRevisions: 1, resolutions: 1 });
  assert.deepEqual([now[1], now[2]], [b, c], 'moving one entry changed another');
  assert.ok(!existsSync(draftPath(a.id)), 'the applied move must remove its draft');
  assert.ok((await labelOf(fixture.moved[2])).includes('11:00–12:00'));

  // AC2: the end handle 12:00 → 12:30 gives 5400 s; the report has exactly 1800 s more.
  point = await grip(fixture.moved[2], 'end', 11 * 60);
  assert.equal(point.hit, 'end', 'the press must hit the end handle');
  await drag(point, 0, 30 * point.perMinute);
  await settle('AC2 resize saved', value => value.note === `Przesunięto wpis #${a.id}: 17.02 11:00–12:30 (1:30:00).` && value.ghosts.length === 0);
  now = rows();
  assert.deepEqual(now[0], { ...a, started_at: '2026-02-17T10:00:00.000Z', ended_at: '2026-02-17T11:30:00.000Z', duration_seconds: 5400, timeRevisions: 2, resolutions: 2 });
  assert.equal(await reportSeconds(), before + 1800, 'the report must have exactly 1800 s more after the resize');
  const afterResize = now;

  // AC3a: a drop onto the obstacle (13:30–15:00 over 14:00–15:00) is refused before saving; the block stays.
  point = await grip(fixture.moved[2], 'move', 11 * 60);
  await drag(point, 0, 150 * point.perMinute);
  await settle('AC3 overlap refused', value => (value.error ?? '').includes(`Nie przesunięto wpisu #${a.id}: Ten czas nakłada się na istniejący pomiar (wpis #${b.id}, 17.02 14:00–15:00).`) && value.ghosts.length === 0);
  assert.ok(last.error.includes('Wpis został na swoim miejscu.'));
  assert.equal(last.dialog, false);
  assert.ok((await labelOf(fixture.moved[2])).includes('11:00–12:30'), 'the refused block must be back in its original place');
  assert.deepEqual(rows(), afterResize, 'a refused overlap changed the database');

  // UI_LAYOUT while dragging (ghost and live status) and of the error, at 1280×720 and at 125 % (1024×576 CSS px).
  // The drag is then cancelled with Escape before the release: nothing is saved.
  for (const [label, metrics] of [['1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }], ['1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`calendar drag at ${label}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(300);
      point = await grip(fixture.moved[2], 'move', 11 * 60);
      await drag(point, 0, 60 * point.perMinute, { release: false });
      await settle(`ghost at ${label}`, value => value.ghosts.length === 1 && value.status.includes('Puść, aby zapisać; Esc anuluje.'));
      const layout = await evaluate(`(() => {
        const ghost = document.querySelector('.calendar-ghost'); const box = ghost.getBoundingClientRect(); const area = ghost.closest('.calendar-column').getBoundingClientRect();
        const status = document.querySelector('.calendar-move-status').getBoundingClientRect();
        const handles = [...document.querySelectorAll('.calendar-block[data-movable] > .calendar-handle')].map(handle => {
          const own = handle.getBoundingClientRect(); const block = handle.parentElement.getBoundingClientRect();
          return { height: own.height, inside: own.left >= block.left - 0.5 && own.right <= block.right + 0.5 && own.top >= block.top - 0.5 && own.bottom <= block.bottom + 0.5 };
        });
        const error = document.querySelector('.calendar-move-error'); const errorBox = error?.getBoundingClientRect();
        return { ghostInside: box.left >= area.left - 0.5 && box.right <= area.right + 0.5 && box.top >= area.top - 0.5 && box.bottom <= area.bottom + 0.5,
          ghostText: ghost.textContent, ghostHeight: Math.round(box.height), statusInside: status.left >= 0 && status.right <= innerWidth + 0.5 && status.top >= 0 && status.bottom <= innerHeight + 0.5 && status.height > 0,
          statusCoversGhost: status.left < box.right && box.left < status.right && status.top < box.bottom && box.top < status.bottom,
          handles: handles.length, handleHeights: [...new Set(handles.map(handle => Math.round(handle.height)))], handlesInside: handles.every(handle => handle.inside),
          moving: document.querySelectorAll('.calendar-block[data-moving]').length, cursor: getComputedStyle(document.querySelector('.calendar-block[data-movable]')).cursor,
          errorInside: !errorBox || (errorBox.left >= 0 && errorBox.right <= innerWidth + 0.5),
          errorButtons: error ? Math.min(...[...error.querySelectorAll('button')].map(button => button.getBoundingClientRect().height)) : null,
          scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
      })()`);
      console.log(`UI_LAYOUT calendar-drag ${label} ${JSON.stringify(layout)}`);
      assert.ok(layout.ghostInside, `the ghost leaves its day column at ${label}`);
      assert.equal(layout.ghostText, '12:00–13:30');
      assert.ok(layout.statusInside, `the drag status is not visible at ${label}`);
      assert.equal(layout.statusCoversGhost, false, `the drag status covers the ghost at ${label}`);
      assert.ok(layout.handles >= 2 && layout.handlesInside, `resize handles missing or outside their block at ${label}`);
      assert.deepEqual(layout.handleHeights, [8]);
      assert.equal(layout.moving, 1, 'the dragged block must be marked while dragging');
      assert.equal(layout.cursor, 'grab');
      assert.ok(layout.errorInside && (layout.errorButtons === null || layout.errorButtons >= 40), `the move error leaves the window or has small buttons at ${label}`);
      assert.ok(layout.scrollWidth <= layout.clientWidth, `the page scrolls horizontally at ${label}`);
      await saveScreenshot(cdp, sessionId, `calendar-drag-ghost-${label}`);
      // Escape during the drag: cancelled, the release afterwards does nothing.
      await key('Escape', 'Escape', 27);
      await mouse('mouseReleased', point.x, point.y + 60 * point.perMinute, { buttons: 0, clickCount: 1 });
      await settle(`drag cancelled at ${label}`, value => (value.error ?? '').includes('Przeciąganie anulowane. Wpis został na swoim miejscu.') && value.ghosts.length === 0 && !value.dialog);
      assert.deepEqual(rows(), afterResize, 'a cancelled drag changed the database');
    } finally {
      await cdp.send('Emulation.setDeviceMetricsOverride', standard, sessionId);
    }
  }
  await waitFor('back at 1280x720', () => evaluate('window.innerWidth === 1280 && window.innerHeight === 720'));
  await delay(300);

  // AC3b: a drop while the database cannot be written: the error names it, the block is in its original place,
  // the database is unchanged and the draft is kept; one "Spróbuj ponownie" saves exactly one correction.
  const lock = holdWriteLock();
  try {
    point = await grip(fixture.moved[2], 'move', 8 * 60 + 30);
    await drag(point, 0, -180 * point.perMinute);
    await settle('AC3 write failure shown', value => (value.error ?? '').includes('Nie udało się zapisać lub odczytać danych lokalnych') && value.ghosts.length === 0);
    assert.ok(last.error.includes('Nic nie zostało zmienione; wpis jest na swoim miejscu.') && last.error.includes('Spróbuj ponownie'));
    assert.ok((await labelOf(fixture.moved[2])).includes('11:00–12:30'), 'after a failed save the block must be in its original place');
    assert.deepEqual(rows(), afterResize, 'a failed move changed the database');
    assert.ok(existsSync(draftPath(a.id)), 'the failed move must keep its draft for the retry');
    await saveScreenshot(cdp, sessionId, 'calendar-drag-error-1280x720');
  } finally { lock.release(); }
  await evaluate(`[...document.querySelectorAll('.calendar-move-error button')].find(button => button.textContent === 'Spróbuj ponownie').click()`);
  await settle('AC3 retry saved', value => value.note === `Przesunięto wpis #${a.id}: 17.02 08:00–09:30 (1:30:00).` && value.error === null && value.ghosts.length === 0);
  now = rows();
  assert.equal(now.length, 3, 'the retry added an entry');
  assert.equal(all().length, 4, 'the retry added an entry (three fixture entries and the running timer)');
  assert.deepEqual(now[0], { ...a, started_at: '2026-02-17T07:00:00.000Z', ended_at: '2026-02-17T08:30:00.000Z', duration_seconds: 5400, timeRevisions: 3, resolutions: 3 });
  assert.ok(!existsSync(draftPath(a.id)), 'the retried move must remove its draft');

  // AC4: keyboard. Alt+↓ proposes 15 minutes later, Enter saves; the seconds and the exact length stay (1827 s).
  await evaluate(`${blockOf(fixture.keyboard[2])}.focus()`);
  await key('ArrowDown', 'ArrowDown', 40, 1);
  await settle('AC4 keyboard proposal', value => value.status.includes(`Wpis #${c.id}: 19.02 09:15–09:45 (0:30:27). Enter zapisuje, Esc anuluje.`));
  await key('Enter', 'Enter', 13, 0, '\r');
  await settle('AC4 keyboard move saved', value => value.note === `Przesunięto wpis #${c.id}: 19.02 09:15–09:45 (0:30:27).` && value.ghosts.length === 0);
  assert.equal(last.dialog, false, 'Enter after Alt+arrows saves the move, it does not open the form');
  now = rows();
  assert.deepEqual(now[2], { ...c, started_at: '2026-02-19T08:15:00.000Z', ended_at: '2026-02-19T08:45:27.000Z', duration_seconds: 1827, timeRevisions: 1, resolutions: 1 });
  // Alt+Shift+↓ then Escape: only the end moves by 15 minutes and keeps its seconds (09:45:27 → 10:00:27, 2727 s); cancelled, nothing saved.
  await evaluate(`${blockOf(fixture.keyboard[2])}.focus()`);
  await key('ArrowDown', 'ArrowDown', 40, 1 | 8);
  await settle('keyboard resize proposal', value => value.status.includes(`Wpis #${c.id}: 19.02 09:15–10:00 (0:45:27).`));
  await key('Escape', 'Escape', 27);
  await settle('keyboard move cancelled', value => (value.error ?? '').includes('Przesunięcie anulowane. Wpis został na swoim miejscu.') && value.ghosts.length === 0);
  assert.deepEqual(rows(), now, 'a cancelled keyboard move changed the database');
  // A plain click (no travel) still opens the DEV-26 edit form, the full keyboard alternative; Escape closes it.
  point = await grip(fixture.keyboard[2], 'move', 9 * 60);
  await mouse('mousePressed', point.x, point.y, { buttons: 1, clickCount: 1 });
  await mouse('mouseMoved', point.x + 2, point.y + 2, { buttons: 1 });
  await mouse('mouseReleased', point.x + 2, point.y + 2, { buttons: 0, clickCount: 1 });
  await waitFor('a click opens the edit form', () => evaluate(`document.querySelector('dialog.calendar-entry-dialog h3')?.textContent === 'Edycja wpisu #${c.id}' && Boolean(document.querySelector('dialog.calendar-entry-dialog textarea'))`));
  await evaluate(`document.querySelector('dialog.calendar-entry-dialog textarea').focus()`);
  await key('Escape', 'Escape', 27);
  await waitFor('edit form closed', () => evaluate(`!document.querySelector('dialog.calendar-entry-dialog')`));
  assert.deepEqual(rows(), now, 'opening and closing the form changed the database');

  // Totals: the week, its days, the month and the report agree to the second (A 1:30 + B 1:00 on Tue, C 0:30:27 on Thu).
  const week = await settle('week totals after the moves', value => value.week === '3:00:27');
  assert.deepEqual(week.days, ['0:00:00', '2:30:00', '0:00:00', '0:30:27', '0:00:00', '0:00:00', '0:00:00']);
  assert.equal(await reportSeconds(), 5400 + 3600 + 1827);
  assert.deepEqual(rows().map(row => row.id), [a.id, b.id, c.id], 'moves must not add or remove entries');
  assert.deepEqual(all().map(row => row.id), [a.id, b.id, c.id, runningId], 'moves must not add entries next to the running timer');
  await evaluate(`${modeButton('Miesiąc')}.click()`);
  await evaluate(`(() => { const input = document.querySelector('[aria-label="Kalendarz"] input[type="month"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(fixture.month)});
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await waitFor('February month total', () => evaluate(`document.querySelector('[aria-label="Kalendarz"] .calendar-month-total')?.textContent === '3:00:27'
    && /(^|[^0-9])2:30:00/.test(document.querySelector('.month-cell[data-date="2026-02-17"]')?.getAttribute('aria-label') ?? '')`));
  await evaluate(`${modeButton('Tydzień')}.click()`);

  // PR #79 review (3): the 1-day and 5-day views of #83. The mouse reaches only the shown columns; Alt+←/→ to a day the
  // view does not show is refused like any other invalid step (the form or another view reaches it), so the ghost is
  // always visible. Alt+←/→ must not navigate the WebView back or forward (review N3): the page stays where it is.
  const shownDates = () => evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-column[data-date]')].map(node => node.dataset.date)`);
  const columnX = date => evaluate(`(() => { const box = document.querySelector('[aria-label="Kalendarz"] .calendar-column[data-date="${date}"]').getBoundingClientRect(); return box.left + box.width / 2; })()`);
  const setDate = date => evaluate(`(() => { const input = document.querySelector('[aria-label="Kalendarz"] input[type="date"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(date)});
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const page = () => evaluate(`({ href: location.href, calendar: Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-column')) })`);
  await waitFor('week view after the month', () => evaluate(`document.querySelectorAll('[aria-label="Kalendarz"] .calendar-column').length === 7`));
  const pageBefore = await page();
  const afterAc4 = rows();
  await setDate(fixture.date);
  await evaluate(`${modeButton('5 dni')}.click()`);
  await waitFor('5-day view of the fixture week', async () => JSON.stringify(await shownDates()) === JSON.stringify(['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20']));
  await settle('5-day view shows the three fixture entries', value => value.blocks === 3);
  // Mouse in the 5-day view: A (Tue 17.02 08:00–09:30) dragged sideways to Wednesday keeps its hours.
  point = await grip(fixture.moved[2], 'move', 8 * 60 + 30);
  assert.equal(point.hit, 'block', 'the press must hit the block in the 5-day view');
  assert.ok(point.movable, 'a finished entry without sleep must be movable in the 5-day view');
  await drag(point, (await columnX('2026-02-18')) - point.x, 0);
  await settle('5-day view: drag to Wednesday saved', value => value.note === `Przesunięto wpis #${a.id}: 18.02 08:00–09:30 (1:30:00).` && value.ghosts.length === 0);
  now = rows();
  assert.deepEqual(now[0], { ...a, started_at: '2026-02-18T07:00:00.000Z', ended_at: '2026-02-18T08:30:00.000Z', duration_seconds: 5400, timeRevisions: 4, resolutions: 4 });
  assert.deepEqual([now[1], now[2]], afterAc4.slice(1), 'the 5-day drag changed another entry');
  // Keyboard in the 5-day view: Thu → Fri is proposed (the ghost on Friday), Fri → Sat is refused; Escape saves nothing.
  await evaluate(`${blockOf(fixture.keyboard[2])}.focus()`);
  await key('ArrowRight', 'ArrowRight', 39, 1);
  await settle('5-day view: Alt+→ to Friday proposed', value => value.status.includes(`Wpis #${c.id}: 20.02 09:15–09:45 (0:30:27). Enter zapisuje, Esc anuluje.`) && value.ghosts.length === 1);
  await key('ArrowRight', 'ArrowRight', 39, 1);
  await settle('5-day view: Alt+→ to Saturday refused', value => value.status.includes(`Tu nie można przenieść wpisu #${c.id}: Dzień 21.02 nie jest pokazany w tym widoku.`) && value.ghosts.length === 0);
  assert.deepEqual(await page(), pageBefore, 'Alt+→ navigated the page');
  await key('Escape', 'Escape', 27);
  await settle('5-day keyboard move cancelled', value => (value.error ?? '').includes('Przesunięcie anulowane. Wpis został na swoim miejscu.') && value.ghosts.length === 0);
  assert.deepEqual(rows(), now, 'a refused or cancelled keyboard move in the 5-day view changed the database');

  // The 1-day view (Wednesday 18.02, only A): a drag within the day saves; Alt+← and Alt+→ are refused; Alt+↓ is proposed.
  await setDate('2026-02-18');
  await evaluate(`${modeButton('Dzień')}.click()`);
  await waitFor('1-day view of Wednesday 18.02', async () => JSON.stringify(await shownDates()) === '["2026-02-18"]');
  await settle('1-day view shows entry A only', value => value.blocks === 1);
  point = await grip(fixture.moved[2], 'move', 8 * 60 + 30);
  assert.equal(point.hit, 'block', 'the press must hit the block in the 1-day view');
  assert.ok(point.movable, 'a finished entry without sleep must be movable in the 1-day view');
  await drag(point, 0, 60 * point.perMinute);
  await settle('1-day view: drag saved', value => value.note === `Przesunięto wpis #${a.id}: 18.02 09:00–10:30 (1:30:00).` && value.ghosts.length === 0);
  now = rows();
  assert.deepEqual(now[0], { ...a, started_at: '2026-02-18T08:00:00.000Z', ended_at: '2026-02-18T09:30:00.000Z', duration_seconds: 5400, timeRevisions: 5, resolutions: 5 });
  await evaluate(`${blockOf(fixture.moved[2])}.focus()`);
  for (const [name, keyCode, day] of [['ArrowLeft', 37, '17.02'], ['ArrowRight', 39, '19.02']]) {
    await key(name, name, keyCode, 1);
    await settle(`1-day view: Alt+${name} refused`, value => value.status.includes(`Tu nie można przenieść wpisu #${a.id}: Dzień ${day} nie jest pokazany w tym widoku.`) && value.ghosts.length === 0);
    assert.deepEqual(await page(), pageBefore, `Alt+${name} navigated the page`);
  }
  await key('ArrowDown', 'ArrowDown', 40, 1);
  await settle('1-day view: Alt+↓ proposed', value => value.status.includes(`Wpis #${a.id}: 18.02 09:15–10:45 (1:30:00). Enter zapisuje, Esc anuluje.`) && value.ghosts.length === 1);
  await key('Escape', 'Escape', 27);
  await settle('1-day keyboard move cancelled', value => (value.error ?? '').includes('Przesunięcie anulowane. Wpis został na swoim miejscu.') && value.ghosts.length === 0);
  assert.deepEqual(rows(), now, 'a refused or cancelled keyboard move in the 1-day view changed the database');
  await saveScreenshot(cdp, sessionId, 'calendar-drag-1-day-1280x720');

  // PR #79 review N2: a finished entry with pending sleep and one with an idle period (#81) have no handles, no shortcuts
  // and do not move by keyboard, also after the periods are decided (any period blocks a time change, as in the backend).
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await setDate(fixture.date);
  await settle('fixture week again in 7 days', value => value.heading === fixture.heading && value.days.length === 7);
  const withSleep = ['2026-02-16T08:00:00Z', '2026-02-16T09:00:00Z', 'Przeciąganie: z uśpieniem'];
  const withIdle = ['2026-02-16T10:00:00Z', '2026-02-16T11:00:00Z', 'Przeciąganie: z bezczynnością'];
  for (const [startedAt, endedAt, description] of [withSleep, withIdle]) await invoke('create_project_manual_entry', { projectId, taskId: null, startedAt, endedAt, description });
  const [sleepRow, idleRow] = rows().slice(3);
  assert.deepEqual([sleepRow?.description, idleRow?.description], [withSleep[2], withIdle[2]]);
  const periods = {};
  {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      periods.sleep = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'sleep',?,?)").run(sleepRow.id, Date.parse('2026-02-16T08:20:00Z'), Date.parse('2026-02-16T08:30:00Z')).lastInsertRowid);
      periods.idle = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'idle',?,?)").run(idleRow.id, Date.parse('2026-02-16T10:10:00Z'), Date.parse('2026-02-16T10:25:00Z')).lastInsertRowid);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  const blocksOf = description => evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-block')].filter(node => node.getAttribute('aria-label').startsWith(${JSON.stringify(description)}))
    .map(node => ({ kind: node.dataset.kind, movable: node.hasAttribute('data-movable'), handles: node.querySelectorAll('.calendar-handle').length, shortcuts: node.getAttribute('aria-keyshortcuts') }))`);
  const notMovable = async (label, kinds) => {
    let shown = null;
    const before = rows();
    await waitFor(`${label}: blocks shown`, async () => {
      shown = [await blocksOf(withSleep[2]), await blocksOf(withIdle[2])];
      return shown.every((list, index) => JSON.stringify(list.map(block => block.kind).sort()) === JSON.stringify([...kinds[index]].sort())) ? shown : null;
    }).catch(error => { throw new Error(`${error.message}; blocks ${JSON.stringify(shown)}`); });
    for (const block of shown.flat()) assert.deepEqual({ movable: block.movable, handles: block.handles, shortcuts: block.shortcuts }, { movable: false, handles: 0, shortcuts: null }, `${label}: ${JSON.stringify(block)}`);
    for (const description of [withSleep[2], withIdle[2]]) {
      await evaluate(`${blockOf(description)}.focus()`);
      await key('ArrowDown', 'ArrowDown', 40, 1);
      await delay(500);
      const value = await evaluate(readWeek);
      assert.ok(value.ghosts.length === 0 && !value.status.includes('Wpis #'), `${label}: Alt+↓ proposed a move of "${description}": ${JSON.stringify(value)}`);
    }
    assert.deepEqual(rows(), before, `${label}: a keyboard step changed an entry with a period`);
  };
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await notMovable('pending sleep and pending idle', [['work', 'pending', 'work'], ['work', 'pending', 'work']]);
  // Both periods are rejected through the app's own list (Timer view), as a user does. Run 46500538296: a direct
  // invoke bypassed the app; excluding pending time changes nothing in the snapshot (no new entry, same stored
  // duration), so the calendar read the report again only on its 60 s timer and the 30 s wait below timed out.
  // The list's decision bumps the report revision (SleepPending.decide → onResolved), so the calendar reads again.
  await evaluate(`${viewButton('Timer')}.click()`);
  await waitFor('sleep note for the drag fixture', () => evaluate(`Boolean(document.querySelector('.sleep-note button'))`));
  await evaluate(`document.querySelector('.sleep-note button').click()`);
  // The row of an entry and its "Odrzuć" button. The entry cell ends with "wpis #<id>" (its id, not a longer one);
  // the whole row's textContent runs into the next cell ("#2600:10:00"), so it is not matched as a whole.
  const reject = entryId => `[...([...document.querySelectorAll('#pending-sleep-list tbody tr')].find(row => row.cells[1]?.textContent.trim().endsWith(${JSON.stringify(`wpis #${entryId}`)}))
    ?.querySelectorAll('button') ?? [])].find(item => item.textContent.trim() === 'Odrzuć')`;
  // Diagnostics only (logged before the same failure, like PR #83 B3): what the view and the list showed.
  waitForDiagnostic = async label => console.log(`DEV38_DIAGNOSTIC label=${JSON.stringify(label)} page=${JSON.stringify(await evaluate(`({
    view: [...document.querySelectorAll('.view-switch button')].map(button => button.textContent.trim() + ':' + button.getAttribute('aria-pressed')),
    timerHidden: document.querySelector('.timer-view')?.hidden ?? null,
    notes: [...document.querySelectorAll('.sleep-note')].map(note => note.textContent.trim() + ' expanded=' + note.querySelector('button')?.getAttribute('aria-expanded')),
    list: Boolean(document.querySelector('#pending-sleep-list')),
    rows: [...document.querySelectorAll('#pending-sleep-list tbody tr')].map(row => ({ text: row.textContent.trim(), buttons: [...row.querySelectorAll('button')].map(button => button.textContent.trim() + (button.disabled ? ':disabled' : '')) })),
    dialogs: [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]')].map(node => node.textContent.trim().slice(0, 160)),
    alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent.trim().slice(0, 160)),
  })`).catch(failure => String(failure)))} pending=${JSON.stringify(await invoke('get_pending_sleep').catch(failure => String(failure)))}`);
  for (const entryId of [sleepRow.id, idleRow.id]) {
    await waitFor(`reject button ready for #${entryId}`, () => evaluate(`(() => {
      if (!document.querySelector('#pending-sleep-list')) document.querySelector('.sleep-note button')?.click();
      const button = ${reject(entryId)};
      return Boolean(button && !button.disabled);
    })()`));
    await evaluate(`${reject(entryId)}.click()`);
    await waitFor(`period of #${entryId} rejected`, async () => (await invoke('get_pending_sleep')).every(item => item.entryId !== entryId));
  }
  await waitFor('no pending period left for the drag fixture', async () => (await invoke('get_pending_sleep')).every(item => item.entryId !== sleepRow.id && item.entryId !== idleRow.id));
  waitForDiagnostic = null;
  // Back to the calendar: the same 7-day fixture week (the mode and date are set again, not assumed to be kept).
  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('calendar again after the decisions', () => evaluate(`document.querySelectorAll('[aria-label="Kalendarz"] .calendar-mode button').length >= 4`));
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await waitFor('7-day week after the decisions', () => evaluate(`document.querySelectorAll('[aria-label="Kalendarz"] .calendar-column').length === 7`));
  await setDate(fixture.date);
  await settle('fixture week after the decisions', value => value.heading === fixture.heading && value.days.length === 7);
  await notMovable('excluded sleep and excluded idle', [['work', 'work'], ['work', 'work']]);
  console.log(`PASS: DEV-38 drag in the #83 views: 5-day drag Tue → Wed and Alt+→ Thu → Fri proposed, Fri → Sat refused; 1-day drag 09:00–10:30 saved, Alt+←/→ refused without navigating, Alt+↓ proposed (#${a.id}, #${c.id}); entries with pending or excluded sleep (#${sleepRow.id}) and idle (#${idleRow.id}) have no handles and do not move by keyboard`);

  // Not movable: the running timer (no handles, no grab cursor); it was never stopped or replaced by the moves.
  await waitFor('week view again', () => evaluate(`Boolean(document.querySelector('[aria-label="Kalendarz"] .calendar-week-total'))`));
  await evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-nav button')].find(button => button.textContent.trim() === 'Dziś').click()`);
  await waitFor('running block in this week', () => evaluate(`Boolean(document.querySelector('.calendar-block[data-running="true"]'))`));
  assert.deepEqual(await evaluate(`(() => { const block = document.querySelector('.calendar-block[data-running="true"]');
    return { movable: block.hasAttribute('data-movable'), handles: block.querySelectorAll('.calendar-handle').length, shortcuts: block.getAttribute('aria-keyshortcuts') }; })()`),
    { movable: false, handles: 0, shortcuts: null });
  assert.deepEqual(await invoke('get_snapshot').then(snapshot => snapshot.active && { id: snapshot.active.id, startedAt: snapshot.active.started_at }), running, 'moving entries stopped or replaced the running timer');
  await invoke('stop_timer', { expectedActiveId: running.id });
  await waitFor('drag phase timer stopped', () => invoke('get_snapshot').then(snapshot => snapshot.active === null));
  await evaluate(`${viewButton('Timer')}.click()`);
  console.log(`PASS: DEV-38 drag 09:00–10:00 → 11:00–12:00 (3600 s), end handle → 12:30 (5400 s, report +1800 s), overlap refused and a failed write left the block and the database unchanged with one retry saving one correction (#${a.id}), Alt+arrows kept 1827 s, Esc cancels, click opens the form, totals equal to the second, running timer untouched`);
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  }
}

async function verifyRestoreRetry(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Ustawienia')?.click()`);
  await waitFor('settings view visible for restore retry', () => evaluate(`!document.querySelector('.settings-view')?.hidden`));
  const section = '[aria-label="Bezpieczeństwo danych"]';
  const click = label => evaluate(`[...document.querySelectorAll(${JSON.stringify(section)} + ' button')].find(button => button.textContent.trim() === ${JSON.stringify(label)} && !button.disabled)?.click()`);
  await click('Utwórz kopię');
  const backupPath = await waitFor('verified backup created in the test profile', () =>
    evaluate(`document.querySelector(${JSON.stringify(section)} + ' [role="status"] code')?.textContent || null`));
  const backupDir = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'backups');
  const backupFiles = await readdir(backupDir);
  assert.equal(backupFiles.length, 1);
  assert.equal(backupPath, join(backupDir, backupFiles[0]));
  const savedBackupDir = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'saved-backups-test');
  await rename(backupDir, savedBackupDir);
  const source = join(savedBackupDir, backupFiles[0]);
  await writeFile(backupDir, 'forced backup creation failure', { flag: 'wx' });
  try {
    await evaluate(`(() => {
      const details = document.querySelector(${JSON.stringify(section)} + ' details');
      details.open = true;
      const input = details.querySelector('input[type="text"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(source)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('backup check enabled', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(section)} + ' button')].some(button => button.textContent.trim() === 'Sprawdź kopię' && !button.disabled)`));
    await click('Sprawdź kopię');
    await waitFor('restore preview', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(section)} + ' input[type="checkbox"]'))`));
    await evaluate(`document.querySelector(${JSON.stringify(section)} + ' input[type="checkbox"]').click()`);
    await click('Przywróć kopię');
    await waitFor('restore failure displayed', () => evaluate(`document.body.textContent.includes('Nie udało się przywrócić kopii. Sprawdź dane i kopie bezpieczeństwa przed ponowieniem.')`));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(section)} + ' input[type="checkbox"]')?.checked`), false);
    const db = openTestDb({ readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM time_entries').get().count, 3); }
    finally { db.close(); }
    await unlink(backupDir);
    await evaluate(`document.querySelector(${JSON.stringify(section)} + ' input[type="checkbox"]').click()`);
    await click('Przywróć kopię');
    await waitFor('restore succeeds after retry', () => evaluate(`document.body.textContent.includes('Kopia została przywrócona')`));
    assert.equal((await readdir(backupDir)).filter(name => name.endsWith('.sqlite3')).length, 1);
    console.log('PASS: real restore failure kept the preview and data; retry created a safety backup and succeeded');
  } finally {
    const obstacle = await stat(backupDir).catch(() => null);
    if (obstacle?.isFile()) await unlink(backupDir);
  }
}

// History row actions live in the "⋯" menu (EntryMenu). Open it like a person would (mouse, or
// Enter/Space and the arrow keys), check that the item is visible and enabled, then choose it.
// Returns false when the row or its menu is not ready yet, so callers can retry.
async function chooseFromEntryMenu(cdp, sessionId, evaluate, description, labelPrefix, mode) {
  const row = `[...document.querySelectorAll('section.history tbody tr')].find(row => row.textContent.includes(${JSON.stringify(description)}) && row.querySelector('.entry-menu-trigger'))`;
  const trigger = `${row}?.querySelector('.entry-menu-trigger')`;
  const item = `${row}?.querySelector(${JSON.stringify(`[role="menu"] [role="menuitem"][aria-label^="${labelPrefix}"]`)})`;
  const shown = element => `(el => Boolean(el && !el.disabled && !el.closest('[hidden]') && el.getClientRects().length > 0))(${element})`;
  if (!await evaluate(shown(trigger))) return false;
  if (await evaluate(`${trigger}.getAttribute('aria-expanded') === 'true'`)) {
    await evaluate(`${trigger}.click()`); // close a menu left open by an earlier attempt
  }
  const press = async (key, code, keyCode, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }, sessionId);
  };
  if (mode === 'mouse') await evaluate(`${trigger}.click()`);
  else {
    await evaluate(`${trigger}.focus()`);
    if (mode === 'enter') await press('Enter', 'Enter', 13, '\r');
    else await press(' ', 'Space', 32, ' ');
  }
  await waitFor('entry menu opens with a visible item', () => evaluate(`${trigger}.getAttribute('aria-expanded') === 'true' && ${shown(item)}`));
  if (mode === 'mouse') await evaluate(`${item}.click()`);
  else {
    // Keyboard: focus starts on the first item; walk with the arrows (Space mode wraps upwards from it).
    const [key, keyCode] = mode === 'enter' ? ['ArrowDown', 40] : ['ArrowUp', 38];
    for (let step = 0; step < 6 && !await evaluate(`document.activeElement === ${item}`); step++) await press(key, key, keyCode);
    assert.ok(await evaluate(`document.activeElement === ${item} && ${shown(item)}`), `keyboard focus did not reach ${labelPrefix}`);
    await press('Enter', 'Enter', 13, '\r');
  }
  await waitFor('entry menu closes after the choice', () => evaluate(`${trigger}?.getAttribute('aria-expanded') !== 'true'`));
  return true;
}

// "⋯" menu of a History entry as a person uses it: keyboard opening, arrows, Home/End, Escape returning
// focus to the button, and a mouse click outside. Also captures History with the menu open.
async function verifyEntryMenu(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const press = async (key, keyCode) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: keyCode }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: keyCode }, sessionId);
  };
  const row = `[...document.querySelectorAll('section.history tbody tr')].find(row => row.textContent.includes(${JSON.stringify(primaryDescription)}) && row.querySelector('.entry-menu-trigger'))`;
  const trigger = `${row}?.querySelector('.entry-menu-trigger')`;
  const state = `(() => {
    const trigger = ${trigger};
    const menu = trigger && document.getElementById(trigger.getAttribute('aria-controls'));
    const items = menu ? [...menu.querySelectorAll('[role="menuitem"]')] : [];
    const enabled = items.filter(item => !item.disabled);
    const focused = items.indexOf(document.activeElement);
    return { expanded: trigger?.getAttribute('aria-expanded'), hidden: menu ? menu.hidden : null,
      visible: Boolean(menu && !menu.hidden && menu.getClientRects().length), focused, first: items.indexOf(enabled[0]),
      last: items.indexOf(enabled[enabled.length - 1]), focusedVisible: focused >= 0 && items[focused].getClientRects().length > 0,
      triggerFocused: document.activeElement === trigger, labels: items.map(item => item.getAttribute('aria-label')) };
  })()`;
  await waitFor('History entry menu button', () => evaluate(`Boolean(${trigger} && !${trigger}.disabled)`));
  assert.equal((await evaluate(state)).expanded, 'false');
  // Keyboard: ArrowDown on the button opens the menu with focus on the first enabled item.
  await evaluate(`${trigger}.focus()`);
  await press('ArrowDown', 40);
  let menu = await waitFor('entry menu opened from the keyboard', async () => { const s = await evaluate(state); return s.expanded === 'true' && s.visible && s.focused >= 0 ? s : null; });
  assert.equal(menu.focused, menu.first, 'focus starts on the first enabled item');
  assert.ok(menu.focusedVisible);
  assert.ok(menu.labels.every(label => label && label.includes(':')), 'every item names the entry it acts on');
  await press('ArrowDown', 40);
  menu = await evaluate(state);
  assert.ok(menu.focused > menu.first && menu.focusedVisible, 'ArrowDown moves to the next enabled item');
  await press('End', 35);
  assert.equal((await evaluate(state)).focused, menu.last);
  await press('Home', 36);
  assert.equal((await evaluate(state)).focused, menu.first);
  await captureSection(cdp, sessionId, 'section.history', `(${state}).visible`, 'history-entry-menu');
  // Escape closes the menu and returns focus to its button (the screenshot keeps the menu state).
  await evaluate(`[...${trigger}.closest('.entry-menu').querySelectorAll('[role="menuitem"]')].find(item => !item.disabled).focus()`);
  await press('Escape', 27);
  menu = await waitFor('Escape closes the entry menu', async () => { const s = await evaluate(state); return s.expanded === 'false' ? s : null; });
  assert.equal(menu.hidden, true);
  assert.equal(menu.triggerFocused, true, 'focus returns to the menu button');
  // Mouse: opening by click and closing by a pointer press outside the menu.
  await evaluate(`${trigger}.click()`);
  await waitFor('entry menu opened by click', async () => (await evaluate(state)).visible);
  await evaluate(`document.querySelector('section.history h2').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await waitFor('click outside closes the entry menu', async () => (await evaluate(state)).expanded === 'false');
  console.log('PASS: History entry menu opens from the keyboard and by click, moves with arrows/Home/End, and closes with Escape (focus back) or a click outside');
}

async function verifyDraft(cdp, sessionId, phase, primary) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const text = 'Szkic po przerwaniu aplikacji';
  if (phase === 'verify-recovery') {
    await waitFor('editor action for the first client is ready', () => evaluate(`(() => {
      const row = [...document.querySelectorAll('section.history tbody tr')].find(item => item.textContent.includes(${JSON.stringify(primaryDescription)}) && item.querySelector('.entry-menu-trigger'));
      const trigger = row?.querySelector('.entry-menu-trigger');
      const action = row?.querySelector('[role="menuitem"][aria-label^="Popraw wpis:"]');
      return Boolean(trigger && !trigger.disabled && action && !action.disabled);
    })()`));
    await waitFor('entry editor opens', async () => {
      if (await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`)) return true;
      await chooseFromEntryMenu(cdp, sessionId, evaluate, primaryDescription, 'Popraw wpis:', 'mouse');
      return false;
    }).catch(async error => {
      const alerts = await evaluate(`[...document.querySelectorAll('[role="alert"]')].map(node => node.textContent.trim())`);
      throw new Error(`${error.message}; application alerts: ${JSON.stringify(alerts)}`);
    });
    // The entry card (editor) as opened from the History menu (UIQ evidence).
    await captureSection(cdp, sessionId, '.entry-draft-panel[aria-label="Edycja wpisu"]', `Boolean(document.querySelector('.entry-draft-panel #entry-draft-description'))`, 'entry-editor');
    await evaluate(`(() => {
      const field = document.querySelector('#entry-draft-description');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const path = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'entry-drafts', 'entry-1.json');
    await waitFor('draft snapshot saved to test profile', async () => {
      try { return JSON.parse(await readFile(path, 'utf8')).fields.description === text; }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
    });
    const db = openTestDb({ readOnly: true });
    try { assert.equal(db.prepare('SELECT description FROM entry_descriptions WHERE entry_id=1').get().description, primaryDescription); }
    finally { db.close(); }
    const window = await waitFor('main window while editing', () => inspectWindow('Find', primary.pid) || null);
    assert.equal(inspectWindow('Close', primary.pid, window), 'posted');
    await waitFor('unsaved edit close confirmation', () => evaluate(`Boolean(document.querySelector('dialog.entry-draft-dialog[open]'))`));
    assert.equal(inspectWindow('Visibility', primary.pid, window), 'visible');
    const labels = await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].map(button => button.textContent.trim())`);
    assert.deepEqual(labels, ['Zapisz', 'Odrzuć zmiany', 'Pozostań']);
    await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Pozostań').click()`);
    await waitFor('close confirmation dismissed', () => evaluate(`!document.querySelector('dialog.entry-draft-dialog[open]')`));
    assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), text);
    assert.equal(inspectWindow('Visibility', primary.pid, window), 'visible');
    await writeFile(join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'draft-sort.txt'), 'newest', { flag: 'wx' });
    console.log('draft: uncommitted snapshot saved while original entry remained unchanged');
    console.log('PASS: closing the window asked about the draft and Stay preserved it');
    return;
  }
  const button = `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Przejdź do szkiców')`;
  await waitFor('draft reminder after process restart', () => evaluate(`Boolean(${button})`));
  await evaluate(`${button}.click()`);
  await waitFor('restore draft button', () => evaluate(`Boolean([...document.querySelectorAll('[aria-label="Szkice wpisów"] button')].find(button => button.textContent.trim() === 'Przywróć szkic' && !button.disabled))`));
  const profileDir = join(process.env.APPDATA, 'pl.tracker.personal.testonly');
  const preference = join(profileDir, 'draft-sort.txt');
  const preservedPreference = join(profileDir, 'draft-sort-before-fault-test.txt');
  const draftPath = join(profileDir, 'entry-drafts', 'entry-1.json');
  const draftBefore = await readFile(draftPath);
  assert.equal(await readFile(preference, 'utf8'), 'newest');
  await rename(preference, preservedPreference);
  let restoredPreference = false;
  const sortWrites = new Set();
  const sortWatcher = watch(profileDir, (_event, filename) => {
    const name = filename?.toString();
    if (name?.startsWith('.draft-sort.txt-') && name.endsWith('.tmp')) sortWrites.add(name);
  });
  try {
    await mkdir(preference);
    await evaluate(`(() => {
      const select = document.querySelector('[aria-label="Szkice wpisów"] select');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'oldest');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const sortAlert = `[aria-label="Szkice wpisów"] [role="alert"]`;
    await waitFor('sort preference failure is visible', () => evaluate(`document.querySelector(${JSON.stringify(sortAlert)})?.textContent.includes('Nie udało się zapamiętać sortowania')`));
    await waitFor('initial sort write observed', () => sortWrites.size === 1);
    assert.equal(await evaluate(`document.querySelector('[aria-label="Szkice wpisów"] select').value`), 'oldest');
    for (let attempt = 0; attempt < 2; attempt++) {
      await waitFor('manual sort retry enabled', () => evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(sortAlert)} + ' button')].find(item => item.textContent.trim() === 'Spróbuj ponownie' && !item.disabled))`));
      await evaluate(`[...document.querySelectorAll(${JSON.stringify(sortAlert)} + ' button')].find(item => item.textContent.trim() === 'Spróbuj ponownie').click()`);
      await waitFor('failed manual sort retry completes', async () => sortWrites.size === attempt + 2 && await evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(sortAlert)} + ' button')].find(item => item.textContent.trim() === 'Spróbuj ponownie' && !item.disabled))`));
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(sortAlert)}).length`), 1);
      assert.equal(await readFile(preservedPreference, 'utf8'), 'newest');
      assert.deepEqual(await readFile(draftPath), draftBefore);
    }
    const closeDrafts = `[...document.querySelectorAll('[aria-label="Szkice wpisów"] button')].find(item => item.textContent.trim() === 'Zamknij listę')`;
    const openDrafts = `[...document.querySelectorAll('button')].find(item => item.textContent.trim() === 'Szkice (1)')`;
    await evaluate(`${closeDrafts}.click()`);
    await waitFor('draft list closed', () => evaluate(`!document.querySelector('[aria-label="Szkice wpisów"]')`));
    await evaluate(`${openDrafts}.click()`);
    await waitFor('one automatic retry after entering list', async () => sortWrites.size === 4 && await evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(sortAlert)} + ' button')].find(item => item.textContent.trim() === 'Spróbuj ponownie' && !item.disabled))`));
    await evaluate(`${closeDrafts}.click()`);
    await waitFor('draft list closed again', () => evaluate(`!document.querySelector('[aria-label="Szkice wpisów"]')`));
    await evaluate(`${openDrafts}.click()`);
    await waitFor('draft list reopened within retry interval', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(sortAlert)}))`));
    await delay(750);
    assert.equal(sortWrites.size, 4, 'Reopening before the retry interval must not write again');
    await rmdir(preference);
    await rename(preservedPreference, preference);
    restoredPreference = true;
    await evaluate(`[...document.querySelectorAll(${JSON.stringify(sortAlert)} + ' button')].find(item => item.textContent.trim() === 'Spróbuj ponownie').click()`);
    await waitFor('successful retry clears sort warning', () => evaluate(`!document.querySelector(${JSON.stringify(sortAlert)})`));
    await waitFor('successful sort retry observed', () => sortWrites.size === 5);
    assert.equal(await readFile(preference, 'utf8'), 'oldest');
    assert.deepEqual(await readFile(draftPath), draftBefore);
    assert.equal((await readdir(profileDir)).some(name => name.startsWith('.draft-sort.txt-') && name.endsWith('.tmp')), false);
    console.log('PASS: manual and automatic sort retries were counted, rate-limited, and preserved the draft until successful save');
  } finally {
    sortWatcher.close();
    if (!restoredPreference) {
      const obstacle = await stat(preference).catch(() => null);
      if (obstacle?.isDirectory()) await rmdir(preference);
      await rename(preservedPreference, preference);
    }
  }
  await evaluate(`[...document.querySelectorAll('[aria-label="Szkice wpisów"] button')].find(button => button.textContent.trim() === 'Przywróć szkic').click()`);
  await waitFor('draft content restored', () => evaluate(`document.querySelector('#entry-draft-description')?.value === ${JSON.stringify(text)}`));
  await evaluate(`[...document.querySelectorAll('[aria-label="Edycja wpisu"] button')].find(button => button.textContent.trim() === 'Zachowaj szkic').click()`);
  await waitFor('restored draft put aside', () => evaluate(`!document.querySelector('[aria-label="Edycja wpisu"]')`));
  const beforeConflict = openTestDb({ readOnly: true });
  let originalTimes;
  try {
    originalTimes = beforeConflict.prepare('SELECT started_at,ended_at,duration_seconds FROM time_entries WHERE id=1').get();
    assert.equal(beforeConflict.prepare('SELECT COUNT(*) AS count FROM billable_entries WHERE entry_id=1').get().count, 0);
  } finally { beforeConflict.close(); }
  const concurrentChange = await cdp.send('Runtime.evaluate', {
    expression: `window.__TAURI_INTERNALS__.invoke('set_entry_billable', { entryId: 1, expected: false, billable: true })`,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  if (concurrentChange.exceptionDetails) throw new Error(concurrentChange.exceptionDetails.exception?.description ?? concurrentChange.exceptionDetails.text);
  await waitFor('draft can be reviewed after concurrent change', () => evaluate(`Boolean([...document.querySelectorAll('[aria-label="Szkice wpisów"] button')].find(button => button.textContent.trim() === 'Przywróć szkic' && !button.disabled))`));
  await evaluate(`[...document.querySelectorAll('[aria-label="Szkice wpisów"] button')].find(button => button.textContent.trim() === 'Przywróć szkic').click()`);
  await waitFor('conflicting draft comparison', () => evaluate(`document.querySelector('.entry-draft-review')?.textContent.includes('Wpis zmienił się od utworzenia szkicu')`));
  const review = await evaluate(`(() => {
    const panel = document.querySelector('.entry-draft-review');
    return { text: panel.textContent, checked: [...panel.querySelectorAll('input[type="checkbox"]')].filter(item => item.checked).length,
      transferDisabled: [...panel.querySelectorAll('button')].find(item => item.textContent.trim() === 'Przenieś wybrane pola').disabled };
  })()`);
  assert.ok(review.text.includes(primaryDescription) && review.text.includes(text));
  assert.equal(review.checked, 0);
  assert.equal(review.transferDisabled, true);
  // UIQ-05 / WCAG 2.5.8: the field checkboxes have no visible text; the label around each one is a 32×32 target.
  const reviewTargets = await evaluate(`[...document.querySelectorAll('.entry-draft-review input[type="checkbox"]')].map(item => { const rect = (item.closest('label') ?? item).getBoundingClientRect(); return [Math.round(rect.width), Math.round(rect.height)]; })`);
  console.log(`UI_LAYOUT draft-review-checkboxes ${JSON.stringify(reviewTargets)}`);
  assert.ok(reviewTargets.length > 0 && reviewTargets.every(([width, height]) => width >= 24 && height >= 24), `draft review checkbox targets below 24×24: ${JSON.stringify(reviewTargets)}`);
  await evaluate(`document.querySelector('.entry-draft-review input[aria-label="Przenieś pole Opis"]').click()`);
  await evaluate(`[...document.querySelectorAll('.entry-draft-review button')].find(item => item.textContent.trim() === 'Przenieś wybrane pola').click()`);
  await waitFor('selected draft field restored', () => evaluate(`document.querySelector('#entry-draft-description')?.value === ${JSON.stringify(text)}`));
  await evaluate(`document.querySelector('[aria-label="Edycja wpisu"] button[type="submit"]').click()`);
  await waitFor('draft applied once to history', () => evaluate(`[...document.querySelectorAll('section.history tbody tr')].some(row => row.textContent.includes(${JSON.stringify(text)}))`));
  const db = openTestDb({ readOnly: true });
  try {
    assert.equal(db.prepare('SELECT description FROM entry_descriptions WHERE entry_id=1').get().description, text);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM description_revisions WHERE entry_id=1').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM billable_entries WHERE entry_id=1').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM billing_revisions WHERE entry_id=1').get().count, 1);
    assert.deepEqual(db.prepare('SELECT started_at,ended_at,duration_seconds FROM time_entries WHERE id=1').get(), originalTimes);
  } finally { db.close(); }
  console.log('PASS: draft survived interruption, identified a concurrent change, and applied only the selected field');

  await waitFor('second entry editor opens', async () => {
    if (await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`)) return true;
    await chooseFromEntryMenu(cdp, sessionId, evaluate, secondDescription, 'Popraw wpis:', 'enter');
    return false;
  });
  const discardedText = 'Niezapisana edycja do odrzucenia';
  await evaluate(`(() => {
    const field = document.querySelector('#entry-draft-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(discardedText)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const window = await waitFor('main window before discarding draft', () => inspectWindow('Find', primary.pid) || null);
  assert.equal(inspectWindow('Close', primary.pid, window), 'posted');
  await waitFor('draft discard confirmation', () => evaluate(`Boolean(document.querySelector('dialog.entry-draft-dialog[open]'))`));
  await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Odrzuć zmiany').click()`);
  await waitFor('discard hides the main window', () => inspectWindow('Visibility', primary.pid, window) === 'hidden');
  const unchanged = openTestDb({ readOnly: true });
  try {
    assert.equal(unchanged.prepare('SELECT description FROM entry_descriptions WHERE entry_id=2').get().description, secondDescription);
    assert.equal(unchanged.prepare('SELECT COUNT(*) AS count FROM description_revisions WHERE entry_id=2').get().count, 0);
  } finally { unchanged.close(); }
  const relaunch = spawn(exe, [], { env: process.env, stdio: 'ignore', windowsHide: true });
  try {
    assert.deepEqual(await once(relaunch, 'exit', { signal: AbortSignal.timeout(12_000) }), [0, null]);
  } finally {
    if (relaunch.pid && relaunch.exitCode === null && relaunch.signalCode === null) {
      const exited = once(relaunch, 'exit');
      relaunch.kill();
      await exited;
    }
  }
  await waitFor('second launch restores the window after discard', () => inspectWindow('Visibility', primary.pid, window) === 'visible');
  assert.equal(await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`), false);
  console.log('PASS: discard left the original entry unchanged and reopened the same window');

  await waitFor('second entry reopens after discard', async () => {
    if (await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`)) return true;
    await chooseFromEntryMenu(cdp, sessionId, evaluate, secondDescription, 'Popraw wpis:', 'space');
    return false;
  });
  const savedText = 'Korekta zapisana przy zamknięciu';
  await evaluate(`(() => {
    const field = document.querySelector('#entry-draft-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(savedText)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const originalEnd = await evaluate(`document.querySelectorAll('[aria-label="Edycja wpisu"] input[type="datetime-local"]')[1].value`);
  await evaluate(`(() => {
    const field = document.querySelectorAll('[aria-label="Edycja wpisu"] input[type="datetime-local"]')[1];
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(inspectWindow('Close', primary.pid, window), 'posted');
  await waitFor('draft save confirmation', () => evaluate(`Boolean(document.querySelector('dialog.entry-draft-dialog[open]'))`));
  await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Zapisz').click()`);
  await waitFor('invalid edit stays open', () => evaluate(`document.querySelector('dialog.entry-draft-dialog[open] [role="alert"]')?.textContent.includes('Sprawdź daty i godziny')`));
  assert.equal(inspectWindow('Visibility', primary.pid, window), 'visible');
  assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), savedText);
  const rejected = openTestDb({ readOnly: true });
  try {
    assert.equal(rejected.prepare('SELECT description FROM entry_descriptions WHERE entry_id=2').get().description, secondDescription);
    assert.equal(rejected.prepare('SELECT COUNT(*) AS count FROM description_revisions WHERE entry_id=2').get().count, 0);
  } finally { rejected.close(); }
  await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Pozostań').click()`);
  await waitFor('invalid edit dialog dismissed', () => evaluate(`!document.querySelector('dialog.entry-draft-dialog[open]')`));
  await evaluate(`(() => {
    const field = document.querySelectorAll('[aria-label="Edycja wpisu"] input[type="datetime-local"]')[1];
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(originalEnd)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const injectedFailure = openTestDb();
  try {
    injectedFailure.exec("CREATE TRIGGER test_reject_revision BEFORE INSERT ON description_revisions BEGIN SELECT RAISE(FAIL, 'test write failure'); END");
  } finally { injectedFailure.close(); }
  assert.equal(inspectWindow('Close', primary.pid, window), 'posted');
  await waitFor('corrected draft save confirmation', () => evaluate(`Boolean(document.querySelector('dialog.entry-draft-dialog[open]'))`));
  await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Zapisz').click()`);
  await waitFor('SQLite error keeps the editor open', () => evaluate(`document.querySelector('dialog.entry-draft-dialog[open] [role="alert"]')?.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych')`));
  assert.equal(inspectWindow('Visibility', primary.pid, window), 'visible');
  assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), savedText);
  const blocked = openTestDb();
  try {
    assert.equal(blocked.prepare('SELECT description FROM entry_descriptions WHERE entry_id=2').get().description, secondDescription);
    assert.equal(blocked.prepare('SELECT COUNT(*) AS count FROM description_revisions WHERE entry_id=2').get().count, 0);
    blocked.exec('DROP TRIGGER test_reject_revision');
  } finally { blocked.close(); }
  await evaluate(`[...document.querySelectorAll('dialog.entry-draft-dialog[open] button')].find(button => button.textContent.trim() === 'Zapisz').click()`);
  await waitFor('save hides the main window', () => inspectWindow('Visibility', primary.pid, window) === 'hidden');
  const saved = openTestDb({ readOnly: true });
  try {
    assert.equal(saved.prepare('SELECT description FROM entry_descriptions WHERE entry_id=2').get().description, savedText);
    assert.equal(saved.prepare('SELECT COUNT(*) AS count FROM description_revisions WHERE entry_id=2').get().count, 1);
  } finally { saved.close(); }
  const reopen = spawn(exe, [], { env: process.env, stdio: 'ignore', windowsHide: true });
  try {
    assert.deepEqual(await once(reopen, 'exit', { signal: AbortSignal.timeout(12_000) }), [0, null]);
  } finally {
    if (reopen.pid && reopen.exitCode === null && reopen.signalCode === null) {
      const exited = once(reopen, 'exit');
      reopen.kill();
      await exited;
    }
  }
  await waitFor('second launch restores the window after save', () => inspectWindow('Visibility', primary.pid, window) === 'visible');
  await waitFor('saved correction appears in history', () => evaluate(`[...document.querySelectorAll('section.history tbody tr')].some(row => row.textContent.includes(${JSON.stringify(savedText)}))`));
  console.log('PASS: validation and SQLite failures preserved the edit; retry saved exactly one revision');
}

// PTT-36 (T20/T26): write failures in the running app, on the synthetic CI test profile only.
// A second SQLite connection holds a RESERVED lock (BEGIN IMMEDIATE), so every write of the
// app fails with SQLITE_BUSY after its busy timeout while reads still work, which is the
// application-level form of a database that cannot be written. A trigger variant fails the
// switch inside its transaction, after the previous entry was already updated.
const writeFailure = {
  firstDescription: 'PTT-36 pomiar przy awarii zapisu',
  secondDescription: 'PTT-36 przełączenie po awarii',
  editDescription: 'PTT-36 korekta przy awarii zapisu',
  // The corrected entry is the one started by the switch: its start is the exact
  // millisecond end of the previous entry, so a correction of only its end must not
  // move that shared boundary (CI run 45062958698 hit this by chance on an older entry).
  editEntryDescription: 'PTT-36 przełączenie po awarii',
};

function writeFailureState() {
  const db = openTestDb({ readOnly: true });
  try {
    return {
      entries: db.prepare(`SELECT e.id, e.project_id, e.task_id, e.started_at, e.ended_at, e.duration_seconds, e.manually_resolved,
        COALESCE(d.description, '') AS description FROM time_entries e LEFT JOIN entry_descriptions d ON d.entry_id=e.id ORDER BY e.id`).all().map(row => ({ ...row })),
      revisions: db.prepare('SELECT COUNT(*) AS count FROM entry_revisions').get().count,
      descriptionRevisions: db.prepare('SELECT COUNT(*) AS count FROM description_revisions').get().count,
      billable: db.prepare('SELECT COUNT(*) AS count FROM billable_entries').get().count,
    };
  } finally { db.close(); }
}

function holdWriteLock() {
  const lock = openTestDb();
  lock.exec('BEGIN IMMEDIATE');
  return { release() { try { lock.exec('ROLLBACK'); } finally { lock.close(); } } };
}

async function verifyWriteFailure(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const timer = '[aria-label="Pomiar czasu"]';
  // Only alerts rendered after a click count: alerts already on screen are marked first.
  const markStale = `document.querySelectorAll('[role="alert"]').forEach(node => { node.dataset.ptt36Stale = '1'; })`;
  const failureShown = `[...document.querySelectorAll('[role="alert"]')].some(node => !node.dataset.ptt36Stale && node.textContent.includes('Nie udało się potwierdzić operacji') && node.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`;
  const successShown = message => `[...document.querySelectorAll('[role="status"]')].some(node => node.textContent.includes(${JSON.stringify(message)}))`;
  const activeId = () => evaluate(`window.__TAURI_INTERNALS__.invoke('get_snapshot').then(s => s.active ? { id: s.active.id, recovered: s.active.recovered, uncertain: s.active.uncertain, description: s.active.description } : null)`);
  const running = `Boolean(document.querySelector(${JSON.stringify(`${timer} .status.running`)}))`;
  const idle = `!document.querySelector(${JSON.stringify(`${timer} .timer-stop button`)}) && !document.querySelector(${JSON.stringify(`${timer} .status.running`)})`;
  const enabledButton = selector => `(el => Boolean(el && !el.disabled))(document.querySelector(${JSON.stringify(selector)}))`;
  const projects = (() => {
    const db = openTestDb({ readOnly: true });
    try {
      return db.prepare(`SELECT p.id, p.client_id AS clientId, c.name AS client FROM projects p JOIN clients c ON c.id=p.client_id ORDER BY p.id`).all().map(row => ({ ...row }));
    } finally { db.close(); }
  })();
  const first = projects.find(item => item.client === primaryClient);
  const second = projects.find(item => item.client === secondClient);
  assert.ok(first && second && first.id !== second.id);

  // A synthetic running entry for this scenario; the operations under test go through the UI.
  const before = writeFailureState();
  assert.ok(before.entries.every(entry => entry.ended_at), 'no timer may run before the write-failure scenario');
  await evaluate(`window.__TAURI_INTERNALS__.invoke('start_project_timer', { projectId: ${first.id}, taskId: null, expectedActiveId: null, description: ${JSON.stringify(writeFailure.firstDescription)} })`);
  await waitFor('write-failure timer is running', () => evaluate(running));
  const started = await activeId();
  assert.ok(started && !started.recovered && !started.uncertain && started.description === writeFailure.firstDescription);
  await delay(3_000);
  const runningState = writeFailureState();

  // Stop while the database cannot be written.
  let lock = holdWriteLock();
  try {
    await waitFor('Stop is enabled', () => evaluate(enabledButton(`${timer} .timer-stop button`)));
    await evaluate(markStale);
    await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-stop button`)}).click()`);
    await waitFor('Stop failure is reported', () => evaluate(failureShown));
    assert.equal(await evaluate(successShown('Pomiar zatrzymany.')), false, 'Stop reported success although nothing was saved');
    await waitFor('timer still running after failed Stop', () => evaluate(running));
    assert.deepEqual(await activeId(), started);
    assert.deepEqual(writeFailureState(), runningState, 'failed Stop changed the database');
    console.log('PASS: T20 Stop with an unwritable database reported the error, kept the same timer and changed nothing');

    // Switch to another client's project while the database cannot be written.
    await evaluate(`(() => {
      document.querySelector(${JSON.stringify(`${timer} details.timer-lists`)}).open = true;
      const [client, project] = document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)});
      const set = (select, value) => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value); select.dispatchEvent(new Event('change', { bubbles: true })); };
      set(client, ${JSON.stringify(String(second.clientId))});
    })()`);
    await waitFor('second client projects listed', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)})[1].options].some(option => option.value === ${JSON.stringify(String(second.id))})`));
    await evaluate(`(() => {
      const project = document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)})[1];
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(project, ${JSON.stringify(String(second.id))});
      project.dispatchEvent(new Event('change', { bubbles: true }));
      const description = document.querySelector(${JSON.stringify(`${timer} .timer-description input`)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(description, ${JSON.stringify(writeFailure.secondDescription)});
      description.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('Switch is enabled', () => evaluate(enabledButton(`${timer} .timer-start button`)));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-start button`)}).textContent.includes('Przełącz zadanie')`), true);
    await evaluate(markStale);
    await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-start button`)}).click()`);
    await waitFor('Switch failure is reported', () => evaluate(failureShown));
    assert.equal(await evaluate(successShown('Przełączono zadanie.')), false, 'Switch reported success although nothing was saved');
    await waitFor('timer still running after failed Switch', () => evaluate(running));
    assert.deepEqual(await activeId(), started);
    assert.deepEqual(writeFailureState(), runningState, 'failed Switch changed the database');
    console.log('PASS: T20 Switch with an unwritable database reported the error, kept the same timer and changed nothing');
  } finally { lock.release(); }

  // Switch failing inside its transaction: the previous entry is updated first, then the
  // insert of the new entry fails. The update must be rolled back with it.
  const trigger = openTestDb();
  try { trigger.exec("CREATE TRIGGER test_reject_switch BEFORE INSERT ON time_entries BEGIN SELECT RAISE(FAIL, 'test write failure'); END"); }
  finally { trigger.close(); }
  try {
    await waitFor('Switch is enabled for the in-transaction failure', () => evaluate(enabledButton(`${timer} .timer-start button`)));
    await evaluate(markStale);
    await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-start button`)}).click()`);
    await waitFor('in-transaction Switch failure is reported', () => evaluate(failureShown));
    assert.equal(await evaluate(successShown('Przełączono zadanie.')), false);
    await waitFor('timer still running after in-transaction failure', () => evaluate(running));
    assert.deepEqual(await activeId(), started);
    assert.deepEqual(writeFailureState(), runningState, 'a failed insert left the previous entry closed (partial switch)');
    console.log('PASS: T20 Switch failing after the previous entry was closed rolled back completely');
  } finally {
    const cleanup = openTestDb();
    try { cleanup.exec('DROP TRIGGER test_reject_switch'); } finally { cleanup.close(); }
  }

  // Retry once with writes possible again: one switch, then one stop.
  await waitFor('Switch enabled for retry', () => evaluate(enabledButton(`${timer} .timer-start button`)));
  const retryAt = Date.now();
  await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-start button`)}).click()`);
  await waitFor('Switch retry succeeded', () => evaluate(successShown('Przełączono zadanie.')));
  const switched = await activeId();
  assert.ok(switched && switched.id !== started.id && switched.description === writeFailure.secondDescription);
  // Long enough that the later correction (end minus one second) stays after its start.
  await delay(3_000);
  await waitFor('Stop enabled for retry', () => evaluate(enabledButton(`${timer} .timer-stop button`)));
  await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-stop button`)}).click()`);
  await waitFor('Stop retry succeeded', () => evaluate(successShown('Pomiar zatrzymany.')));
  await waitFor('timer stopped after retry', () => evaluate(idle));
  assert.equal(await activeId(), null);
  const after = writeFailureState();
  assert.equal(after.entries.length, before.entries.length + 2, 'retry created a duplicate or lost an entry');
  assert.deepEqual(after.entries.slice(0, before.entries.length), before.entries, 'retry changed earlier entries');
  const [firstEntry, secondEntry] = after.entries.slice(before.entries.length);
  assert.equal(firstEntry.id, started.id);
  assert.equal(secondEntry.id, switched.id);
  assert.equal(after.entries.filter(entry => entry.description === writeFailure.firstDescription).length, 1);
  assert.equal(after.entries.filter(entry => entry.description === writeFailure.secondDescription).length, 1);
  assert.equal(firstEntry.started_at, runningState.entries.at(-1).started_at);
  assert.equal(firstEntry.project_id, first.id);
  assert.equal(secondEntry.project_id, second.id);
  // The switch boundary is shared, so time is neither lost nor counted twice.
  assert.equal(secondEntry.started_at, firstEntry.ended_at);
  for (const entry of [firstEntry, secondEntry]) {
    const wall = Math.floor((Date.parse(entry.ended_at) - Date.parse(entry.started_at)) / 1000);
    assert.ok(entry.ended_at && entry.manually_resolved === 0 && Math.abs(wall - entry.duration_seconds) <= 2, `entry #${entry.id} duration matches its interval`);
  }
  // The time spent on the failed attempts stays working time of the first entry (none is lost).
  const untilRetry = Math.floor((retryAt - Date.parse(firstEntry.started_at)) / 1000);
  assert.ok(untilRetry >= 10 && firstEntry.duration_seconds >= untilRetry - 2, `first entry kept the time of the failed attempts (${firstEntry.duration_seconds} s, ${untilRetry} s until retry)`);
  assert.equal(after.revisions, before.revisions);
  console.log(`PASS: T20 retry after restoring writes saved one switch and one stop (#${firstEntry.id} ${firstEntry.duration_seconds} s, #${secondEntry.id} ${secondEntry.duration_seconds} s) without duplicates`);

  // Entry correction while the database cannot be written; the app is then closed with the
  // edit unsaved, and the next phase restarts it (T26).
  await waitFor('entry editor opens for the write-failure correction', async () => {
    if (await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`)) return true;
    await chooseFromEntryMenu(cdp, sessionId, evaluate, writeFailure.editEntryDescription, 'Popraw wpis:', 'mouse');
    return false;
  });
  const editId = after.entries.find(entry => entry.description === writeFailure.editEntryDescription)?.id;
  assert.ok(editId);
  const original = after.entries.find(entry => entry.id === editId);
  const targetEnd = await evaluate(`(() => {
    const field = document.querySelectorAll('[aria-label="Edycja wpisu"] input[type="datetime-local"]')[1];
    const date = new Date(field.value);
    date.setSeconds(date.getSeconds() - 1);
    const pad = value => String(value).padStart(2, '0');
    const value = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') + 'T' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const description = document.querySelector('#entry-draft-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(description, ${JSON.stringify(writeFailure.editDescription)});
    description.dispatchEvent(new Event('input', { bubbles: true }));
    return date.toISOString();
  })()`);
  const draftPath = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'entry-drafts', `entry-${editId}.json`);
  await waitFor('correction draft saved locally', async () => {
    try { return JSON.parse(await readFile(draftPath, 'utf8')).fields.description === writeFailure.editDescription; }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
  });
  lock = holdWriteLock();
  try {
    await evaluate(markStale);
    await evaluate(`document.querySelector('[aria-label="Edycja wpisu"] button[type="submit"]').click()`);
    await waitFor('correction failure is reported in the editor', () => evaluate(`[...document.querySelectorAll('[role="alert"]')].some(node => !node.dataset.ptt36Stale && node.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`));
    assert.equal(await evaluate(successShown('Zmiany wpisu zostały zapisane.')), false, 'correction reported success although nothing was saved');
    assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), writeFailure.editDescription);
    assert.deepEqual(writeFailureState(), after, 'failed correction changed the database');
    assert.equal(JSON.parse(await readFile(draftPath, 'utf8')).fields.description, writeFailure.editDescription);
    console.log('PASS: T20 correction with an unwritable database reported the error, kept the editor and the local draft, and changed nothing');
  } finally { lock.release(); }
  return { editId, original, targetEnd, after };
}

async function verifyDraftAfterWriteFailure(cdp, sessionId, pending) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const profileDir = join(process.env.APPDATA, 'pl.tracker.personal.testonly');
  const draftPath = join(profileDir, 'entry-drafts', `entry-${pending.editId}.json`);
  // The original entry is unchanged after the failed write and the restart.
  assert.deepEqual(writeFailureState(), pending.after, 'restart after the failed correction changed the database');
  const button = `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Przejdź do szkiców')`;
  await waitFor('draft reminder after restart following a failed write', () => evaluate(`Boolean(${button})`));
  await evaluate(`${button}.click()`);
  const drafts = '[aria-label="Szkice wpisów"]';
  await waitFor('draft list after restart', () => evaluate(`Boolean([...document.querySelectorAll(${JSON.stringify(`${drafts} button`)})].find(item => item.textContent.trim() === 'Przywróć szkic' && !item.disabled))`));
  // The sort preference saved earlier survived both the failure and the restart.
  assert.equal(await readFile(join(profileDir, 'draft-sort.txt'), 'utf8'), 'oldest');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${drafts} select`)}).value`), 'oldest');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${drafts} h3`)})?.textContent.trim()`), 'Szkice (1)');
  await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${drafts} button`)})].find(item => item.textContent.trim() === 'Przywróć szkic').click()`);
  await waitFor('draft restored after restart', () => evaluate(`document.querySelector('#entry-draft-description')?.value === ${JSON.stringify(writeFailure.editDescription)}`));
  assert.equal(writeFailureState().entries.find(entry => entry.id === pending.editId).description, writeFailure.editEntryDescription, 'the draft silently overwrote the original');
  console.log('PASS: T26 the local draft survived the failed write and the restart, the original stayed unchanged, and the draft sort preference persisted');

  // Retry once with writes possible: exactly one correction is saved. The restored editor
  // renders before the restore operation finishes; Save is disabled until then, and a click
  // on a disabled button is ignored, so wait until Save can actually be pressed.
  const submit = `document.querySelector('[aria-label="Edycja wpisu"] button[type="submit"]')`;
  const editorState = `(() => ({
    editor: Boolean(document.querySelector('[aria-label="Edycja wpisu"]')),
    submitDisabled: ${submit}?.disabled ?? null,
    description: document.querySelector('#entry-draft-description')?.value ?? null,
    alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent.trim()),
    status: [...document.querySelectorAll('[role="status"]')].map(node => node.textContent.trim()),
    historyHasCorrection: [...document.querySelectorAll('section.history tbody tr')].some(row => row.textContent.includes(${JSON.stringify(writeFailure.editDescription)})),
  }))()`;
  const diagnose = async error => {
    const draft = await readFile(draftPath, 'utf8').then(() => 'present', problem => problem.code ?? problem.message);
    const state = writeFailureState();
    const edited = state.entries.find(item => item.id === pending.editId);
    throw new Error(`${error.message}; editor: ${JSON.stringify(await evaluate(editorState))}; draft file: ${draft}; entry: ${JSON.stringify(edited)}; revisions: ${state.revisions}/${state.descriptionRevisions}`);
  };
  await waitFor('restored correction can be saved', () => evaluate(`(el => Boolean(el && !el.disabled))(${submit})`)).catch(diagnose);
  await evaluate(`${submit}.click()`);
  await waitFor('correction retry saved', () => evaluate(`!document.querySelector('[aria-label="Edycja wpisu"]') && [...document.querySelectorAll('section.history tbody tr')].some(row => row.textContent.includes(${JSON.stringify(writeFailure.editDescription)}))`)).catch(diagnose);
  const saved = writeFailureState();
  const entry = saved.entries.find(item => item.id === pending.editId);
  assert.equal(saved.entries.length, pending.after.entries.length);
  assert.equal(entry.description, writeFailure.editDescription);
  assert.equal(Date.parse(entry.ended_at), Date.parse(pending.targetEnd));
  // The start was not edited: it keeps its exact stored instant, still shared with the
  // previous entry's end, so no time moved between the two entries.
  assert.equal(entry.started_at, pending.original.started_at);
  const previous = saved.entries.find(item => item.ended_at === pending.original.started_at);
  assert.ok(previous && previous.id !== entry.id, 'the corrected entry no longer shares its start with the previous entry');
  assert.deepEqual(previous, pending.after.entries.find(item => item.id === previous.id));
  assert.equal(entry.duration_seconds, Math.floor((Date.parse(entry.ended_at) - Date.parse(entry.started_at)) / 1000));
  assert.equal(saved.revisions, pending.after.revisions + 1, 'retry saved the time correction more than once');
  assert.equal(saved.descriptionRevisions, pending.after.descriptionRevisions + 1, 'retry saved the description more than once');
  await assert.rejects(stat(draftPath), { code: 'ENOENT' });
  console.log(`PASS: T26 retry saved exactly one correction of entry #${pending.editId} and removed its draft`);
}

// PTT-36 / T27: a full disk under the database, on the synthetic CI test profile only.
// A small fixed VHD is attached for this phase; the test profile directory becomes a
// junction to a folder on it (the app resolves its data directory through Windows, so it
// cannot be redirected by an environment variable). `pl.tracker.personal` is never used.
const testProfile = join(process.env.APPDATA, 'pl.tracker.personal.testonly');
const diskFull = {
  sizeMb: 32,
  firstDescription: 'PTT-36 T27 pomiar przy pełnym dysku',
  secondDescription: 'PTT-36 T27 przełączenie po zwolnieniu miejsca',
  editDescription: 'PTT-36 T27 korekta przy pełnym dysku',
};
let testDisk;

function diskpart(lines) {
  const script = join(temp, `diskpart-${Date.now()}.txt`);
  return writeFile(script, lines.join('\r\n') + '\r\n', 'ascii').then(() =>
    execFileSync('diskpart.exe', ['/s', script], { stdio: 'pipe', windowsHide: true }).toString());
}

async function mountTestDisk() {
  const letter = ['T', 'R', 'Q', 'P', 'O', 'N'].find(candidate => !existsSync(`${candidate}:\\`));
  assert.ok(letter, 'no free drive letter for the test disk');
  const file = join(process.env.RUNNER_TEMP, `trackermaster-disk-full-${Date.now()}.vhdx`);
  const disk = { file, letter, root: `${letter}:\\`, attached: false, profileMoved: false };
  try {
    await diskpart([
      `create vdisk file="${file}" maximum=${diskFull.sizeMb} type=fixed`,
      `select vdisk file="${file}"`, 'attach vdisk',
    ]);
    disk.attached = true;
    await diskpart([
      `select vdisk file="${file}"`, 'create partition primary',
      'format fs=ntfs quick label=TMFULL', `assign letter=${letter}`,
    ]);
    await waitFor('test disk is mounted', () => existsSync(disk.root));
  } catch (error) {
    await releaseTestDisk(disk).catch(cleanup => console.log(`T27 cleanup after mount failure: ${cleanup.message}`));
    throw new Error(`BLOCKED: could not attach a test VHD on this runner (${error.stderr?.toString() || error.stdout?.toString() || error.message})`);
  }
  console.log(`T27: attached a ${diskFull.sizeMb} MB test VHD as ${disk.root}`);
  return disk;
}

// Copy the test profile onto the disk (without old backups, which the app does not need
// to run) and replace the profile directory with a junction to it.
async function moveProfileToDisk(disk) {
  const target = join(disk.root, 'profile');
  await cp(testProfile, target, { recursive: true, filter: source => !source.startsWith(join(testProfile, 'backups')) });
  await rename(testProfile, `${testProfile}.before-disk-full`);
  disk.profileMoved = true;
  await symlink(target, testProfile, 'junction');
  assert.ok((await lstat(testProfile)).isSymbolicLink(), 'test profile is not a junction to the test disk');
  await access(testDb);
}

async function releaseTestDisk(disk) {
  if (!disk) return;
  if (disk.profileMoved) {
    const link = await lstat(testProfile).catch(() => null);
    if (link?.isSymbolicLink()) await rmdir(testProfile); // removes the junction only
    if (!existsSync(testProfile)) await rename(`${testProfile}.before-disk-full`, testProfile);
    disk.profileMoved = false;
  }
  await rm(join(disk.root, 'filler.bin'), { force: true }).catch(() => {});
  if (disk.attached) {
    await diskpart([`select vdisk file="${disk.file}"`, 'detach vdisk']);
    disk.attached = false;
  }
  await rm(disk.file, { force: true });
  assert.equal(existsSync(disk.file), false, 'test VHD file was not removed');
  console.log('T27: detached and removed the test VHD and restored the test profile directory');
}

async function freeBytes(disk) {
  const info = await statfs(disk.root);
  return Number(info.bavail) * Number(info.bsize);
}

// Fill the volume until even a 512-byte write fails with ENOSPC.
async function fillTestDisk(disk) {
  const handle = openSync(join(disk.root, 'filler.bin'), 'a');
  try {
    for (const size of [1024 * 1024, 64 * 1024, 4096, 512]) {
      const chunk = Buffer.alloc(size);
      for (;;) {
        try { writeSync(handle, chunk); }
        catch (error) { if (error.code === 'ENOSPC') break; throw error; }
      }
    }
  } finally { closeSync(handle); }
  const free = await freeBytes(disk);
  assert.ok(free < 4096, `test disk still has ${free} free bytes`);
  return free;
}

async function emptyTestDisk(disk) {
  await rm(join(disk.root, 'filler.bin'), { force: true });
  const free = await freeBytes(disk);
  assert.ok(free > 1024 * 1024, `test disk did not regain space (${free} bytes)`);
}

async function verifyDiskFull(cdp, sessionId, disk) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  assert.ok((await lstat(testProfile)).isSymbolicLink(), 'the app must run with its test profile on the test disk');
  const timer = '[aria-label="Pomiar czasu"]';
  const markStale = `document.querySelectorAll('[role="alert"]').forEach(node => { node.dataset.ptt36Stale = '1'; })`;
  const failureShown = `[...document.querySelectorAll('[role="alert"]')].some(node => !node.dataset.ptt36Stale && node.textContent.includes('Nie udało się potwierdzić operacji') && node.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`;
  const successShown = message => `[...document.querySelectorAll('[role="status"]')].some(node => node.textContent.includes(${JSON.stringify(message)}))`;
  const activeId = () => evaluate(`window.__TAURI_INTERNALS__.invoke('get_snapshot').then(s => s.active ? { id: s.active.id, recovered: s.active.recovered, uncertain: s.active.uncertain, description: s.active.description } : null)`);
  const running = `Boolean(document.querySelector(${JSON.stringify(`${timer} .status.running`)}))`;
  const idle = `!document.querySelector(${JSON.stringify(`${timer} .timer-stop button`)}) && !document.querySelector(${JSON.stringify(`${timer} .status.running`)})`;
  const enabledButton = selector => `(el => Boolean(el && !el.disabled))(document.querySelector(${JSON.stringify(selector)}))`;
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const projects = (() => {
    const db = openTestDb({ readOnly: true });
    try { return db.prepare(`SELECT p.id, p.client_id AS clientId, c.name AS client FROM projects p JOIN clients c ON c.id=p.client_id ORDER BY p.id`).all().map(row => ({ ...row })); }
    finally { db.close(); }
  })();
  const first = projects.find(item => item.client === primaryClient);
  const second = projects.find(item => item.client === secondClient);
  assert.ok(first && second && first.id !== second.id);

  const before = writeFailureState();
  assert.ok(before.entries.every(entry => entry.ended_at), 'no timer may run before T27');
  await evaluate(`window.__TAURI_INTERNALS__.invoke('start_project_timer', { projectId: ${first.id}, taskId: null, expectedActiveId: null, description: ${JSON.stringify(diskFull.firstDescription)} })`);
  await waitFor('T27 timer is running', () => evaluate(running));
  const started = await activeId();
  assert.ok(started && !started.recovered && !started.uncertain && started.description === diskFull.firstDescription);
  await delay(3_000);
  const runningState = writeFailureState();

  // Stop and Switch with no free space on the database volume.
  let free = await fillTestDisk(disk);
  try {
    console.log(`T27: database volume filled (${free} bytes free)`);
    await waitFor('Stop is enabled on a full disk', () => evaluate(enabledButton(`${timer} .timer-stop button`)));
    await evaluate(markStale);
    await click(`${timer} .timer-stop button`);
    await waitFor('Stop failure on a full disk is reported', () => evaluate(failureShown));
    assert.equal(await evaluate(successShown('Pomiar zatrzymany.')), false, 'Stop reported success on a full disk');
    await waitFor('timer still running after Stop on a full disk', () => evaluate(running));
    assert.deepEqual(await activeId(), started);
    assert.deepEqual(writeFailureState(), runningState, 'Stop on a full disk changed the database');
    console.log('PASS: T27 Stop on a full disk reported the error, kept the same timer and changed nothing');

    await evaluate(`(() => {
      document.querySelector(${JSON.stringify(`${timer} details.timer-lists`)}).open = true;
      const client = document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)})[0];
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(client, ${JSON.stringify(String(second.clientId))});
      client.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('second client projects listed', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)})[1].options].some(option => option.value === ${JSON.stringify(String(second.id))})`));
    await evaluate(`(() => {
      const project = document.querySelectorAll(${JSON.stringify(`${timer} .timer-lists select`)})[1];
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(project, ${JSON.stringify(String(second.id))});
      project.dispatchEvent(new Event('change', { bubbles: true }));
      const description = document.querySelector(${JSON.stringify(`${timer} .timer-description input`)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(description, ${JSON.stringify(diskFull.secondDescription)});
      description.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('Switch is enabled on a full disk', () => evaluate(enabledButton(`${timer} .timer-start button`)));
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${timer} .timer-start button`)}).textContent.includes('Przełącz zadanie')`), true);
    await evaluate(markStale);
    await click(`${timer} .timer-start button`);
    await waitFor('Switch failure on a full disk is reported', () => evaluate(failureShown));
    assert.equal(await evaluate(successShown('Przełączono zadanie.')), false, 'Switch reported success on a full disk');
    await waitFor('timer still running after Switch on a full disk', () => evaluate(running));
    assert.deepEqual(await activeId(), started);
    assert.deepEqual(writeFailureState(), runningState, 'Switch on a full disk changed the database');
    console.log('PASS: T27 Switch on a full disk reported the error, kept the same timer and changed nothing');
  } finally { await emptyTestDisk(disk); }

  // One retry of each with space available again.
  await waitFor('Switch enabled for retry after freeing space', () => evaluate(enabledButton(`${timer} .timer-start button`)));
  await click(`${timer} .timer-start button`);
  await waitFor('Switch retry succeeded', () => evaluate(successShown('Przełączono zadanie.')));
  const switched = await activeId();
  assert.ok(switched && switched.id !== started.id && switched.description === diskFull.secondDescription);
  await delay(2_000);
  await waitFor('Stop enabled for retry after freeing space', () => evaluate(enabledButton(`${timer} .timer-stop button`)));
  await click(`${timer} .timer-stop button`);
  await waitFor('Stop retry succeeded', () => evaluate(successShown('Pomiar zatrzymany.')));
  await waitFor('timer stopped after retry', () => evaluate(idle));
  assert.equal(await activeId(), null);
  const after = writeFailureState();
  assert.equal(after.entries.length, before.entries.length + 2, 'retry created a duplicate or lost an entry');
  assert.deepEqual(after.entries.slice(0, before.entries.length), before.entries, 'retry changed earlier entries');
  const [firstEntry, secondEntry] = after.entries.slice(before.entries.length);
  assert.equal(firstEntry.id, started.id);
  assert.equal(secondEntry.id, switched.id);
  assert.equal(after.entries.filter(entry => entry.description === diskFull.firstDescription).length, 1);
  assert.equal(after.entries.filter(entry => entry.description === diskFull.secondDescription).length, 1);
  // Exact to the millisecond: the start is unchanged and the switch boundary is shared.
  assert.equal(firstEntry.started_at, runningState.entries.at(-1).started_at);
  assert.equal(secondEntry.started_at, firstEntry.ended_at);
  assert.equal(firstEntry.project_id, first.id);
  assert.equal(secondEntry.project_id, second.id);
  for (const entry of [firstEntry, secondEntry]) {
    assert.equal(entry.duration_seconds, Math.floor((Date.parse(entry.ended_at) - Date.parse(entry.started_at)) / 1000), `entry #${entry.id} duration matches its interval`);
    assert.equal(entry.manually_resolved, 0);
  }
  assert.equal(after.revisions, before.revisions);
  console.log(`PASS: T27 one retry after freeing space saved one switch and one stop (#${firstEntry.id} ${firstEntry.duration_seconds} s, #${secondEntry.id} ${secondEntry.duration_seconds} s) without duplicates`);

  // Correction of an entry's end. The local draft is written before the disk is filled,
  // so the failure is the database write, not the draft file.
  const target = after.entries[0];
  await waitFor('entry editor opens for the T27 correction', async () => {
    if (await evaluate(`Boolean(document.querySelector('#entry-draft-description'))`)) return true;
    await chooseFromEntryMenu(cdp, sessionId, evaluate, target.description, 'Popraw wpis:', 'mouse');
    return false;
  });
  assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), target.description, 'the editor opened a different entry');
  const targetEnd = await evaluate(`(() => {
    const field = document.querySelectorAll('[aria-label="Edycja wpisu"] input[type="datetime-local"]')[1];
    const date = new Date(field.value);
    date.setSeconds(date.getSeconds() - 1);
    const pad = value => String(value).padStart(2, '0');
    const value = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') + 'T' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const description = document.querySelector('#entry-draft-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(description, ${JSON.stringify(diskFull.editDescription)});
    description.dispatchEvent(new Event('input', { bubbles: true }));
    return date.toISOString();
  })()`);
  assert.ok(Date.parse(targetEnd) > Date.parse(target.started_at), 'the corrected end must stay after the start');
  const draftPath = join(testProfile, 'entry-drafts', `entry-${target.id}.json`);
  await waitFor('T27 correction draft saved locally', async () => {
    try { return JSON.parse(await readFile(draftPath, 'utf8')).fields.description === diskFull.editDescription; }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return false; throw error; }
  });
  const submit = `document.querySelector('[aria-label="Edycja wpisu"] button[type="submit"]')`;
  await waitFor('correction can be saved', () => evaluate(`(el => Boolean(el && !el.disabled))(${submit})`));
  free = await fillTestDisk(disk);
  try {
    console.log(`T27: database volume filled again (${free} bytes free)`);
    await evaluate(markStale);
    await evaluate(`${submit}.click()`);
    await waitFor('correction failure on a full disk is reported', () => evaluate(`[...document.querySelectorAll('[role="alert"]')].some(node => !node.dataset.ptt36Stale && node.textContent.includes('Nie udało się zapisać lub odczytać danych lokalnych'))`));
    assert.equal(await evaluate(successShown('Zmiany wpisu zostały zapisane.')), false, 'correction reported success on a full disk');
    assert.equal(await evaluate(`document.querySelector('#entry-draft-description')?.value`), diskFull.editDescription);
    assert.deepEqual(writeFailureState(), after, 'correction on a full disk changed the database');
    assert.equal(JSON.parse(await readFile(draftPath, 'utf8')).fields.description, diskFull.editDescription);
    console.log('PASS: T27 correction on a full disk reported the error, kept the editor and its draft, and changed nothing');
  } finally { await emptyTestDisk(disk); }

  await waitFor('correction can be saved after freeing space', () => evaluate(`(el => Boolean(el && !el.disabled))(${submit})`));
  await evaluate(`${submit}.click()`);
  await waitFor('correction retry saved', () => evaluate(`!document.querySelector('[aria-label="Edycja wpisu"]') && [...document.querySelectorAll('section.history tbody tr')].some(row => row.textContent.includes(${JSON.stringify(diskFull.editDescription)}))`))
    .catch(async error => {
      const alerts = await evaluate(`[...document.querySelectorAll('[role="alert"]')].map(node => node.textContent.trim())`);
      throw new Error(`${error.message}; alerts: ${JSON.stringify(alerts)}`);
    });
  const saved = writeFailureState();
  const entry = saved.entries.find(item => item.id === target.id);
  assert.equal(saved.entries.length, after.entries.length, 'the correction retry created or lost an entry');
  assert.deepEqual(saved.entries.filter(item => item.id !== target.id), after.entries.filter(item => item.id !== target.id), 'the correction changed another entry');
  assert.equal(entry.description, diskFull.editDescription);
  assert.equal(entry.started_at, target.started_at, 'the unchanged start moved (it keeps its exact milliseconds)');
  assert.equal(Date.parse(entry.ended_at), Date.parse(targetEnd));
  assert.equal(entry.duration_seconds, Math.floor((Date.parse(entry.ended_at) - Date.parse(entry.started_at)) / 1000));
  assert.equal(saved.revisions, after.revisions + 1, 'retry saved the time correction more than once');
  assert.equal(saved.descriptionRevisions, after.descriptionRevisions + 1, 'retry saved the description more than once');
  await assert.rejects(stat(draftPath), { code: 'ENOENT' });
  console.log(`PASS: T27 one retry after freeing space saved exactly one correction of entry #${target.id}`);
}

async function verifyDuplicateClientChoices(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const db = openTestDb({ readOnly: true });
  let primaryId, secondId, primaryMarker, secondMarker;
  try {
    primaryId = db.prepare('SELECT id FROM clients WHERE name=?').get(primaryClient).id;
    secondId = db.prepare('SELECT id FROM clients WHERE name=?').get(secondClient).id;
    primaryMarker = db.prepare('SELECT description FROM entry_descriptions WHERE entry_id=1').get().description;
    secondMarker = db.prepare('SELECT description FROM entry_descriptions WHERE entry_id=2').get().description;
    assert.notEqual(primaryMarker, secondMarker);
  } finally { db.close(); }
  const rename = (expected, name) => evaluate(`window.__TAURI_INTERNALS__.invoke('rename_item', ${JSON.stringify({ kind: 'client', id: primaryId, expectedName: expected, name })})`);
  await rename(primaryClient, secondClient);
  try {
    await waitFor('duplicate names are distinct in the timer selector', () => evaluate(`(() => {
      const options = [...document.querySelectorAll('[aria-label="Pomiar czasu"] select')[0].options];
      return [${primaryId}, ${secondId}].every(id => options.some(option => option.value === String(id) && option.textContent.startsWith('ID ' + id + ' · ')));
    })()`));
    await evaluate(`(() => {
      const section = document.querySelector('[aria-label="Raport czasu"]');
      const button = [...section.querySelectorAll('button')].find(item => item.textContent.trim() === 'Otwórz raport');
      button?.click();
    })()`);
    await waitFor('duplicate client report selector', () => evaluate(`(() => {
      const select = document.querySelector('#report-client');
      return select && [${primaryId}, ${secondId}].every(id => [...select.options].some(option => option.value === String(id) && option.textContent.startsWith('ID ' + id + ' · ')));
    })()`));
    for (const [id, included, excluded] of [[primaryId, primaryMarker, secondMarker], [secondId, secondMarker, primaryMarker]]) {
      await evaluate(`(() => {
        const select = document.querySelector('#report-client');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(String(id))});
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`selected duplicate client ${id} in report`, () => evaluate(`document.querySelector('.report-scope-summary')?.textContent.includes(${JSON.stringify(`ID ${id} · `)})`));
      await waitFor(`CSV preview button for client ${id}`, () => evaluate(`(() => {
        const button = [...document.querySelectorAll('[aria-label="Raport czasu"] button')].find(item => item.textContent.trim() === 'Przygotuj podgląd CSV');
        return button && !button.disabled;
      })()`));
      await evaluate(`[...document.querySelectorAll('[aria-label="Raport czasu"] button')].find(item => item.textContent.trim() === 'Przygotuj podgląd CSV').click()`);
      await waitFor(`CSV preview isolates client ${id}`, () => evaluate(`(() => {
        const preview = document.querySelector('.export-preview');
        return preview?.textContent.includes(${JSON.stringify(`ID ${id} · `)}) && preview.textContent.includes(${JSON.stringify(included)}) && !preview.textContent.includes(${JSON.stringify(excluded)});
      })()`));
    }
    console.log('PASS: identical client names are distinguishable and each CSV preview contains only its own entries');
  } finally {
    await rename(secondClient, primaryClient);
  }
}

// D4 short sleep (schema v14, owner decision 23.11.2026, as in Toggl): a sleep shorter than 5 minutes is
// work without a question; 5 minutes or more still asks. A real suspend cannot run on the CI runner, and a
// sleep recorded on a running timer would disagree with the power counters, so the periods are recorded on
// a completed entry on a fixed past day with the app's own resume statement and threshold (sleep_periods.rs).
async function verifyShortSleep(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const main = await readFile(join('src-tauri', 'src', 'main.rs'), 'utf8');
  const metadata = await readFile(join('src-tauri', 'src', 'project_metadata.rs'), 'utf8');
  const rust = await readFile(join('src-tauri', 'src', 'sleep_periods.rs'), 'utf8');
  const latest = Number((main.match(/const LATEST_SCHEMA_VERSION: i64 = (\d+);/) ?? metadata.match(/pub const SCHEMA_VERSION: i64 = (\d+);/))[1]);
  const threshold = rust.match(/pub const SHORT_SLEEP_AUTO_INCLUDE_MS: i64 = ([\d_ *]+);/)[1].replace(/_/g, '').split('*').reduce((product, factor) => product * Number(factor), 1);
  // The v15 statement (sleep only, O5a: TECH-12 / DEV-39 PR 1); the app runs the same text.
  const resumeSql = rust.match(/const RESUME_SQL: &str = "(UPDATE sleep_periods SET ended_ms=\?1, decision=CASE[^"]+)"/)[1];
  assert.equal(threshold, 300_000);
  const description = 'D4 krótkie uśpienie';
  const start = Date.parse('2026-01-05T08:00:00.000Z');
  const minute = 60_000;
  let db = openTestDb({ readOnly: true });
  let project;
  try {
    // The packaged app migrated the test database to the current schema with 'auto_included'.
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, latest);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='sleep_periods'").get().sql, /'auto_included'/);
    // v15: every period has a source; the periods written below are sleep (the column default).
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='sleep_periods'").get().sql, /source TEXT NOT NULL DEFAULT 'sleep' CHECK \(source IN \('sleep', 'idle'\)\)/);
    project = db.prepare(`SELECT p.id AS projectId, p.client_id AS clientId FROM projects p WHERE p.archived=0
      AND NOT EXISTS (SELECT 1 FROM client_archives a WHERE a.client_id=p.client_id) ORDER BY p.id LIMIT 1`).get();
    assert.ok(project, 'an active project for the short-sleep entry');
  } finally { db.close(); }
  await invoke('create_project_manual_entry', { projectId: project.projectId, taskId: null, startedAt: new Date(start).toISOString(), endedAt: new Date(start + 60 * minute).toISOString(), description });
  db = openTestDb();
  let entryId, ids;
  try {
    // One write transaction (it waits for the app's short read locks): the app never sees a partial set.
    db.exec('BEGIN IMMEDIATE');
    entryId = db.prepare('SELECT e.id FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id WHERE d.description=?').get(description).id;
    const record = (offset, length) => {
      const id = Number(db.prepare('INSERT INTO sleep_periods(entry_id,started_ms) VALUES(?,?)').run(entryId, start + offset).lastInsertRowid);
      assert.equal(db.prepare(resumeSql).run(start + offset + length, id, entryId, threshold).changes, 1);
      return id;
    };
    // 2 min, exactly 5 min, 10 min: only the first is counted without a question.
    ids = { short: record(10 * minute, 2 * minute), boundary: record(20 * minute, threshold), long: record(30 * minute, 10 * minute) };
    const rows = db.prepare('SELECT id, decision, decided_ms, ended_ms FROM sleep_periods WHERE entry_id=? ORDER BY started_ms').all(entryId).map(row => ({ ...row }));
    assert.deepEqual(rows.map(row => row.decision), ['auto_included', 'pending', 'pending']);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sleep_periods WHERE entry_id=? AND source='sleep'").get(entryId).n, 3);
    assert.equal(rows[0].decided_ms, rows[0].ended_ms, 'the automatic decision is recorded at the observed resume');
    assert.throws(() => db.prepare("UPDATE sleep_periods SET decision='auto_included', decided_ms=ended_ms WHERE id=?").run(ids.boundary), /CHECK/);
    assert.throws(() => db.prepare("UPDATE sleep_periods SET decision='excluded', decided_ms=1 WHERE id=?").run(ids.short), /immutable/);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }

  // One note above the timer for the two questions; the short sleep is not among them.
  const note = () => evaluate(`document.querySelector('.sleep-note')?.textContent ?? ''`);
  await waitFor('sleep note lists only the 5 and 10 minute periods', async () => (await note()).includes('2 okresy · 0:15:00'));
  const pending = await invoke('get_pending_sleep');
  assert.deepEqual(pending.filter(item => item.entryId === entryId).map(item => item.id), [ids.boundary, ids.long]);
  // History, report and CSV count the same seconds: 60 min minus the 15 undecided minutes, the 2 min are work.
  const counted = async () => {
    const snapshot = await invoke('get_snapshot');
    const report = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
    const csv = await invoke('get_client_export_data', { scope: { clientId: project.clientId, projectId: null, taskId: null } });
    const seconds = list => list.find(item => item.id === entryId)?.duration_seconds;
    return [seconds(snapshot.entries), seconds(report.entries), seconds(csv.entries)];
  };
  assert.deepEqual(await counted(), [2700, 2700, 2700]);
  // The 5-minute sleep is included and the 10-minute one rejected through the list, as before.
  await evaluate(`document.querySelector('.sleep-note button').click()`);
  const list = '#pending-sleep-list';
  // Rows are told apart by entry and duration (the dates follow the app's locale and time zone).
  const row = duration => `[...document.querySelectorAll(${JSON.stringify(`${list} tbody tr`)})].find(row => row.textContent.includes(${JSON.stringify(`#${entryId}`)}) && row.cells[2]?.textContent.startsWith(${JSON.stringify(duration)}))`;
  const button = (duration, label) => `[...(${row(duration)}?.querySelectorAll('button') ?? [])].find(item => item.textContent.trim() === ${JSON.stringify(label)})`;
  await waitFor('pending list shows both questions', () => evaluate(`Boolean(${row('0:05:00')}) && Boolean(${row('0:10:00')})`));
  assert.equal(await evaluate(`Boolean(${row('0:02:00')})`), false, 'the short sleep is not offered for a decision');
  await evaluate(`${button('0:05:00', 'Dolicz')}.click()`);
  await waitFor('5-minute sleep included', async () => (await invoke('get_pending_sleep')).filter(item => item.entryId === entryId).length === 1);
  await waitFor('10-minute sleep button ready', () => evaluate(`(button => Boolean(button && !button.disabled))(${button('0:10:00', 'Odrzuć')})`));
  await evaluate(`${button('0:10:00', 'Odrzuć')}.click()`);
  await waitFor('no question left for the entry', async () => (await invoke('get_pending_sleep')).every(item => item.entryId !== entryId));
  await waitFor('sleep note gone', async () => !(await note()));
  assert.deepEqual(await counted(), [3000, 3000, 3000]);
  console.log(`PASS: D4 short sleep — under ${threshold} ms counted as work without a question; ${threshold} ms and longer asked as before; History, report and CSV agree (2700 s, then 3000 s)`);
}

async function verifyDev36Polish(cdp, sessionId, recoveryDescription) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);

  // M7: EntryDraftEditor inline discard confirmation (no blocking window.confirm).
  // This phase runs after history-search, whose 10k newer entries push the recovered entry out of the
  // snapshot's 500 most recent rows; History search reads all entries, so the entry is found through it.
  const setHistorySearch = text => evaluate(`(() => {
    const input = document.querySelector('#history-search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // The main view is remembered between runs; History and its search live in the Timer view.
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer')?.click()`);
  await waitFor('M7 history search ready', () => evaluate(`Boolean(document.querySelector('#history-search-input'))`));
  await setHistorySearch(recoveryDescription);
  await waitFor('M7 history row ready', () => evaluate(`Boolean([...document.querySelectorAll('section.history tbody tr')].find(r => r.textContent.includes(${JSON.stringify(recoveryDescription)}) && r.querySelector('.entry-menu-trigger')))`));
  await chooseFromEntryMenu(cdp, sessionId, evaluate, recoveryDescription, 'Popraw wpis:', 'mouse');
  await waitFor('M7 draft editor open', () => evaluate(`Boolean(document.querySelector('#entry-draft-description'))`));
  await evaluate(`(() => {
    const field = document.querySelector('#entry-draft-description');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'Tymczasowa zmiana M7');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('section[aria-label="Edycja wpisu"] button')].find(b => b.textContent.trim() === 'Odrzuć zmiany').click();
  })()`);
  await waitFor('M7 inline confirm alert rendered', () => evaluate(`[...document.querySelectorAll('section[aria-label="Edycja wpisu"] [role="alert"]')].some(n => n.textContent.includes('Odrzucić zmiany i usunąć szkic?'))`));
  await evaluate(`[...document.querySelectorAll('section[aria-label="Edycja wpisu"] button')].find(b => b.textContent.trim() === 'Potwierdź odrzucenie').click()`);
  await waitFor('M7 editor closed without blocking confirm', () => evaluate(`!document.querySelector('section[aria-label="Edycja wpisu"]')`));
  await evaluate(`document.querySelector('.history-search-clear')?.click()`);
  await waitFor('M7 history search cleared', () => evaluate(`document.querySelector('#history-search-input')?.value === '' && !document.querySelector('.history-search-summary')`));

  // AC3 / M5 / M8: seed 10,000 entries and verify <1000 ms P95 period switches, M8 DOM order & 1280x720 / 125% DPI.
  let project;
  {
    const db = openTestDb();
    try {
      project = db.prepare(`SELECT p.id, p.client_id FROM projects p WHERE p.archived=0 AND NOT EXISTS (SELECT 1 FROM client_archives a WHERE a.client_id=p.client_id) LIMIT 1`).get();
      db.exec('BEGIN IMMEDIATE');
      const insertEntry = db.prepare(`INSERT INTO time_entries (project_id, task_id, started_at, ended_at, duration_seconds, manually_resolved) VALUES (?, NULL, ?, ?, ?, 0)`);
      const insertDesc = db.prepare(`INSERT INTO entry_descriptions (entry_id, description) VALUES (?, ?)`);
      const baseMs = Date.parse('2025-01-01T08:00:00.000Z');
      for (let i = 0; i < 10_000; i++) {
        const s = baseMs + i * 3_600_000;
        const rowId = Number(insertEntry.run(project.id, new Date(s).toISOString(), new Date(s + 1_800_000).toISOString(), 1800).lastInsertRowid);
        insertDesc.run(rowId, `DEV-36 10k #${i + 1}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await delay(600);

  // Start a real live timer so clicking its read-only running block opens .calendar-details (M8 DOM order test).
  await invoke('start_project_timer', { projectId: project.id, taskId: null, expectedActiveId: null, description: 'DEV-36 M8 Focus Block' });
  const m8Active = await waitFor('DEV-36 M8 running timer', () => invoke('get_snapshot').then(s => s.active));

  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Kalendarz').click()`);
  // Earlier phases leave a saved calendar range and week behind: show the week view of this week.
  await waitFor('DEV-36 calendar shown', () => evaluate(`Boolean(document.querySelector('.calendar-mode'))`));
  await evaluate(`(() => {
    const week = [...document.querySelectorAll('.calendar-mode button')].find(b => b.textContent.trim() === 'Tydzień');
    if (week && week.getAttribute('aria-pressed') !== 'true') week.click();
  })()`);
  await waitFor('DEV-36 calendar ready', () => evaluate(`Boolean(document.querySelector('.calendar-date')) && !document.querySelector('.calendar-loading')`));
  await evaluate(`(() => {
    const today = [...document.querySelectorAll('.calendar-nav button')].find(b => b.textContent.trim() === 'Dziś');
    if (today && !today.disabled) today.click();
  })()`);
  await waitFor('M8 running block visible on current week', () => evaluate(`Boolean(document.querySelector('.calendar-block[data-running="true"]'))`));

  // M8: .calendar-details must precede .calendar-grid in DOM reading order.
  await evaluate(`document.querySelector('.calendar-block[data-running="true"]').click()`);
  const m8OrderOk = await waitFor('M8 details opened before grid', () => evaluate(`(() => {
    const details = document.querySelector('.calendar-details');
    const grid = document.querySelector('.calendar-grid');
    if (!details || !grid) return false;
    return (details.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  })()`));
  assert.ok(m8OrderOk, 'Expected .calendar-details to precede .calendar-grid in DOM order');
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
  }
  await waitFor('M8 escape closed details', () => evaluate(`!document.querySelector('.calendar-details')`));
  await invoke('stop_timer', { expectedActiveId: m8Active.id });
  await waitFor('M8 timer stopped cleanly', () => invoke('get_snapshot').then(s => s.active === null));

  await evaluate(`(() => {
    const d = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(d, '2026-02-09');
    d.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('DEV-36 10k dense week visible', () => evaluate(`Boolean([...document.querySelectorAll('.calendar-block')].find(b => b.textContent.includes('DEV-36 10k')))`));

  // AC3: Measure 25 consecutive period switches with 10,000 entries in WebView2 DOM.
  const samples = [];
  for (let i = 0; i < 25; i++) {
    const label = i % 2 === 0 ? 'Poprzedni tydzień' : 'Następny tydzień';
    const ms = await evaluate(`new Promise(resolve => {
      const btn = document.querySelector(${JSON.stringify(`[aria-label="${label}"]`)});
      const prev = document.querySelector('.calendar-range')?.textContent;
      const t0 = performance.now();
      btn.click();
      const check = () => {
        if (document.querySelector('.calendar-range')?.textContent !== prev) {
          requestAnimationFrame(() => resolve(Math.round((performance.now() - t0) * 10) / 10));
        } else {
          requestAnimationFrame(check);
        }
      };
      requestAnimationFrame(check);
    })`);
    samples.push(ms);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
  console.log(`PERF_DEV36_UI_10K p95=${p95}ms max=${samples[samples.length - 1]}ms`);
  assert.ok(p95 < 1000, `DEV-36 10k WebView2 period switch P95 exceeded 1000 ms: ${p95}`);

  // AC1 & AC4: 1280x720 + 125% DPI zero overflow and active timer still works with 10k entries.
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer').click()`);
  await waitFor('Timer view visible again', () => evaluate(`Boolean(document.querySelector('[aria-label="Pomiar czasu"]'))`));
  for (const [label, metrics] of [['1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }],
    ['1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`DEV-36 viewport ${label}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(150);
      assert.ok(await evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `DEV-36 horizontal overflow at ${label}`);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
  await invoke('start_project_timer', { projectId: project.id, taskId: null, expectedActiveId: null, description: 'DEV-36 po 10k' });
  const running = await waitFor('DEV-36 timer started after 10k test', () => invoke('get_snapshot').then(s => s.active));
  await invoke('stop_timer', { expectedActiveId: running.id });
  await waitFor('DEV-36 timer stopped cleanly', () => invoke('get_snapshot').then(s => s.active === null));
  console.log('PASS: DEV-36 10k perf, M1/M3/M5/M7/M8 audit fixes, 1280x720/125% DPI and timer continuity verified');
}


// DEV-39 (PTT-61 / TECH-12): Idle & sleep distinction in Pending list/note, attention-settings.json persistence,
// Dolicz/Odrzuć consistency across Snapshot/Report/CSV, and stop_timer_at_idle_start transactional cut (I15c).
async function verifyIdleAndReminders(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);

  // 1. AttentionSettingsPanel persists attention-settings.json cleanly.
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Ustawienia')?.click()`);
  await waitFor('attention threshold select ready', () => evaluate(`(el => Boolean(el && !el.disabled && !el.closest('[hidden]')))(document.querySelector('#attention-idle-threshold'))`));
  await evaluate(`(() => {
    const select = document.querySelector('#attention-idle-threshold');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '15');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const btn = [...document.querySelectorAll('.attention-settings button')].find(b => b.textContent.trim() === 'Zapisz ustawienia przypomnień');
    btn.click();
  })()`);
  await waitFor('attention settings save confirmed', () => evaluate(`document.querySelector('.attention-settings')?.textContent.includes('Zapisano ustawienia bezczynności i przypomnień.')`));
  const settingsPath = join(process.env.APPDATA, 'pl.tracker.personal.testonly', 'attention-settings.json');
  const savedJson = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(savedJson.idleThresholdMinutes, 15);
  await evaluate(`(() => {
    const select = document.querySelector('#attention-idle-threshold');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '10');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    [...document.querySelectorAll('.attention-settings button')].find(b => b.textContent.trim() === 'Zapisz ustawienia przypomnień').click();
  })()`);
  await waitFor('attention settings restored to 10 min', async () => JSON.parse(await readFile(settingsPath, 'utf8')).idleThresholdMinutes === 10);
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer')?.click()`);
  await waitFor('returned to Timer view after settings', () => evaluate(`!document.querySelector('.timer-view')?.hidden`));

  // 2. Mixed idle + sleep periods recorded on a completed entry; UI separates them clearly and totals agree.
  const minute = 60_000;
  const start = Date.parse('2026-01-06T08:00:00.000Z');
  const description = 'DEV-39 bezczynność i uśpienie';
  let project;
  {
    const db = openTestDb({ readOnly: true });
    try {
      project = db.prepare(`SELECT p.id AS projectId, p.client_id AS clientId FROM projects p WHERE p.archived=0
        AND NOT EXISTS (SELECT 1 FROM client_archives a WHERE a.client_id=p.client_id) ORDER BY p.id LIMIT 1`).get();
      assert.ok(project, 'active project for DEV-39');
    } finally { db.close(); }
  }
  await invoke('create_project_manual_entry', {
    projectId: project.projectId, taskId: null,
    startedAt: new Date(start).toISOString(), endedAt: new Date(start + 60 * minute).toISOString(), description,
  });
  let entryId, idleId, sleepId;
  {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      entryId = db.prepare('SELECT e.id FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id WHERE d.description=?').get(description).id;
      idleId = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'idle',?,?)").run(entryId, start + 10 * minute, start + 25 * minute).lastInsertRowid);
      sleepId = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'sleep',?,?)").run(entryId, start + 30 * minute, start + 40 * minute).lastInsertRowid);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  const noteText = () => evaluate(`document.querySelector('.sleep-note')?.textContent ?? ''`);
  await waitFor('mixed sleep/idle summary shown', async () => (await noteText()).includes('Okresy do rozstrzygnięcia: 2 okresy · 0:25:00'));
  await evaluate(`document.querySelector('.sleep-note button').click()`);
  const list = '#pending-sleep-list';
  await waitFor('pending list distinguishes idle and sleep badges', () => evaluate(`(() => {
    const rows = [...document.querySelectorAll(${JSON.stringify(`${list} tbody tr`)})];
    const hasIdle = rows.some(r => r.textContent.includes(${JSON.stringify(`#${entryId}`)}) && r.querySelector('.pending-kind[data-source="idle"]')?.textContent === 'Bezczynność' && r.cells[2]?.textContent.startsWith('0:15:00'));
    const hasSleep = rows.some(r => r.textContent.includes(${JSON.stringify(`#${entryId}`)}) && r.querySelector('.pending-kind[data-source="sleep"]')?.textContent === 'Uśpienie' && r.cells[2]?.textContent.startsWith('0:10:00'));
    return hasIdle && hasSleep;
  })()`));

  const rowBySource = source => `[...document.querySelectorAll(${JSON.stringify(`${list} tbody tr`)})].find(r => r.textContent.includes(${JSON.stringify(`#${entryId}`)}) && r.querySelector('.pending-kind')?.dataset.source === ${JSON.stringify(source)})`;
  const btn = (source, label) => `[...(${rowBySource(source)}?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  await evaluate(`${btn('idle', 'Dolicz')}.click()`);
  await waitFor('idle period included', async () => (await invoke('get_pending_sleep')).every(item => item.id !== idleId));
  await waitFor('sleep reject button enabled', () => evaluate(`(b => Boolean(b && !b.disabled))(${btn('sleep', 'Odrzuć')})`));
  await evaluate(`${btn('sleep', 'Odrzuć')}.click()`);
  await waitFor('both periods decided', async () => (await invoke('get_pending_sleep')).every(item => item.entryId !== entryId));
  const counted = async () => {
    const snap = await invoke('get_snapshot');
    const rep = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
    const csv = await invoke('get_client_export_data', { scope: { clientId: project.clientId, projectId: null, taskId: null } });
    const s = list => list.find(i => i.id === entryId)?.duration_seconds;
    return [s(snap.entries), s(rep.entries), s(csv.entries)];
  };
  assert.deepEqual(await counted(), [3000, 3000, 3000]);

  // 3. stop_timer_at_idle_start (I15c) on an active entry cuts end cleanly to idle started_ms and hides period.
  const startedSnap = await invoke('start_project_timer', {
    projectId: project.projectId, taskId: null, expectedActiveId: null, description: 'DEV-39 aktywny cut',
  });
  const activeId = startedSnap.active.id;
  await delay(2500);
  let cutIdleId;
  {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const row = db.prepare('SELECT started_at FROM time_entries WHERE id=?').get(activeId);
      const exactStartMs = Date.parse(row.started_at);
      cutIdleId = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms) VALUES(?,'idle',?)").run(activeId, exactStartMs + 2000).lastInsertRowid);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  await invoke('stop_timer_at_idle_start', { expectedActiveId: activeId, periodId: cutIdleId });
  const afterCutSnap = await invoke('get_snapshot');
  assert.equal(afterCutSnap.active, null, 'entry stopped cleanly at idle start');
  const cutEntry = afterCutSnap.entries.find(e => e.id === activeId);
  assert.equal(cutEntry?.duration_seconds, 2, 'duration equals exact 2 s work before idle start');
  assert.equal((await invoke('get_pending_sleep')).some(p => p.id === cutIdleId), false, 'cut idle period outside entry is hidden');
  console.log('PASS: DEV-39 attention settings persistence, idle/sleep distinction, totals, and stop_timer_at_idle_start verified');
}

// DEV-41 (PTT-63): History search & date range UI, AC1 ("zolc" → "żółć"), AC2 (total equals report),
// keyboard Ctrl+F / Esc / "×", privacy (localStorage clean), UI_LAYOUT 1280x720 + 125% DPI, and 10k perf.
async function verifyHistorySearch(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const setSearch = text => evaluate(`(() => {
    const input = document.querySelector('#history-search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, modifiers, ...(text ? { text } : {}) }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, modifiers }, sessionId);
  };
  let project;
  {
    const db = openTestDb({ readOnly: true });
    try {
      project = db.prepare(`SELECT p.id AS projectId, p.client_id AS clientId FROM projects p WHERE p.archived=0
        AND NOT EXISTS (SELECT 1 FROM client_archives a WHERE a.client_id=p.client_id) ORDER BY p.id LIMIT 1`).get();
      assert.ok(project, 'active project for DEV-41 history search');
    } finally { db.close(); }
  }
  const uniqueA = 'Żółć w raporcie DEV41';
  const uniqueB = 'Zażółć gęślą jaźń DEV41';
  await invoke('create_project_manual_entry', {
    projectId: project.projectId, taskId: null,
    startedAt: '2026-02-10T08:00:00.000Z', endedAt: '2026-02-10T09:00:00.000Z', description: uniqueA,
  });
  await invoke('create_project_manual_entry', {
    projectId: project.projectId, taskId: null,
    startedAt: '2026-02-11T08:00:00.000Z', endedAt: '2026-02-11T08:30:00.000Z', description: uniqueB,
  });
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  await setSearch('zolc dev41');
  await waitFor('AC1 search returns both Polish-folded entries', () => evaluate(`(() => {
    const text = document.querySelector('.history-search-summary')?.textContent ?? '';
    const rows = [...document.querySelectorAll('section.history tbody tr[data-entry-id]')];
    return text.includes('2 wpisy') && /(^|[^0-9])1:30:00/.test(text) && rows.length === 2;
  })()`));
  const hitCount = await evaluate(`document.querySelectorAll('section.history mark.search-hit').length`);
  assert.ok(hitCount >= 2, `expected search highlight marks, got ${hitCount}`);
  await evaluate(`document.querySelector('.history-search-clear').click()`);
  await waitFor('clear button resets search and keeps focus', () => evaluate(`document.querySelector('#history-search-input')?.value === '' && document.activeElement?.id === 'history-search-input' && !document.querySelector('.history-search-summary')`));

  // AC2: client name query total matches report sum of matching client entries to the second.
  const hms = value => [String(Math.floor(value / 3600)), ...[Math.floor(value % 3600 / 60), value % 60].map(part => String(part).padStart(2, '0'))].join(':');
  const secondProjectIds = (() => {
    const db = openTestDb({ readOnly: true });
    try { return new Set(db.prepare('SELECT p.id FROM projects p JOIN clients c ON c.id=p.client_id WHERE c.name=?').all(secondClient).map(row => row.id)); }
    finally { db.close(); }
  })();
  const reportSecond = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
  const expectedSecondEntries = reportSecond.entries.filter(item => secondProjectIds.has(item.project_id));
  const expectedSecondSec = expectedSecondEntries.reduce((sum, e) => sum + e.duration_seconds, 0);
  assert.ok(expectedSecondSec > 0, 'second client must have history duration');
  await setSearch(secondClient);
  await waitFor('AC2 client query summary matches exact report total', () => evaluate(`(() => {
    const text = document.querySelector('.history-search-summary')?.textContent ?? '';
    return text.includes(${JSON.stringify(hms(expectedSecondSec))});
  })()`));

  // Keyboard Ctrl+F focuses input even from calendar view; Esc clears then blurs.
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Kalendarz').click()`);
  await waitFor('calendar visible before Ctrl+F', () => evaluate(`document.querySelector('.timer-view')?.hidden === true`));
  await press('f', 'KeyF', 70, 2);
  await waitFor('Ctrl+F returns to timer view and focuses search', () => evaluate(`!document.querySelector('.timer-view')?.hidden && document.activeElement?.id === 'history-search-input'`));
  await press('Escape', 'Escape', 27);
  await waitFor('first Esc clears phrase keeping focus', () => evaluate(`document.querySelector('#history-search-input')?.value === '' && document.activeElement?.id === 'history-search-input'`));
  await press('Escape', 'Escape', 27);
  await waitFor('second Esc removes focus', () => evaluate(`document.activeElement?.id !== 'history-search-input'`));

  // Privacy: search phrase never enters localStorage or sessionStorage.
  await setSearch('sekretna_fraza_dev41');
  await waitFor('empty search state shown', () => evaluate(`document.querySelector('.history-search-empty')?.textContent.includes('sekretna_fraza_dev41')`));
  const leaked = await evaluate(`(() => {
    const dumps = [window.localStorage, window.sessionStorage].flatMap(s => Object.keys(s).map(k => k + '=' + s.getItem(k)));
    return dumps.some(item => item.includes('sekretna_fraza_dev41') || item.includes('zolc'));
  })()`);
  assert.equal(leaked, false, 'search phrase must never be saved to browser storage');

  // UI_LAYOUT at 1280x720 and 1024x576 (125% DPI).
  for (const [label, metrics] of [['1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }],
    ['1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`history search layout at ${label}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(200);
      const layout = await evaluate(`(() => {
        const input = document.querySelector('#history-search-input').getBoundingClientRect();
        const select = document.querySelector('#history-search-range').getBoundingClientRect();
        const clear = document.querySelector('.history-search-clear').getBoundingClientRect();
        return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
          inputH: Math.round(input.height), selectH: Math.round(select.height), clearW: Math.round(clear.width), clearH: Math.round(clear.height) };
      })()`);
      console.log(`UI_LAYOUT history-search-${label} ${JSON.stringify(layout)}`);
      assert.ok(layout.scrollWidth <= layout.clientWidth, `history search overflows horizontally at ${label}`);
      assert.ok(layout.inputH >= 40 && layout.selectH >= 40 && layout.clearW >= 40 && layout.clearH >= 40, `history search controls < 40px at ${label}`);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
  await evaluate(`document.querySelector('.history-search-empty button').click()`);
  await waitFor('empty state reset button clears query', () => evaluate(`document.querySelector('#history-search-input')?.value === ''`));

  // AC3 WebView2 performance: seed 10,000 synthetic completed entries on 2020 dates and measure input -> summary timing.
  {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const insertEntry = db.prepare(`INSERT INTO time_entries (project_id, task_id, started_at, ended_at, duration_seconds, manually_resolved) VALUES (?, NULL, ?, ?, ?, 0)`);
      const insertDesc = db.prepare(`INSERT INTO entry_descriptions (entry_id, description) VALUES (?, ?)`);
      const baseMs = Date.parse('2020-01-01T08:00:00.000Z');
      for (let i = 0; i < 10_000; i++) {
        const start = baseMs + i * 3_600_000;
        const end = start + 1_800_000;
        const rowId = Number(insertEntry.run(project.projectId, new Date(start).toISOString(), new Date(end).toISOString(), 1800).lastInsertRowid);
        insertDesc.run(rowId, i < 10 ? `Syntetyczny wpis zółć 10k #${i}` : `Syntetyczny wpis historia #${i}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  }
  await evaluate(`window.dispatchEvent(new Event('focus'))`);
  // AC1: 10k entries might match old entries too; wait specifically until count reflects 12+ and query settled.
  await setSearch('zolc');
  await waitFor('10k entries loaded in all-clients report and paginated', () => evaluate(`(() => {
    const text = document.querySelector('.history-search-summary')?.textContent ?? '';
    const m = text.match(/^(\\d+)\\s+wpis/);
    return Boolean(m && Number(m[1]) >= 12);
  })()`));
  const perfMs = await evaluate(`new Promise(resolve => {
    const input = document.querySelector('#history-search-input');
    const set = value => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); };
    set('');
    requestAnimationFrame(() => {
      const t0 = performance.now();
      set('zazolc dev41');
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round((performance.now() - t0) * 10) / 10)));
    });
  })`);
  console.log(`PERF_HISTORY_SEARCH_10K elapsedMs=${perfMs}`);
  assert.ok(perfMs < 2000, `10k search interaction took too long: ${perfMs} ms`);

  // PR #80 review B1 (AC3): the worst cases, measured in WebView2 from the input event to the painted count and total.
  // (1) A one-letter phrase that matches every seeded entry, with the base ready (the field has focus): < 200 ms median.
  // (2) No phrase, a whole-year range (2020 holds 8 775 seeded entries): the base is rebuilt for the new range, < 500 ms
  //     median after the first (cold) change, which is logged separately. Five runs each; every run is logged.
  const searchTiming = expression => evaluate(`(async () => {
    const input = document.querySelector('#history-search-input');
    const setValue = (element, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); };
    const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const count = () => { const match = (document.querySelector('.history-search-summary')?.textContent ?? '').match(/^(\\d+)\\s+wpis\\S*\\s+·\\s+\\d+:\\d{2}:\\d{2}/); return match ? Number(match[1]) : -1; };
    async function until(check) { const start = performance.now(); while (performance.now() - start < 30000) { await frame(); if (check()) return; } throw new Error('search timing: no result, summary ' + (document.querySelector('.history-search-summary')?.textContent ?? 'none')); }
    ${expression}
  })()`);
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  await evaluate(`(() => { const input = document.querySelector('#history-search-input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ''); input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); return true; })()`);
  await waitFor('search base ready while the field has focus', () => evaluate(`document.querySelector('.history-search')?.dataset.base === 'ready' && document.activeElement?.id === 'history-search-input'`));
  const broad = await searchTiming(`
    const runs = [];
    let found = 0;
    for (let run = 0; run < 5; run++) {
      setValue(input, ''); await until(() => !document.querySelector('.history-search-summary') && document.querySelector('.history-search')?.dataset.base === 'ready');
      await frame();
      const start = performance.now();
      setValue(input, 's');
      await until(() => count() >= 10000);
      runs.push(Math.round((performance.now() - start) * 10) / 10);
      found = count();
      await until(() => document.querySelectorAll('section.history tbody tr[data-entry-id]').length > 0);
    }
    return { runs, found, rows: document.querySelectorAll('section.history tbody tr[data-entry-id]').length };`);
  console.log(`PERF_HISTORY_SEARCH_10K_BROAD phrase=s results=${broad.found} rows=${broad.rows} runsMs=${JSON.stringify(broad.runs)} medianMs=${median(broad.runs)}`);
  assert.ok(broad.found >= 10_000, `the one-letter phrase must match the seeded entries, got ${broad.found}`);
  assert.ok(broad.rows > 0 && broad.rows <= 200, `only one page of rows is drawn, got ${broad.rows}`);
  assert.ok(median(broad.runs) < 200, `AC3: one-letter phrase over 10 000 entries took ${median(broad.runs)} ms (median)`);

  await evaluate(`(() => { const input = document.querySelector('#history-search-input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ''); input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`(() => { const select = document.querySelector('#history-search-range'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'custom'); select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await waitFor('custom range fields shown', () => evaluate(`Boolean(document.querySelector('.history-search-custom input[aria-label="Data od"]'))`));
  const year = await searchTiming(`
    const from = () => document.querySelector('.history-search-custom input[aria-label="Data od"]');
    const through = () => document.querySelector('.history-search-custom input[aria-label="Data do"]');
    const runs = [];
    let found = 0;
    // The end is set once (one input event per React update); then only the start alternates between two whole-year
    // ranges, so every run builds a new base for the new range.
    setValue(through(), '2020-12-31');
    await frame(); await frame();
    for (let run = 0; run < 6; run++) {
      await frame();
      const start = performance.now();
      setValue(from(), run % 2 === 0 ? '2020-01-01' : '2020-01-02');
      // Seeded entries with a piece in the range (Europe/Warsaw): 8 775 in 2020-01-01..12-31, 15 fewer from 01-02.
      const expected = run % 2 === 0 ? 8775 : 8760;
      await until(() => count() === expected);
      runs.push(Math.round((performance.now() - start) * 10) / 10);
      found = count();
    }
    return { runs, found };`);
  const warmYear = year.runs.slice(1);
  console.log(`PERF_HISTORY_SEARCH_10K_RANGE range=2020 noPhrase results=${year.found} firstMs=${year.runs[0]} runsMs=${JSON.stringify(warmYear)} medianMs=${median(warmYear)}`);
  assert.ok(median(warmYear) < 500, `AC3: base for a whole-year range without a phrase took ${median(warmYear)} ms (median)`);
  await evaluate(`(() => { const select = document.querySelector('#history-search-range'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'all'); select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  console.log('PASS: DEV-41 history search AC1, AC2, Ctrl+F/Esc, privacy, layout and 10k performance verified');
}

async function verifyCalendarModes(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const modeButton = label => `[...document.querySelectorAll('.calendar-mode button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const key = async (key, code, keyCode) => {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode }, sessionId);
  };
  // PR #83 review B3: the failed CI attempt logged no values. Page errors are collected from here on, and a timed-out
  // calendar wait logs the calendar state (mode, columns, filter, date, totals, banners, errors) before failing as before.
  await evaluate(`(() => {
    if (window.__dev37Errors) return;
    window.__dev37Errors = [];
    window.addEventListener('error', event => window.__dev37Errors.push('error: ' + event.message));
    window.addEventListener('unhandledrejection', event => window.__dev37Errors.push('rejection: ' + String(event.reason)));
    const original = console.error;
    console.error = (...args) => { window.__dev37Errors.push('console: ' + args.map(String).join(' ').slice(0, 400)); original(...args); };
  })()`);
  const calendarState = () => evaluate(`({
    view: [...document.querySelectorAll('.view-switch button')].find(b => b.getAttribute('aria-pressed') === 'true')?.textContent ?? null,
    mode: document.querySelector('.calendar-mode button[aria-pressed="true"]')?.textContent ?? null,
    columns: document.querySelectorAll('.calendar-column').length,
    blocks: document.querySelectorAll('.calendar-block').length,
    client: document.querySelectorAll('.calendar-filters select')[0]?.value ?? null,
    clientOptions: document.querySelectorAll('.calendar-filters select')[0]?.options.length ?? null,
    date: document.querySelector('.calendar-date')?.value ?? null,
    heading: document.querySelector('.calendar-range')?.textContent ?? null,
    total: document.querySelector('.calendar-week-total')?.textContent ?? null,
    alerts: [...document.querySelectorAll('.calendar [role="alert"], .calendar [role="status"]')].map(node => node.textContent.trim().slice(0, 160)),
    dialog: Boolean(document.querySelector('dialog.calendar-entry-dialog')),
    focus: document.activeElement ? document.activeElement.tagName + '.' + document.activeElement.className : null,
    rootChildren: document.getElementById('root')?.childElementCount ?? null,
    stored: (() => { try { return [localStorage.getItem('trackermaster.calendar.v1'), localStorage.getItem('trackermaster.calendar.mode.v1')]; } catch (error) { return String(error); } })(),
    errors: window.__dev37Errors ?? null,
  })`);
  const waitForCalendar = (label, predicate) => waitFor(label, () => evaluate(predicate));
  // Every timed-out wait of this phase (also the original AC3 step) logs the calendar state first (see waitFor).
  waitForDiagnostic = async label => console.log(`DEV37_DIAGNOSTIC label=${JSON.stringify(label)} state=${JSON.stringify(await calendarState().catch(failure => String(failure)))}`);

  const cid = await invoke('create_client', { name: 'DEV-37 Tryby Kalendarz' });
  const pid = await invoke('create_project', { clientId: cid, name: 'DEV-37 Projekt' });
  // AC1: Week 2026-04-06..12 -> Mon-Fri 2h each (10h total) + Sat 2h (12h full week).
  for (const day of [6, 7, 8, 9, 10]) {
    const d = String(day).padStart(2, '0');
    await invoke('create_project_manual_entry', { projectId: pid, taskId: null, startedAt: `2026-04-${d}T07:00:00.000Z`, endedAt: `2026-04-${d}T09:00:00.000Z`, description: `DEV-37 pn-pt ${d}` });
  }
  await invoke('create_project_manual_entry', { projectId: pid, taskId: null, startedAt: '2026-04-11T08:00:00.000Z', endedAt: '2026-04-11T10:00:00.000Z', description: 'DEV-37 sobota 2h' });
  // AC2: 15 short dense entries on 2026-04-13 (non-overlapping 4-min entries in a 75-min window).
  for (let i = 0; i < 15; i++) {
    const startMs = Date.parse('2026-04-13T08:00:00.000Z') + i * 300_000;
    await invoke('create_project_manual_entry', {
      projectId: pid, taskId: null,
      startedAt: new Date(startMs).toISOString(), endedAt: new Date(startMs + 240_000).toISOString(),
      description: `DEV-37 gęsty #${i + 1}`,
    });
  }
  await invoke('start_project_timer', { projectId: pid, taskId: null, expectedActiveId: null, description: 'DEV-37 timer w tle' });
  const running = await waitFor('DEV-37 timer running', () => invoke('get_snapshot').then(s => s.active && { id: s.active.id, startedAt: s.active.started_at }));

  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('Calendar open for DEV-37', () => evaluate(`Boolean(${modeButton('5 dni')}) && Boolean(${modeButton('Dzień')})`));
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await waitFor('7-day view ready', () => evaluate(`document.querySelectorAll('.calendar-column').length === 7`));
  // The client was created through the backend; the calendar learns of it on its next data sync (every 2.5 s). Setting
  // the filter before the option exists leaves it empty (as in #105), so wait for the option, then check the choice.
  await waitFor('DEV-37 client in the calendar filter', () => evaluate(`Boolean(document.querySelector('.calendar-filters select')?.querySelector('option[value="' + ${JSON.stringify(String(cid))} + '"]'))`));
  await evaluate(`(() => {
    const sel = document.querySelectorAll('.calendar-filters select')[0];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(String(cid))});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-04-06');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('DEV-37 client filter chosen', () => evaluate(`document.querySelectorAll('.calendar-filters select')[0]?.value === ${JSON.stringify(String(cid))}`));
  await waitFor('7-day week 2026-04-06 shows 12:00:00', () => evaluate(`document.querySelector('.calendar-week-total')?.textContent === '12:00:00'`));

  // AC1: 5-day view shows 10:00:00 (Mon-Fri) and preserves 12:00:00 separately as full week.
  await evaluate(`${modeButton('5 dni')}.click()`);
  await waitFor('5-day view shows 5 cols, 10h and 12h full week', () => evaluate(`document.querySelectorAll('.calendar-column').length === 5 && document.querySelector('.calendar-week-total')?.textContent === '10:00:00' && document.querySelector('.calendar-full-week-total')?.textContent === '12:00:00'`));

  // AC2 & AC3: 1-day view shows 15 short entries on 2026-04-13, clickable edit modal & filter/date preserved across 7d <-> 5d <-> 1d.
  await evaluate(`(() => {
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-04-13');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`${modeButton('Dzień')}.click()`);
  await waitFor('1-day view renders all 15 short entries', () => evaluate(`document.querySelectorAll('.calendar-column').length === 1 && document.querySelectorAll('.calendar-block').length === 15`));
  await evaluate(`document.querySelectorAll('.calendar-block')[0].click()`);
  await waitFor('edit dialog opens from dense 1-day block', () => evaluate(`Boolean(document.querySelector('dialog.calendar-entry-dialog textarea'))`));
  await evaluate(`document.querySelector('dialog.calendar-entry-dialog textarea').focus()`);
  await key('Escape', 'Escape', 27);
  await waitFor('edit dialog closed', () => evaluate(`!document.querySelector('dialog.calendar-entry-dialog')`));

  // AC3 & AC4: Switch 1d -> 5d -> 7d -> 1d keeping filter and date without overflowing at 1280x720 and 125%.
  await evaluate(`${modeButton('5 dni')}.click()`);
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await evaluate(`${modeButton('Dzień')}.click()`);
  await waitFor('1-day date & client filter survived two switches', () => evaluate(`document.querySelectorAll('.calendar-column').length === 1 && document.querySelectorAll('.calendar-filters select')[0]?.value === ${JSON.stringify(String(cid))} && document.querySelector('.calendar-date')?.value === '2026-04-13'`));
  // PR #83 review B3: the same round trip once more, one switch at a time, with the filter and the date checked in every
  // mode (5 and 7 days show the week of 2026-04-13, the day view the day itself); then back in the day with its 15 blocks.
  const filterKept = `document.querySelectorAll('.calendar-filters select')[0]?.value === ${JSON.stringify(String(cid))}`;
  for (const [mode, columns] of [['5 dni', 5], ['Tydzień', 7], ['Dzień', 1]]) {
    await evaluate(`${modeButton(mode)}.click()`);
    await waitForCalendar(`DEV-37 ${mode}: filter and date kept`, `document.querySelector('.calendar-mode button[aria-pressed="true"]')?.textContent === ${JSON.stringify(mode)}
      && document.querySelectorAll('.calendar-column').length === ${columns} && ${filterKept} && document.querySelector('.calendar-date')?.value === '2026-04-13'`);
  }
  await waitForCalendar('DEV-37 day view back with its 15 blocks', `document.querySelectorAll('.calendar-block').length === 15 && document.querySelector('.calendar-week-total')?.textContent === '1:00:00'`);
  for (const [label, metrics] of [['1280x720', { width: 1280, height: 720, deviceScaleFactor: 1 }],
    ['1280x720-dpi125', { width: 1024, height: 576, deviceScaleFactor: 1.25 }]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...metrics, mobile: false }, sessionId);
    try {
      await waitFor(`DEV-37 layout at ${label}`, () => evaluate(`window.innerWidth === ${metrics.width} && window.innerHeight === ${metrics.height}`));
      await delay(200);
      assert.ok(await evaluate(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `DEV-37 horizontal overflow at ${label}`);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    }
  }
  await evaluate(`${modeButton('Tydzień')}.click()`);
  assert.deepEqual(await invoke('get_snapshot').then(s => s.active && { id: s.active.id, startedAt: s.active.started_at }), running);
  await invoke('stop_timer', { expectedActiveId: running.id });
  await waitFor('DEV-37 timer stopped', () => invoke('get_snapshot').then(s => s.active === null));

  // PR #83 review B1: in the week of 2026-04-20 the only pending sleep (30 min) is on Saturday. The 5-day view must not
  // claim it as time not counted among the shown days (the report for Mon–Fri has none); it names it as outside the view
  // and the full week leaves it out. The week view shows it as before.
  await invoke('create_project_manual_entry', { projectId: pid, taskId: null, startedAt: '2026-04-20T07:00:00.000Z', endedAt: '2026-04-20T08:00:00.000Z', description: 'DEV-37 B1 poniedziałek' });
  const saturdayDescription = 'DEV-37 B1 sobota z uśpieniem';
  await invoke('create_project_manual_entry', { projectId: pid, taskId: null, startedAt: '2026-04-25T08:00:00.000Z', endedAt: '2026-04-25T10:00:00.000Z', description: saturdayDescription });
  {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const entryId = db.prepare('SELECT e.id FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id WHERE d.description=?').get(saturdayDescription).id;
      db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'sleep',?,?)").run(entryId, Date.parse('2026-04-25T08:30:00.000Z'), Date.parse('2026-04-25T09:00:00.000Z'));
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  const pendingBanner = `[...document.querySelectorAll('.calendar [role="status"]')].find(node => node.textContent.startsWith('Uśpienie do rozstrzygnięcia'))?.textContent ?? ''`;
  const outsideNote = `document.querySelector('.calendar-pending-outside')?.textContent ?? ''`;
  await evaluate(`(() => {
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-04-20');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitForCalendar('DEV-37 B1 week view shows the Saturday pending sleep', `document.querySelectorAll('.calendar-column').length === 7 && document.querySelector('.calendar-date')?.value === '2026-04-20'
    && document.querySelector('.calendar-week-total')?.textContent === '2:30:00' && (${pendingBanner}).includes('(1) 0:30:00') && !(${outsideNote})`);
  await evaluate(`${modeButton('5 dni')}.click()`);
  await waitForCalendar('DEV-37 B1 5-day view: no pending banner for Mon–Fri, Saturday named outside the view', `document.querySelectorAll('.calendar-column').length === 5
    && document.querySelector('.calendar-week-total')?.textContent === '1:00:00' && document.querySelector('.calendar-full-week-total')?.textContent === '2:30:00'
    && !(${pendingBanner}) && (${outsideNote}).includes('(1) 0:30:00')`);
  await evaluate(`${modeButton('Dzień')}.click()`);
  await waitForCalendar('DEV-37 B1 Monday view: no pending banner, Saturday named outside the view', `document.querySelectorAll('.calendar-column').length === 1
    && document.querySelector('.calendar-date')?.value === '2026-04-20' && document.querySelector('.calendar-week-total')?.textContent === '1:00:00'
    && !(${pendingBanner}) && (${outsideNote}).includes('(1) 0:30:00')`);
  await evaluate(`${modeButton('Tydzień')}.click()`);
  console.log(`DEV37_ERRORS ${JSON.stringify((await calendarState()).errors)}`);
  waitForDiagnostic = null;
  console.log('PASS: DEV-37 calendar day and 5-day modes, 10h vs 12h, 15 dense blocks, filter round-trip & DPI verified');
  console.log('PASS: PR #83 B1/B3 day and 5-day warnings follow the shown days; filter and date kept in every mode, one switch at a time');
}

// Review of #101 (N1): a sleep or idle decision made outside the main window (the mini timer's compact banner calls
// resolve_sleep_period from its own WebView2; another process the same) reaches the main window's calendar by itself:
// without focus and without any action in that window, within 15 s, well before its 60 s background read.
// How many report reads that takes (one per decision, none without a change, an older read never wins) is proven in
// node by tests/allClientsReportReads.test.mjs: this WebView2's IPC could not be counted from the test (PR #102).
async function verifyOutsideDecision(cdp, sessionId) {
  const evaluate = async (expression, session = sessionId) => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}, session = sessionId) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`, session);
  const viewButton = label => `[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const modeButton = label => `[...document.querySelectorAll('.calendar-mode button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const blockKinds = description => evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-block')]
    .filter(node => node.getAttribute('aria-label').startsWith(${JSON.stringify(description)})).map(node => node.dataset.kind)`);

  // Focus events of the main window are logged: a focus reads the report again and would hide the bug.
  await evaluate(`(() => {
    if (window.__n1Focus) return;
    window.__n1Focus = [];
    window.addEventListener('focus', () => window.__n1Focus.push(Date.now()));
  })()`);
  const focusEvents = () => evaluate('[...window.__n1Focus]');
  // One all-clients report read, as the calendar makes it: how long it took and whether the running timer came back
  // unresolved (the calendar then draws it as "unverified", not "work"). In runs 47647522334, 47649463602, 47652180864
  // and 47653388582 of #113 a read took 2.7 s and the fresh timer came back unresolved, because the report compared
  // the wall clock read before the entries with the monotonic clock after them.
  const reportRead = async () => {
    const started = Date.now();
    const report = await invoke('get_report_data', { scope: { clientId: null, projectId: null, taskId: null } });
    return { ms: Date.now() - started, entries: report.entries.length, active: report.active && { id: report.active.id, unresolved: report.active.unresolved } };
  };
  let shown = null;
  waitForDiagnostic = async label => console.log(`N1_DIAGNOSTIC label=${JSON.stringify(label)} blocks=${JSON.stringify(shown)} now=${Date.now()} focus=${JSON.stringify(await focusEvents().catch(String))} hasFocus=${await evaluate('document.hasFocus()').catch(String)} report=${JSON.stringify(await reportRead().catch(String))} snapshot=${JSON.stringify(await invoke('get_snapshot').then(s => ({ active: s.active && { id: s.active.id, has_sleep: s.active.has_sleep, period_states: s.active.period_states }, completed: s.entries.filter(entry => entry.description?.startsWith('N1')).map(entry => ({ id: entry.id, seconds: entry.duration_seconds, periods: entry.sleep_periods?.map(period => period.decision) })) })).catch(String))}`);

  const cid = await invoke('create_client', { name: 'N1 Decyzja poza oknem' });
  const pid = await invoke('create_project', { clientId: cid, name: 'N1 Projekt' });
  assert.equal((await invoke('get_snapshot')).active, null, 'no timer runs before the N1 phase');

  // The mini timer is a second WebView2 of the same app; the decision is sent from it, as its compact banner does.
  await evaluate('document.querySelector(".widget-open").click()');
  const target = await waitFor('N1 mini timer WebView2', async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    return targetInfos.find(item => item.type === 'page' && item.targetId !== cdp.pageId && /^https?:\/\/tauri\.localhost(?::\d+)?\//.test(item.url));
  });
  const { sessionId: widget } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  await waitFor('N1 mini timer ready', () => evaluate(`Boolean(document.querySelector('.qp-toggle'))`, widget).catch(error => {
    if (!/Execution context was destroyed|Cannot find context/i.test(error.message)) throw error;
    return false;
  }));

  await evaluate(`${viewButton('Kalendarz')}.click()`);
  await waitFor('N1 calendar open', () => evaluate(`Boolean(${modeButton('Tydzień')})`));
  await evaluate(`${modeButton('Tydzień')}.click()`);
  await waitFor('N1 week view', () => evaluate(`document.querySelectorAll('.calendar-column').length === 7`));
  // The client was created through the backend; the calendar learns of it on its next data sync (every 2.5 s). Setting
  // the filter before the option exists leaves it empty (as in #105), so wait for the option, then check the choice.
  await waitFor('N1 client in the calendar filter', () => evaluate(`Boolean(document.querySelector('.calendar-filters select')?.querySelector('option[value="' + ${JSON.stringify(String(cid))} + '"]'))`));
  await evaluate(`(() => {
    const sel = document.querySelectorAll('.calendar-filters select')[0];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(String(cid))});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-05-04');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('N1 client filter chosen', () => evaluate(`document.querySelectorAll('.calendar-filters select')[0]?.value === ${JSON.stringify(String(cid))}`));

  // One decision at a time: the pending period is shown first ("before"), then the decision is sent from the mini timer
  // and the calendar must show it within 15 s ("after"). Without the app fix nothing else can update it in that time:
  // - the main window's own actions raise the report revision: after the period is added the test does nothing in that
  //   window (it only reads its DOM), and the decision comes from the mini timer's WebView2;
  // - focus reads the report again: the main window gets none (asserted);
  // - the 60 s background read restarts after every read: the pending period was shown by a read made after `added`,
  //   so the next background read comes at least 60 s after `added`, while the decision comes < 20 s and the update
  //   at most 15 s after it (< 35 s after `added`);
  // - what remains is the snapshot signature (snapshot read every 2.5 s), which before the fix did not change on "reject".
  const decideOutside = async (label, description, addPeriod, before, after) => {
    const added = Date.now();
    const { entryId, periodId } = addPeriod();
    shown = null;
    await waitFor(`${label}: pending period shown`, async () => {
      shown = await blockKinds(description);
      return JSON.stringify([...shown].sort()) === JSON.stringify([...before].sort());
    });
    const decidedAt = Date.now();
    assert.ok(decidedAt - added < 20_000, `${label}: the decision came ${decidedAt - added} ms after the period was added`);
    const focusBefore = (await focusEvents()).length;
    await invoke('resolve_sleep_period', { entryId, periodId, include: false }, widget);
    await waitFor(`${label}: calendar shows the decision`, async () => {
      shown = await blockKinds(description);
      return JSON.stringify([...shown].sort()) === JSON.stringify([...after].sort());
    });
    const updatedAt = Date.now();
    assert.ok(updatedAt - decidedAt <= 15_000, `${label}: the calendar showed the decision ${updatedAt - decidedAt} ms after it, limit 15 s`);
    assert.ok(updatedAt - added < 55_000, `${label}: the update came ${updatedAt - added} ms after the period was added, too close to the 60 s background read`);
    assert.deepEqual((await focusEvents()).slice(focusBefore), [], `${label}: the main window got focus`);
    console.log(`N1_TIMING ${label}: pending period shown ${decidedAt - added} ms after it was added, decision shown ${updatedAt - decidedAt} ms after it was sent`);
    return updatedAt - decidedAt;
  };

  // 1. A completed entry: rejecting its pending idle period keeps its time (2700 s), only the decision changes.
  const completed = 'N1 zakończony wpis';
  await invoke('create_project_manual_entry', { projectId: pid, taskId: null, startedAt: '2026-05-05T08:00:00.000Z', endedAt: '2026-05-05T09:00:00.000Z', description: completed });
  await waitFor('N1 completed entry shown', async () => JSON.stringify(await blockKinds(completed)) === '["work"]');
  let completedId, completedPeriod;
  const addCompletedPeriod = () => {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      completedId = db.prepare('SELECT e.id FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id WHERE d.description=?').get(completed).id;
      completedPeriod = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'idle',?,?)")
        .run(completedId, Date.parse('2026-05-05T08:10:00.000Z'), Date.parse('2026-05-05T08:25:00.000Z')).lastInsertRowid);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
    return { entryId: completedId, periodId: completedPeriod };
  };
  const completedMs = await decideOutside('N1 completed entry', completed, addCompletedPeriod, ['work', 'pending', 'work'], ['work', 'work']);
  assert.equal((await invoke('get_snapshot')).entries.find(entry => entry.id === completedId)?.duration_seconds, 2700, 'reject keeps 2700 s');

  // 2. The running timer: rejecting its closed idle period changes neither its time nor has_sleep (the mini timer case).
  const running = 'N1 aktywny pomiar';
  await invoke('start_project_timer', { projectId: pid, taskId: null, expectedActiveId: null, description: running });
  const active = await waitFor('N1 timer running', () => invoke('get_snapshot').then(s => s.active && { id: s.active.id, startedAt: s.active.started_at }));
  await evaluate(`[...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-nav button')].find(button => button.textContent.trim() === 'Dziś').click()`);
  await waitFor('N1 running block shown', async () => JSON.stringify(await blockKinds(running)) === '["work"]');
  // A verified running timer stays verified in a fresh report read, however long the read of all entries takes.
  const runningReport = await reportRead();
  console.log(`N1_REPORT_READ all clients with a running timer: ${JSON.stringify(runningReport)}`);
  assert.equal(runningReport.active?.id, active.id, 'the report has the running timer');
  assert.equal(runningReport.active.unresolved, false, `the running timer is resolved in a report read that took ${runningReport.ms} ms`);
  await delay(Math.max(0, Date.parse(active.startedAt) + 3_000 - Date.now()));
  let runningPeriod;
  const addRunningPeriod = () => {
    const db = openTestDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const startedMs = Date.parse(db.prepare('SELECT started_at FROM time_entries WHERE id=?').get(active.id).started_at);
      runningPeriod = Number(db.prepare("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(?,'idle',?,?)").run(active.id, startedMs + 1_000, startedMs + 2_000).lastInsertRowid);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
    return { entryId: active.id, periodId: runningPeriod };
  };
  const runningMs = await decideOutside('N1 running timer', running, addRunningPeriod, ['work', 'pending', 'work'], ['work', 'work']);
  assert.deepEqual((await invoke('get_snapshot')).active?.period_states?.map(period => [period.id, period.decision]), [[runningPeriod, 'excluded']]);

  await invoke('stop_timer', { expectedActiveId: active.id });
  await waitFor('N1 timer stopped', () => invoke('get_snapshot').then(snapshot => snapshot.active === null));
  await evaluate(`${viewButton('Timer')}.click()`);
  waitForDiagnostic = null;
  console.log(`PASS: #101 N1 decisions sent from the mini timer reached the main window's calendar within 15 s, without focus or any action in it (completed entry ${completedMs} ms, running timer ${runningMs} ms)`);
}

async function verifyProjectColoursInternal(cdp, sessionId) {
  const evaluate = async (expression, session = sessionId) => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}, session = sessionId) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`, session);
  const expectRejected = (command, args) => evaluate(`(async () => {
    try { await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}); return null; }
    catch (error) { return typeof error === 'string' ? error : (error?.message || String(error)); }
  })()`);
  const main = await readFile(join('src-tauri', 'src', 'main.rs'), 'utf8');
  const metadata = await readFile(join('src-tauri', 'src', 'project_metadata.rs'), 'utf8');
  const latest = Number((main.match(/const LATEST_SCHEMA_VERSION: i64 = (\d+);/) ?? metadata.match(/pub const SCHEMA_VERSION: i64 = (\d+);/))[1]);

  // Before creating an internal project, no built-in system client exists in SQLite (empty/regular DB invariant).
  let db = openTestDb({ readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, latest);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM system_clients').get().n, 0);
  } finally { db.close(); }

  // Open Projects view + Kolor nowego projektu, check "Bez klienta (projekt wewnętrzny)", pick colour 6, create project.
  const projectName = 'Administracja wewnętrzna';
  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Projekty')?.click()`);
  await waitFor('projects view visible', () => evaluate(`!document.querySelector('.projects-view')?.hidden`));
  await evaluate(`(() => {
    let el = document.querySelector('#new-project');
    while (el) { if (el.tagName === 'DETAILS') el.open = true; el = el.parentElement; }
    for (const panel of document.querySelectorAll('details.setup-subpanel')) panel.open = true;
    const clientless = document.querySelector('.setup-clientless input[type="checkbox"]');
    if (!clientless) throw new Error('Missing clientless project checkbox');
    if (!clientless.checked) clientless.click();
  })()`);
  await waitFor('#new-project enabled for internal project', () => evaluate(`Boolean(
    document.querySelector('.setup-clientless input[type="checkbox"]')?.checked && !document.querySelector('#new-project')?.disabled
  )`));
  await evaluate(`(() => {
    const swatch = document.querySelector('[aria-label="Kolor nowego projektu"] .project-swatch[data-project-colour="6"]');
    if (!swatch) throw new Error('Missing colour 6 swatch for new project');
    swatch.click();
    const input = document.querySelector('#new-project');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(projectName)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('new project submit enabled with colour 6 selected', () => evaluate(`Boolean(
    document.querySelector('[aria-label="Kolor nowego projektu"] .project-swatch[data-project-colour="6"]')?.getAttribute('aria-pressed') === 'true'
    && !document.querySelector('#new-project')?.form?.querySelector('button')?.disabled
  )`));
  await evaluate(`document.querySelector('#new-project').form.querySelector('button').click()`);

  const internalState = await waitFor('internal client and project created with colour 6', async () => {
    const snap = await invoke('get_snapshot');
    const client = snap.clients.find(item => item.internal === true);
    const project = snap.projects.find(item => item.name === projectName);
    if (!client || !project || project.colour !== 6) return null;
    const inlineOk = await evaluate(`Boolean(document.querySelector('.timer-target .project-swatch-inline[data-project-colour="6"]'))`);
    return inlineOk ? { client, project } : null;
  });
  assert.equal(internalState.client.name, 'Wewnętrzne / Bez klienta');
  assert.equal(internalState.project.client_id, internalState.client.id);

  // Verify SQLite metadata tables and D10 rename/archive protection on the built-in internal client.
  db = openTestDb({ readOnly: true });
  try {
    const sysRow = db.prepare('SELECT client_id FROM system_clients WHERE kind = ?').get('internal');
    assert.equal(sysRow?.client_id, internalState.client.id);
    const colRow = db.prepare('SELECT colour FROM project_colours WHERE project_id = ?').get(internalState.project.id);
    assert.equal(colRow?.colour, 6);
  } finally { db.close(); }

  const uiGuards = await evaluate(`({
    renameDisabled: Boolean([...document.querySelectorAll('details.setup-subpanel button')].find(b => b.textContent.trim() === 'Klient')?.disabled),
    archiveDisabled: Boolean([...document.querySelectorAll('[aria-label="Pomiar czasu"] button')].find(b => b.textContent.trim() === 'Archiwizuj klienta')?.disabled),
  })`);
  assert.deepEqual(uiGuards, { renameDisabled: true, archiveDisabled: true });
  assert.match(
    String(await expectRejected('rename_item', { kind: 'client', id: internalState.client.id, expectedName: internalState.client.name, name: 'Zmiana' })),
    /Wewnętrzne \/ Bez klienta/i,
  );
  assert.match(
    String(await expectRejected('archive_client', { clientId: internalState.client.id, archived: true })),
    /Wewnętrzne \/ Bez klienta/i,
  );

  // Update selected project colour via UI picker: 6 -> 3 -> default (null) -> 8.
  await evaluate(`document.querySelector(${JSON.stringify(`[aria-label="Kolor projektu ${projectName}"] .project-swatch[data-project-colour="3"]`)}).click()`);
  await waitFor('selected project colour updated to 3', async () => {
    const snap = await invoke('get_snapshot');
    const proj = snap.projects.find(item => item.id === internalState.project.id);
    return proj?.colour === 3 && await evaluate(`Boolean(document.querySelector('.timer-target .project-swatch-inline[data-project-colour="3"]'))`);
  });

  await evaluate(`document.querySelector(${JSON.stringify(`[aria-label="Kolor projektu ${projectName}"] .project-colour-default`)}).click()`);
  // get_snapshot omits `colour` for a project on its default colour (skip_serializing_if = "Option::is_none"),
  // so the reset is "the project is there and has no custom colour", then checked in SQLite and in the UI.
  await waitFor('selected project colour reset to default', async () => {
    const snap = await invoke('get_snapshot');
    const proj = snap.projects.find(item => item.id === internalState.project.id);
    return proj !== undefined && proj.colour == null
      // The UI falls back to the id-based default (projectColour in miniTimerModel: id % 8 + 1).
      && await evaluate(`Boolean(document.querySelector('.timer-target .project-swatch-inline[data-project-colour="${internalState.project.id % 8 + 1}"]'))`);
  });
  db = openTestDb({ readOnly: true });
  try {
    assert.equal(db.prepare('SELECT colour FROM project_colours WHERE project_id = ?').get(internalState.project.id), undefined, 'the reset removes the custom colour row');
  } finally { db.close(); }

  await evaluate(`document.querySelector(${JSON.stringify(`[aria-label="Kolor projektu ${projectName}"] .project-swatch[data-project-colour="8"]`)}).click()`);
  await waitFor('selected project colour updated to 8', async () => {
    const snap = await invoke('get_snapshot');
    const proj = snap.projects.find(item => item.id === internalState.project.id);
    return proj?.colour === 8 && await evaluate(`Boolean(document.querySelector('.timer-target .project-swatch-inline[data-project-colour="8"]'))`);
  });

  // Add a June 2026 entry (disjoint from April/May phases) and verify colour 8 in Calendar Week + Report Summary + isolated CSV preview.
  const entryDescription = 'Wewnętrzny wpis June 2026';
  await invoke('create_project_manual_entry', {
    projectId: internalState.project.id,
    taskId: null,
    startedAt: '2026-06-08T08:00:00.000Z',
    endedAt: '2026-06-08T09:00:00.000Z',
    description: entryDescription,
  });

  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Kalendarz').click()`);
  await waitFor('internal phase calendar week mode button', () => evaluate(`Boolean([...document.querySelectorAll('.calendar-mode button')].find(b => b.textContent.trim() === 'Tydzień'))`));
  await evaluate(`[...document.querySelectorAll('.calendar-mode button')].find(b => b.textContent.trim() === 'Tydzień').click()`);
  // The client was created through the backend; the calendar learns of it on its next data sync (every 2.5 s). Setting
  // the filter before the option exists leaves it empty (as in #105), so wait for the option, then check the choice.
  await waitFor('internal phase client in the calendar filter', () => evaluate(`Boolean(document.querySelector('.calendar-filters select')?.querySelector('option[value="' + ${JSON.stringify(String(internalState.client.id))} + '"]'))`));
  await evaluate(`(() => {
    const sel = document.querySelectorAll('.calendar-filters select')[0];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(String(internalState.client.id))});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-06-08');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('internal phase client filter chosen', () => evaluate(`document.querySelectorAll('.calendar-filters select')[0]?.value === ${JSON.stringify(String(internalState.client.id))}`));
  await waitFor('calendar block shows custom colour 8', () => evaluate(`Boolean(
    [...document.querySelectorAll('[aria-label="Kalendarz"] .calendar-block')]
      .find(node => node.getAttribute('aria-label')?.startsWith(${JSON.stringify(entryDescription)}) && node.dataset.projectColour === '8')
  )`));

  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer').click()`);
  await waitFor('report section ready', () => evaluate(`Boolean(document.querySelector('[aria-label="Raport czasu"]'))`));
  await evaluate(`(() => {
    const openBtn = [...document.querySelectorAll('[aria-label="Raport czasu"] button')].find(b => b.textContent.trim() === 'Otwórz raport');
    if (openBtn) openBtn.click();
  })()`);
  await waitFor('report opened', () => evaluate(`Boolean(document.querySelector('#report-client'))`));
  await evaluate(`(() => {
    const sel = document.querySelector('#report-client');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(String(internalState.client.id))});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const dates = document.querySelectorAll('[aria-label="Raport czasu"] input[type="date"]');
    for (const [idx, val] of [[0, '2026-06-01'], [1, '2026-06-30']]) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(dates[idx], val);
      dates[idx].dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await waitFor('report chart shows custom colour 8', () => evaluate(`Boolean(
    document.querySelector('.report-chart-segment[data-project-colour="8"]') &&
    document.querySelector('.report-chart-swatch[data-project-colour="8"]')
  )`));
  await evaluate(`[...document.querySelectorAll('[aria-label="Raport czasu"] button')].find(b => b.textContent.trim() === 'Przygotuj podgląd CSV').click()`);
  await waitFor('internal CSV preview isolated', () => evaluate(`(() => {
    const preview = document.querySelector('.export-preview');
    const rows = [...document.querySelectorAll('.export-preview tbody tr')];
    return Boolean(preview?.textContent.includes('Wewnętrzne / Bez klienta'))
      && rows.length === 1
      && rows[0].textContent.includes(${JSON.stringify(entryDescription)})
      && rows[0].textContent.includes(${JSON.stringify(projectName)});
  })()`));

  const health = await invoke('diagnose_database');
  assert.equal(health.schema_version, latest);
  assert.equal((await invoke('get_snapshot')).active, null, 'no active timer left running');
  console.log('PASS: project colours and Wewnętrzne / Bez klienta verified in UI, SQLite v16, Calendar, Report and isolated CSV preview');
}

async function verifyCalendarTogglUx(cdp, sessionId) {
  const evaluate = async expression => {
    const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const invoke = (command, args = {}) =>
    evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
  const mouse = (type, x, y, extra = {}) =>
    cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra }, sessionId);
  const key = async (keyName, code, vk, modifiers = 0, text) => {
    await cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: keyName, code, windowsVirtualKeyCode: vk, modifiers, text }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode: vk, modifiers }, sessionId);
  };
  const dialog = 'dialog.calendar-entry-dialog';
  // Diagnostics only: which buttons the edit dialog showed, and whether they were enabled, when a wait timed out.
  waitForDiagnostic = async label => console.log(`TOGGLUX_DIAGNOSTIC label=${JSON.stringify(label)} dialog=${JSON.stringify(await evaluate(`(() => {
    const dlg = document.querySelector(${JSON.stringify(dialog)});
    return dlg ? { open: dlg.open, title: dlg.querySelector('h3')?.textContent, buttons: [...dlg.querySelectorAll('button')].map(b => b.textContent.trim() + (b.disabled ? ':disabled' : '')), alerts: [...dlg.querySelectorAll('[role="alert"], [role="status"]')].map(n => n.textContent.trim().slice(0, 120)) } : null;
  })()`).catch(String))} active=${JSON.stringify(await invoke('get_snapshot').then(s => s.active && { id: s.active.id, project_id: s.active.project_id }).catch(String))}`);

  const c1 = await invoke('create_client', { name: 'TogglUX Klient 1' });
  const p1 = await invoke('create_project', { clientId: c1, name: 'TogglUX Projekt 1', colour: 2 });
  const t1 = await invoke('create_task', { projectId: p1, name: 'TogglUX Zadanie 1' });
  const c2 = await invoke('create_client', { name: 'TogglUX Klient 2' });
  const p2 = await invoke('create_project', { clientId: c2, name: 'TogglUX Projekt 2', colour: 4 });
  const t2 = await invoke('create_task', { projectId: p2, name: 'TogglUX Zadanie 2' });

  await evaluate(`[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Kalendarz').click()`);
  await waitFor('calendar zoom controls ready', () => evaluate(`document.querySelectorAll('.calendar-zoom button').length === 3`));

  // The clients were created through the backend; the calendar learns of them on its next data sync (every 2.5 s).
  // Setting the filter before the option exists leaves it empty, so wait for the option first.
  await waitFor('TogglUX client in the calendar filter', () => evaluate(`Boolean(document.querySelector('.calendar-filters select')?.querySelector('option[value="' + ${JSON.stringify(String(c1))} + '"]'))`));
  // Navigate to July 2026 (disjoint from all earlier phases), test filter clear & zoom levels S(40) -> M(60) -> L(80) -> S(40).
  await evaluate(`(() => {
    const sel = document.querySelectorAll('.calendar-filters select')[0];
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(String(c1))});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const date = document.querySelector('.calendar-date');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(date, '2026-07-06');
    date.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('filter clear button shown', () => evaluate(`Boolean(document.querySelector('.calendar-filter-clear'))`));
  await evaluate(`document.querySelector('.calendar-filter-clear').click()`);
  await waitFor('filter cleared', () => evaluate(`document.querySelectorAll('.calendar-filters select')[0].value === '' && !document.querySelector('.calendar-filter-clear')`));

  const colHeight = () => evaluate(`Math.round(document.querySelector('.calendar-column')?.getBoundingClientRect().height ?? 0)`);
  assert.equal(await colHeight(), 960);
  await evaluate(`[...document.querySelectorAll('.calendar-zoom button')].find(b => b.textContent.trim() === 'M').click()`);
  await waitFor('zoom M = 1440 px', async () => (await colHeight()) === 1440);
  await evaluate(`[...document.querySelectorAll('.calendar-zoom button')].find(b => b.textContent.trim() === 'L').click()`);
  await waitFor('zoom L = 1920 px', async () => (await colHeight()) === 1920);
  await evaluate(`[...document.querySelectorAll('.calendar-zoom button')].find(b => b.textContent.trim() === 'S').click()`);
  await waitFor('zoom S restored = 960 px', async () => (await colHeight()) === 960);

  // Drag-to-create on 2026-07-06 from 09:08 to 10:38 -> opens Nowy wpis 09:00..10:45.
  const pts = await evaluate(`(() => {
    const body = document.querySelector('.calendar-body');
    const col = document.querySelector('.calendar-column[data-date="2026-07-06"]');
    body.scrollTop = Math.max(0, (8 * 60) * col.getBoundingClientRect().height / 1440);
    const r = col.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y1: r.top + (9 * 60 + 8) * r.height / 1440,
      y2: r.top + (10 * 60 + 38) * r.height / 1440,
    };
  })()`);
  await mouse('mousePressed', pts.x, pts.y1, { clickCount: 1 });
  await mouse('mouseMoved', pts.x, pts.y1 + 16);
  await mouse('mouseMoved', pts.x, pts.y2);
  await waitFor('drag-to-create ghost visible', () => evaluate(`Boolean(document.querySelector('.calendar-create-ghost'))`));
  await mouse('mouseReleased', pts.x, pts.y2, { clickCount: 1 });
  await waitFor('drag-to-create opened new entry dialog with drawn range', () => evaluate(`(() => {
    const dlg = document.querySelector(${JSON.stringify(dialog)});
    const inputs = dlg?.querySelectorAll('input[type="datetime-local"]');
    return dlg?.open && inputs?.[0]?.value === '2026-07-06T09:00' && inputs?.[1]?.value === '2026-07-06T10:45';
  })()`));

  const pickTarget = async (cid, pid, tid) => {
    await evaluate(`(() => {
      const selects = document.querySelectorAll(${JSON.stringify(`${dialog} select`)});
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[0], ${JSON.stringify(String(cid))});
      selects[0].dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('project options loaded', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[1].options].some(o => o.value === ${JSON.stringify(String(pid))})`));
    await evaluate(`(() => {
      const selects = document.querySelectorAll(${JSON.stringify(`${dialog} select`)});
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[1], ${JSON.stringify(String(pid))});
      selects[1].dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('task options loaded', () => evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[2].options].some(o => o.value === ${JSON.stringify(String(tid))})`));
    await evaluate(`(() => {
      const selects = document.querySelectorAll(${JSON.stringify(`${dialog} select`)});
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[2], ${JSON.stringify(String(tid))});
      selects[2].dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  };
  await pickTarget(c1, p1, t1);
  await evaluate(`(() => {
    const ta = document.querySelector(${JSON.stringify(`${dialog} textarea`)});
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Toggl UX drag');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor('save enabled', () => evaluate(`!document.querySelector(${JSON.stringify(`${dialog} button[type="submit"]`)}).disabled`));
  await evaluate(`document.querySelector(${JSON.stringify(`${dialog} button[type="submit"]`)}).click()`);
  await waitFor('drag-created entry rendered on calendar', () => evaluate(`Boolean(document.querySelector('.calendar-block[data-project-colour="2"]'))`));

  // Open edit modal: verify 1024x576@1.25 layout with all 5 action buttons, then reassign project/task to K2/P2/T2 (colour 4) with pastel surface.
  await evaluate(`document.querySelector('.calendar-block[data-project-colour="2"]').click()`);
  await waitFor('edit dialog open with secondary actions', () => evaluate(`Boolean(
    document.querySelector(${JSON.stringify(dialog)})?.open &&
    [...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].some(b => b.textContent.trim() === 'Duplikuj')
  )`));

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 576, deviceScaleFactor: 1.25, mobile: false }, sessionId);
  try {
    await waitFor('125% scaling on calendar edit dialog', () => evaluate('window.innerWidth === 1024 && window.innerHeight === 576'));
    await delay(200);
    const editLayout = await evaluate(`(() => {
      const dlg = document.querySelector(${JSON.stringify(dialog)});
      const box = dlg.getBoundingClientRect();
      const controls = [...dlg.querySelectorAll('button, select, input[type="datetime-local"]')];
      const parts = [...dlg.querySelectorAll('select, input[type="datetime-local"], textarea, .calendar-entry-length strong, .actions button')].map(n => ({ name: n.textContent.trim() || n.tagName, rect: n.getBoundingClientRect() }));
      const overlaps = [];
      for (const [i, a] of parts.entries()) for (const b of parts.slice(i + 1)) {
        if (a.rect.left < b.rect.right - 0.5 && b.rect.left < a.rect.right - 0.5 && a.rect.top < b.rect.bottom - 0.5 && b.rect.top < a.rect.bottom - 0.5) overlaps.push(a.name + ' / ' + b.name);
      }
      return { inside: box.top >= 0 && box.bottom <= innerHeight + 0.5 && box.right <= innerWidth + 0.5, minControl: Math.min(...controls.map(n => n.getBoundingClientRect().height)), overlaps, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
    })()`);
    assert.ok(editLayout.inside, `edit dialog overflows at 1024x576: ${JSON.stringify(editLayout)}`);
    assert.ok(editLayout.minControl >= 40, `control < 40 px: ${editLayout.minControl}`);
    assert.deepEqual(editLayout.overlaps, []);
    assert.ok(editLayout.scrollWidth <= editLayout.clientWidth);
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  }

  await pickTarget(c2, p2, t2);
  await evaluate(`document.querySelector(${JSON.stringify(`${dialog} button[type="submit"]`)}).click()`);
  await waitFor('reassigned entry updated to project colour 4 with pastel bg', () => evaluate(`(() => {
    const blk = document.querySelector('.calendar-block[data-project-colour="4"]');
    return Boolean(blk && blk.textContent.includes('TogglUX Zadanie 2') && getComputedStyle(blk).backgroundColor !== 'rgb(255, 255, 255)');
  })()`));

  // Duplicate -> edit description -> Save -> 2 blocks in July 2026 week.
  await evaluate(`document.querySelector('.calendar-block[data-project-colour="4"]').click()`);
  await waitFor('reopened edit dialog for duplicate', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(dialog)})?.open && [...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].some(b => b.textContent.trim() === 'Duplikuj' && !b.disabled))`));
  await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].find(b => b.textContent.trim() === 'Duplikuj').click()`);
  await waitFor('duplicate switched to Nowy wpis prefilled', () => evaluate(`document.querySelector(${JSON.stringify(`${dialog} h3`)})?.textContent === 'Nowy wpis' && document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[1].value === ${JSON.stringify(String(p2))}`));
  await evaluate(`(() => {
    const ta = document.querySelector(${JSON.stringify(`${dialog} textarea`)});
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, 'Toggl UX duplikat');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(`document.querySelector(${JSON.stringify(`${dialog} button[type="submit"]`)}).click()`);
  await waitFor('duplicate saved cleanly', () => evaluate(`document.querySelectorAll('.calendar-block[data-project-colour="4"]').length === 2`));

  // Resume from calendar edit dialog -> verify active timer started -> stop timer cleanly.
  await evaluate(`[...document.querySelectorAll('.calendar-block[data-project-colour="4"]')][0].click()`);
  await waitFor('edit dialog ready for resume', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(dialog)})?.open && [...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].some(b => b.textContent.trim() === 'Wznów' && !b.disabled))`));
  await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].find(b => b.textContent.trim() === 'Wznów').click()`);
  const resumed = await waitFor('timer resumed from calendar dialog', () => invoke('get_snapshot').then(s => s.active?.project_id === p2 ? s.active : null));
  await invoke('stop_timer', { expectedActiveId: resumed.id });
  await waitFor('resumed timer stopped', () => invoke('get_snapshot').then(s => s.active === null));

  // Delete one entry from calendar edit dialog (2-step confirm) -> verify removed from blocks & recorded in entry_deletions.
  await evaluate(`[...document.querySelectorAll('.calendar-block[data-project-colour="4"]')][0].click()`);
  await waitFor('edit dialog ready for delete', () => evaluate(`Boolean(document.querySelector(${JSON.stringify(dialog)})?.open && [...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].some(b => b.textContent.trim() === 'Usuń' && !b.disabled))`));
  await evaluate(`[...document.querySelectorAll(${JSON.stringify(`${dialog} button`)})].find(b => b.textContent.trim() === 'Usuń').click()`);
  await waitFor('delete confirmation visible', () => evaluate(`Boolean(document.querySelector('.calendar-delete-confirm'))`));
  await evaluate(`document.querySelector('.calendar-delete-confirm button.danger').click()`);
  await waitFor('deleted entry removed from calendar', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)}) && document.querySelectorAll('.calendar-block[data-project-colour="4"]').length === 1`));

  // Keyboard shortcuts (V1.1): cheat-sheet '?', modes 1/2/3/4, range [/], zoom +/-, quick create 'n', block d/r/Delete, and Alt+1/Alt+2 navigation.
  await evaluate(`document.body.focus()`);
  await key('?', 'Slash', 191, 8, '?');
  await waitFor('shortcut help dialog opened via ?', () => evaluate(`Boolean(document.querySelector('dialog.shortcut-help-dialog')?.open)`));
  await key('Escape', 'Escape', 27);
  await waitFor('shortcut help dialog closed via Esc', () => evaluate(`!document.querySelector('dialog.shortcut-help-dialog')`));

  const initialHeading = await evaluate(`document.querySelector('.calendar-range')?.textContent`);
  await key(']', 'BracketRight', 221, 0, ']');
  await waitFor('next week via ]', async () => (await evaluate(`document.querySelector('.calendar-range')?.textContent`)) !== initialHeading);
  await key('[', 'BracketLeft', 219, 0, '[');
  await waitFor('previous week via [', async () => (await evaluate(`document.querySelector('.calendar-range')?.textContent`)) === initialHeading);

  await key('1', 'Digit1', 49, 0, '1');
  await waitFor('day mode via 1', () => evaluate(`document.querySelectorAll('.calendar-column').length === 1`));
  await key('4', 'Digit4', 52, 0, '4');
  await waitFor('month mode via 4', () => evaluate(`Boolean(document.querySelector('.calendar-month .month-grid'))`));
  await key('3', 'Digit3', 51, 0, '3');
  await waitFor('week mode via 3', () => evaluate(`document.querySelectorAll('.calendar-column').length === 7`));

  await key('+', 'Equal', 187, 8, '+');
  await waitFor('zoom M via +', async () => (await colHeight()) === 1440);
  await key('-', 'Minus', 189, 0, '-');
  await waitFor('zoom S via -', async () => (await colHeight()) === 960);

  await key('n', 'KeyN', 78, 0, 'n');
  await waitFor('new entry dialog opened via n', () => evaluate(`document.querySelector(${JSON.stringify(`${dialog} h3`)})?.textContent === 'Nowy wpis'`));
  await key('Escape', 'Escape', 27);
  await waitFor('new entry dialog closed', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)})`));

  await evaluate(`document.querySelector('.calendar-block[data-project-colour="4"]').focus()`);
  await key('d', 'KeyD', 68, 0, 'd');
  await waitFor('duplicate opened via d key', () => evaluate(`document.querySelector(${JSON.stringify(`${dialog} h3`)})?.textContent === 'Nowy wpis' && document.querySelectorAll(${JSON.stringify(`${dialog} select`)})[1].value === ${JSON.stringify(String(p2))}`));
  await key('Escape', 'Escape', 27);
  await waitFor('duplicate dialog closed', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)})`));

  await evaluate(`document.querySelector('.calendar-block[data-project-colour="4"]').focus()`);
  await key('r', 'KeyR', 82, 0, 'r');
  const resumedByKey = await waitFor('timer resumed via r key', () => invoke('get_snapshot').then(s => s.active?.project_id === p2 ? s.active : null));
  await invoke('stop_timer', { expectedActiveId: resumedByKey.id });
  await waitFor('key-resumed timer stopped', () => invoke('get_snapshot').then(s => s.active === null));

  await evaluate(`document.querySelector('.calendar-block[data-project-colour="4"]').focus()`);
  await key('Delete', 'Delete', 46);
  await waitFor('delete confirmation opened directly via Delete key', () => evaluate(`Boolean(document.querySelector('.calendar-delete-confirm') && document.querySelector(${JSON.stringify(dialog)})?.open)`));
  await key('Escape', 'Escape', 27);
  await waitFor('delete confirm modal closed', () => evaluate(`!document.querySelector(${JSON.stringify(dialog)})`));

  await key('1', 'Digit1', 49, 1);
  await waitFor('switched back to Timer via Alt+1', () => evaluate(`!document.querySelector('.timer-view')?.hidden`));
  await key('2', 'Digit2', 50, 1);
  await waitFor('switched back to Calendar via Alt+2', () => evaluate(`Boolean(document.querySelector('[aria-label="Kalendarz"]'))`));
  await key('1', 'Digit1', 49, 1);
  await waitFor('returned cleanly to Timer via Alt+1', () => evaluate(`!document.querySelector('.timer-view')?.hidden`));
  assert.equal((await invoke('get_snapshot')).active, null);
  waitForDiagnostic = null;
  console.log('PASS: calendar Toggl UX and keyboard shortcuts verified end-to-end');
}

async function runWindow(port, phase, recovery, args = []) {
  const env = {
    ...process.env,
    WEBVIEW2_USER_DATA_FOLDER: await mkdtemp(join(temp, 'profile-')),
  };
  const child = spawn(exe, args, {
    env,
    stdio: 'ignore',
    windowsHide: true,
  });
  let cdp;
  try {
    await once(child, 'spawn');
    cdp = await connect(port, child);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: cdp.pageId, flatten: true });
    await waitFor(`${phase}: rendered and ready`, async () => {
      const ready = await cdp.send('Runtime.evaluate', {
        expression: `document.readyState === 'complete'
          && !!document.querySelector('[role="note"]')?.textContent.includes('Wersja testowa.')
          && document.querySelector('#new-client')?.disabled === false`,
        returnByValue: true,
      }, sessionId).catch(error => {
        if (!/Execution context was destroyed|Cannot find context/i.test(error.message)) throw error;
        return null;
      });
      return ready?.result.value === true;
    });
    console.log(`${phase}: connected to the test app`);
    if (phase === 'initial') {
      const evalIn = async (id, expression) => {
        const value = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, id);
        if (value.exceptionDetails) throw new Error(value.exceptionDetails.text);
        return value.result.value;
      };
      await evalIn(sessionId, 'document.querySelector(".widget-open").click()');
      const target = await waitFor('empty mini timer window', async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return targetInfos.find(item => item.type === 'page' && item.targetId !== cdp.pageId && /^https?:\/\/tauri\.localhost(?::\d+)?\//.test(item.url));
      });
      const { sessionId: emptyWidget } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      await waitFor('empty mini timer is ready', () => evalIn(emptyWidget,
        `document.querySelector('.qp-mini')?.dataset.mode === 'idle' && document.querySelector('.qp-toggle')?.getAttribute('aria-disabled') === 'false'`).catch(() => false));
      await evalIn(emptyWidget, `document.querySelector('.qp-toggle').click()`);
      await waitFor('start without project opens the picker', () => evalIn(emptyWidget,
        `Boolean(document.querySelector('.qp-panel')) && document.activeElement === document.querySelector('[role="combobox"]')`));
      assert.equal(await evalIn(emptyWidget, `document.querySelector('.qp-mini').dataset.mode`), 'idle');
      await evalIn(emptyWidget, `document.querySelector('[aria-label="Zamknij mini timer"]').click()`);
      await waitFor('empty mini timer closes', async () => {
        const { targetInfos } = await cdp.send('Target.getTargets');
        return !targetInfos.some(item => item.targetId === target.targetId);
      });
      console.log('PASS: Start without a project opens the picker and leaves the timer stopped');
    }
    if (phase === 'initial') await captureMainLayout(cdp, sessionId, 'empty');
    if (phase === 'recover') await captureMainLayout(cdp, sessionId, 'recovered', { requireTimerAction: false, requireTimerCard: true });
    if (phase === 'initial') await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: csvDirectory, eventsEnabled: true });
    const input = { primaryClient, secondClient, project, task, primaryDescription, secondDescription, interruptedDescription, recovery };
    const result = await cdp.send('Runtime.evaluate', {
      expression: `(${exercisePage.toString()})(${JSON.stringify(input)}, ${JSON.stringify(phase)})`,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    const seconds = result.result.value;
    if (phase === 'initial' || phase === 'interrupt') {
      assert.ok(Number.isSafeInteger(seconds) && seconds >= 5);
      console.log(`${phase}: report matched the selected client (${seconds} s)`);
      await captureReportDetail(cdp, sessionId, phase === 'initial' ? 'selected-client' : 'restored-scope');
      if (phase === 'initial') await verifyReportSummary(cdp, sessionId, seconds);
    } else {
      assert.equal(seconds, null);
      if (!['hotkey-restart', 'write-failure', 'write-failure-reopen', 'disk-full', 'short-sleep', 'idle-reminders', 'history-search', 'dev36-polish', 'calendar-modes', 'outside-decision', 'project-colours-internal', 'calendar-toggl-ux'].includes(phase)) console.log(`${phase}: history showed the manually recovered entry`);
    }
    await access(testDb);
    if (phase === 'initial') {
      const download = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const button = [...document.querySelectorAll('.export-preview button')].find(item => item.textContent === 'Potwierdź i pobierz CSV');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`,
        userGesture: true,
        returnByValue: true,
      }, sessionId).catch(error => {
        // A download can dispose of the page context. Check the file, without clicking again.
        if (!/Execution context was destroyed/i.test(error.message)) throw error;
        return null;
      });
      if (download) assert.equal(download.result.value, true, 'CSV confirmation disappeared before download');
      const file = await waitFor('completed CSV file', async () => (await readdir(csvDirectory)).find(name => name.endsWith('.csv')));
      const bytes = await readFile(join(csvDirectory, file));
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      const rows = bytes.toString('utf8').trimEnd().split('\r\n');
      assert.equal(rows.length, 2);
      assert.ok(rows[1].includes(primaryClient) && rows[1].includes(primaryDescription));
      assert.ok(!rows[1].includes(secondClient) && !rows[1].includes(secondDescription));
      assert.equal(Number(rows[1].split(';')[10].replaceAll('"', '')), seconds);
      console.log('First window: downloaded CSV matched Report Details');
      // DEV-17: cancel preview leaves no XLSX, failed prepare surfaces error and retries, and confirmed XLSX is a real OOXML ZIP.
      await cdp.send('Runtime.evaluate', {
        expression: `[...document.querySelectorAll('.export-preview button')].find(item => item.textContent === 'Anuluj podgląd')?.click()`,
        returnByValue: true,
      }, sessionId);
      await waitFor('cancelled preview disappears', async () => (await cdp.send('Runtime.evaluate', {
        expression: `!document.querySelector('.export-preview')`,
        returnByValue: true,
      }, sessionId)).result.value === true);
      assert.equal((await readdir(csvDirectory)).filter(name => name.endsWith('.xlsx')).length, 0);

      await cdp.send('Runtime.evaluate', {
        expression: `[...document.querySelectorAll('.report-export button')].find(item => item.textContent === 'Przygotuj podgląd XLSX')?.click()`,
        returnByValue: true,
      }, sessionId);
      await waitFor('XLSX preview opened', async () => (await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector('.export-preview tbody'))`,
        returnByValue: true,
      }, sessionId)).result.value === true);

      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const orig = URL.createObjectURL.bind(URL);
          URL.createObjectURL = () => {
            URL.createObjectURL = orig;
            throw new Error('Symulowany błąd zapisu XLSX');
          };
          const button = [...document.querySelectorAll('.export-preview button')].find(item => item.textContent === 'Potwierdź i pobierz XLSX');
          button.click();
        })()`,
        userGesture: true,
        returnByValue: true,
      }, sessionId);
      await waitFor('XLSX error alert shown', async () => (await cdp.send('Runtime.evaluate', {
        expression: `Boolean(document.querySelector('.report-export [role="alert"]')?.textContent.includes('Symulowany błąd zapisu XLSX'))`,
        returnByValue: true,
      }, sessionId)).result.value === true);
      assert.equal((await readdir(csvDirectory)).filter(name => name.endsWith('.xlsx')).length, 0);

      const xlsxDownload = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const button = [...document.querySelectorAll('.export-preview button')].find(item => item.textContent === 'Potwierdź i pobierz XLSX');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`,
        userGesture: true,
        returnByValue: true,
      }, sessionId).catch(error => {
        if (!/Execution context was destroyed/i.test(error.message)) throw error;
        return null;
      });
      if (xlsxDownload) assert.equal(xlsxDownload.result.value, true, 'XLSX confirmation disappeared before download');
      const xlsxFile = await waitFor('completed XLSX file', async () => (await readdir(csvDirectory)).find(name => name.endsWith('.xlsx')));
      const xlsxBytes = await readFile(join(csvDirectory, xlsxFile));
      assert.deepEqual([...xlsxBytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
      const xlsxParts = inspectZipStore(xlsxBytes);
      assert.ok(xlsxParts.has('xl/worksheets/sheet1.xml') && xlsxParts.has('xl/worksheets/sheet2.xml'));
      const xlsxSheet1 = xlsxParts.get('xl/worksheets/sheet1.xml');
      const xlsxSheet2 = xlsxParts.get('xl/worksheets/sheet2.xml');
      assert.ok(xlsxSheet1.includes(primaryClient) && xlsxSheet1.includes(primaryDescription));
      assert.ok(!xlsxSheet1.includes(secondClient) && !xlsxSheet1.includes(secondDescription));
      assert.ok(xlsxSheet1.includes(`<v>${seconds}</v>`));
      assert.ok(xlsxSheet2.includes(primaryClient) && xlsxSheet2.includes(`<v>${seconds}</v>`));
      const zipEntriesCheck = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[IO.Compression.ZipFile]::OpenRead(${JSON.stringify(join(csvDirectory, xlsxFile))}); try { ($z.Entries | ForEach-Object { $_.FullName }) -join ',' } finally { $z.Dispose() }`,
      ], { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim();
      assert.ok(zipEntriesCheck.includes('xl/worksheets/sheet1.xml') && zipEntriesCheck.includes('xl/workbook.xml'));
      console.log('First window: downloaded real XLSX matched Report Details and Windows ZIP reader');
      await cdp.send('Runtime.evaluate', {
        expression: `[...document.querySelectorAll('.view-switch button')].find(b => b.textContent.trim() === 'Timer')?.click()`,
        returnByValue: true,
      }, sessionId);
      await waitFor('timer view restored before idle-with-history capture', async () => (await cdp.send('Runtime.evaluate', {
        expression: `!document.querySelector('.timer-view')?.hidden`,
        returnByValue: true,
      }, sessionId)).result.value === true);
      await captureMainLayout(cdp, sessionId, 'idle-with-history');
      console.log(`CSV_DIAGNOSTIC phase=after-read protocol=${JSON.stringify(cdp.downloadEvents)} directory=${JSON.stringify(await csvSnapshot())}`);
    } else {
      const files = await readdir(csvDirectory);
      if (files.filter(name => name.endsWith('.csv')).length !== 1) {
        console.log(`CSV_DIAGNOSTIC phase=${phase}-unexpected directory=${JSON.stringify(files)} changes=${JSON.stringify(csvEvents)}`);
      }
      assert.equal(files.filter(name => name.endsWith('.csv')).length, 1);
    }
    if (phase === 'interrupt') {
      await verifyOccupiedShortcut(cdp, sessionId);
      await verifySecondLaunch(child, env);
    }
    if (phase === 'verify-recovery') {
      // History by day and the closed-report card fed by the shared all-clients read (package 2).
      await captureSection(cdp, sessionId, 'section.history', historyByDayReady, 'history-by-day');
      await captureSection(cdp, sessionId, '[aria-label="Raport czasu"]', reportCardReady, 'report-card');
      await verifyEntryMenu(cdp, sessionId);
    }
    if (phase === 'verify-recovery' || phase === 'draft-reopen') await verifyDraft(cdp, sessionId, phase, child);
    if (phase === 'draft-reopen') await verifyRestoreRetry(cdp, sessionId);
    if (phase === 'hotkey-restart') {
      await verifyAutostart(cdp, sessionId);
      await verifyShortcutAfterRestart(cdp, sessionId);
      await verifyDuplicateClientChoices(cdp, sessionId);
    }
    if (phase === 'calendar') await verifyCalendar(cdp, sessionId);
    if (phase === 'calendar-month') await verifyCalendarMonth(cdp, sessionId);
    if (phase === 'calendar-entry') await verifyCalendarEntry(cdp, sessionId);
    if (phase === 'calendar-drag') await verifyCalendarDrag(cdp, sessionId);
    if (phase === 'write-failure') pendingWriteFailure = await verifyWriteFailure(cdp, sessionId);
    if (phase === 'write-failure-reopen') await verifyDraftAfterWriteFailure(cdp, sessionId, pendingWriteFailure);
    if (phase === 'disk-full') await verifyDiskFull(cdp, sessionId, testDisk);
    if (phase === 'short-sleep') await verifyShortSleep(cdp, sessionId);
    if (phase === 'idle-reminders') await verifyIdleAndReminders(cdp, sessionId);
    if (phase === 'dev36-polish') await verifyDev36Polish(cdp, sessionId, interruptedDescription);
    if (phase === 'calendar-modes') await verifyCalendarModes(cdp, sessionId);
    if (phase === 'outside-decision') await verifyOutsideDecision(cdp, sessionId);
    if (phase === 'project-colours-internal') await verifyProjectColoursInternal(cdp, sessionId);
    if (phase === 'calendar-toggl-ux') await verifyCalendarTogglUx(cdp, sessionId);
    if (phase === 'history-search') await verifyHistorySearch(cdp, sessionId);
    return seconds;
  } finally {
    if (phase === 'initial') {
      console.log(`CSV_DIAGNOSTIC phase=before-exit protocol=${JSON.stringify(cdp?.downloadEvents ?? [])} directory=${JSON.stringify(await csvSnapshot())}`);
    }
    cdp?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
    if (phase === 'initial') {
      console.log(`CSV_DIAGNOSTIC phase=after-exit directory=${JSON.stringify(await csvSnapshot())} changes=${JSON.stringify(csvEvents)}`);
    }
    await assert.rejects(stat(normalDb), { code: 'ENOENT' });
  }
}

async function waitForWindowClosed(port) {
  await waitFor('previous WebView2 instance stopped', async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_000) });
      const pages = await response.json();
      return Array.isArray(pages) && pages.every(page => page.type !== 'page');
    } catch (error) {
      return error.cause?.code === 'ECONNREFUSED';
    }
  });
}

function readInterruptedTimer() {
  const db = openTestDb({ readOnly: true });
  try {
    const active = db.prepare(`SELECT e.id, e.started_at, e.duration_seconds, e.manually_resolved, d.description
      FROM time_entries e JOIN entry_descriptions d ON d.entry_id=e.id WHERE e.ended_at IS NULL`).all();
    assert.equal(active.length, 1);
    assert.equal(active[0].description, interruptedDescription);
    assert.equal(active[0].duration_seconds, null);
    assert.equal(active[0].manually_resolved, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM time_entries').get().count, 3);
    return active[0];
  } finally {
    db.close();
  }
}

function registry(action, extra = []) {
  const key = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
  return execFileSync('reg.exe', [action, key, '/v', 'tracker-master.exe', ...extra], { stdio: 'pipe', windowsHide: true });
}

let existingPolicy = false;
try {
  registry('query');
  existingPolicy = true;
} catch (error) {
  if (error.status !== 1) throw error;
}
assert.equal(existingPolicy, false, 'Expected a fresh runner without a TrackerMaster WebView2 policy');
const port = await availablePort();
// Elevated WebView2 hosts ignore the environment variable for additional browser arguments.
registry('add', ['/t', 'REG_SZ', '/d', `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`, '/f']);
let seconds, interrupted, recovery, pendingWriteFailure;
// The history built by the phases above, checked before PTT-36 adds its own synthetic entries.
function assertBaselineHistory() {
  const db = openTestDb({ readOnly: true });
  try {
    const rows = db.prepare(`SELECT c.name AS client, p.name AS project, e.duration_seconds AS duration,
      t.name AS task, e.id, e.started_at, e.ended_at, e.manually_resolved FROM time_entries e JOIN projects p ON p.id=e.project_id
      JOIN clients c ON c.id=p.client_id LEFT JOIN tasks t ON t.id=e.task_id ORDER BY e.id`).all();
    assert.deepEqual(rows.map(row => row.client), [primaryClient, secondClient, secondClient, secondClient, primaryClient]);
    assert.deepEqual(rows.map(row => row.task), [task, null, null, null, null]);
    assert.ok(rows.every(row => row.project === project));
    assert.ok(rows.slice(0, 2).every(row => row.duration >= 5 && row.manually_resolved === 0));
    assert.equal(rows[0].duration, seconds);
    assert.equal(rows[2].id, interrupted.id);
    assert.equal(rows[2].started_at, interrupted.started_at);
    assert.equal(rows[2].ended_at, recovery.end);
    assert.equal(rows[2].duration, recovery.duration);
    assert.equal(rows[2].manually_resolved, 1);
    assert.ok(rows[3].ended_at && rows[3].duration >= 5 && rows[3].manually_resolved === 0);
    assert.ok(rows[4].ended_at && rows[4].duration >= 5 && rows[4].manually_resolved === 0);
  } finally {
    db.close();
  }
  console.log('PASS: two clients, project timers, History, isolated report and CSV, and explicit recovery of the original entry after a forced exit');
}
try {
  seconds = await runWindow(port, 'initial');
  await waitForWindowClosed(port);
  assert.equal(await runWindow(port, 'interrupt'), seconds);
  interrupted = readInterruptedTimer();
  const start = Date.parse(interrupted.started_at);
  const end = Math.floor(start / 1000) * 1000 + 3_000;
  const duration = Math.floor((end - start) / 1000);
  recovery = {
    invalidEnd: new Date(end - 60_000).toISOString(),
    end: new Date(end).toISOString(),
    duration,
    displayDuration: `0:00:${String(duration).padStart(2, '0')}`,
  };
  console.log(`interrupt: retained open entry #${interrupted.id} without assigning a duration`);
  await waitForWindowClosed(port);
  await runWindow(port, 'recover', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'verify-recovery', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'draft-reopen', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'hotkey-restart', recovery, ['--autostart']);
  assertBaselineHistory();
  // DEV-24: calendar week with fixed entries (separate client), before PTT-36 adds its own entries.
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar', recovery);
  // DEV-25: calendar month with fixed entries in October 2025 (separate client).
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar-month', recovery);
  // DEV-26: add and edit from the calendar (own client, fixed past week), also before PTT-36.
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar-entry', recovery);
  // DEV-38: moving and resizing blocks with the mouse and the keyboard (own client, fixed past week).
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar-drag', recovery);
  // PTT-36: T20 (Stop, Switch, correction with an unwritable database, then one retry) and
  // T26 (the unsaved correction survives a restart and is saved exactly once).
  await waitForWindowClosed(port);
  await runWindow(port, 'write-failure', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'write-failure-reopen', recovery);
  // PTT-36 / T27: Stop, Switch and correction with the database volume full, then one retry.
  await waitForWindowClosed(port);
  testDisk = await mountTestDisk();
  try {
    await moveProfileToDisk(testDisk);
    await runWindow(port, 'disk-full', recovery);
  } finally {
    // runWindow has already ended the app process; the disk is released even after a failure.
    await waitForWindowClosed(port).catch(error => console.log(`T27 cleanup: ${error.message}`));
    await releaseTestDisk(testDisk);
  }
  // D4 short sleep (schema v14): last, after T27 restored the profile, so the entry counts asserted above are unaffected.
  await waitForWindowClosed(port);
  await runWindow(port, 'short-sleep', recovery);
  // DEV-39: idle detection & attention settings / mixed idle+sleep reconciliation / stop_timer_at_idle_start.
  await waitForWindowClosed(port);
  await runWindow(port, 'idle-reminders', recovery);
  // DEV-41: history search after all baseline/short-sleep assertions (seeds 10k entries at the end).
  await waitForWindowClosed(port);
  await runWindow(port, 'history-search', recovery);
  // DEV-36 (PR #87): last, after history-search; its 10k entries (2025-01-01..2026-02-21) would overlap the
  // manual DEV-41 entries on 2026-02-10/11 if they were seeded first.
  await waitForWindowClosed(port);
  await runWindow(port, 'dev36-polish', recovery);
  // DEV-37 (PR #83): optional 1-day and 5-day calendar modes, last. Its own client and entries in April 2026
  // (outside the 10k ranges of history-search and dev36-polish), and its timer is stopped at the end.
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar-modes', recovery);
  // Review of #101 (N1): a period decision sent from the mini timer reaches the main window's calendar. Last: its own
  // client, a completed entry in May 2026 (outside the earlier phases' ranges) and a timer it stops at the end.
  await waitForWindowClosed(port);
  await runWindow(port, 'outside-decision', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'project-colours-internal', recovery);
  await waitForWindowClosed(port);
  await runWindow(port, 'calendar-toggl-ux', recovery);
} finally {
  csvWatcher.close();
  registry('delete', ['/f']);
  try { execFileSync('reg.exe', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
  try { execFileSync('reg.exe', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', '/v', 'TrackerMasterTest', '/f'], { stdio: 'ignore', windowsHide: true }); } catch {}
}
console.log('PASS: PTT-36 write failures in the running app kept the timer and data intact, and one retry saved each change once');
