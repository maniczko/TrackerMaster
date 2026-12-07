import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ERROR_LOG_KEY, ERROR_LOG_LIMIT, formatErrors, isBenignNotice, readErrors, recordError } from '../src/errorLog.ts';

const memory = () => { const map = new Map<string, string>(); return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, map }; };

test('TM-03: errors are kept locally, newest last, at most the limit', () => {
  const store = memory();
  for (let i = 0; i < ERROR_LOG_LIMIT + 5; i++) recordError(store, 'render', new Error(`e${i}`), 'main', undefined, new Date(Date.UTC(2026, 11, 6, 10, 0, i)));
  const records = readErrors(store);
  assert.equal(records.length, ERROR_LOG_LIMIT);
  assert.equal(records[0].message, 'Error: e5');
  assert.equal(records.at(-1)?.message, `Error: e${ERROR_LOG_LIMIT + 4}`);
  assert.equal(records.at(-1)?.window, 'main');
  assert.ok(formatErrors(records.slice(-1)).startsWith('[2026-12-06T10:00:24.000Z] main render: Error: e24'));
});

test('TM-03: recording never throws, also with a full, blocked or corrupt storage, and odd thrown values', () => {
  const full = { getItem: () => '[]', setItem: () => { throw new Error('QuotaExceededError'); } };
  assert.doesNotThrow(() => recordError(full, 'error', new Error('x'), 'main'));
  assert.doesNotThrow(() => recordError(null, 'rejection', 'tekst', 'widget'));
  const corrupt = memory(); corrupt.setItem(ERROR_LOG_KEY, '{nie json');
  assert.deepEqual(readErrors(corrupt), []);
  recordError(corrupt, 'error', { kod: 7 }, 'main');
  assert.equal(readErrors(corrupt)[0].message, '{"kod":7}');
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.doesNotThrow(() => recordError(corrupt, 'error', cyclic, 'main'));
  assert.ok(recordError(corrupt, 'error', 'x'.repeat(5000), 'main').message.length <= 2001, 'long texts are clipped');
});

test('TM-03: both windows render inside the boundary, which writes no data', () => {
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  assert.ok(main.includes('startErrorLog(label);'));
  assert.ok(main.includes("<ErrorBoundary windowLabel={label} compact={label === 'widget'} onClose={label === 'widget' ? () => invoke('close_widget') : undefined}>{label === 'widget' ? <Widget /> : <App />}</ErrorBoundary>"), 'both windows, exactly, inside the boundary');
  const boundary = readFileSync(new URL('../src/ErrorBoundary.tsx', import.meta.url), 'utf8');
  assert.ok(boundary.includes('componentDidCatch') && boundary.includes('getDerivedStateFromError'));
  assert.ok(!/invoke\(|@tauri-apps/.test(boundary), 'recovery touches no data');
  assert.ok(boundary.includes('role="alert"'));
  const log = readFileSync(new URL('../src/errorLog.ts', import.meta.url), 'utf8');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|invoke\(/.test(log), 'the trace stays on this computer');
});

test('review of #129: a thrown null still shows the screen; the mini timer gets one row with reload and close; notices are not errors', () => {
  const boundary = readFileSync(new URL('../src/ErrorBoundary.tsx', import.meta.url), 'utf8');
  assert.ok(boundary.includes('return { failed: true, message: describeError(error).message'), 'the screen depends on a flag, not on the thrown value');
  assert.ok(boundary.includes('if (!failed) return this.props.children;'));
  const compact = boundary.slice(boundary.indexOf('if (this.props.compact) return'), boundary.indexOf('return <main className="app-shell error-screen">'));
  assert.ok(compact.includes('onClick={this.reload}') && compact.includes('onClick={this.close}') && !compact.includes('<h1'), 'one row: reload and close, no tall card');
  assert.ok(boundary.includes("copy === 'failed'"), 'a refused copy is said, with the details opened');
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  assert.ok(main.includes("onClose={label === 'widget' ? () => invoke('close_widget') : undefined}"), 'only the existing close command, only for the mini timer');
  assert.equal(main.split('invoke(').length - 1, 1);
  const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  assert.ok(css.includes('.error-screen.error-screen-widget { display: flex;'));
  assert.equal(isBenignNotice('ResizeObserver loop completed with undelivered notifications.'), true);
  assert.equal(isBenignNotice('TypeError: x is undefined'), false);
  assert.equal(isBenignNotice(undefined), false);
});
