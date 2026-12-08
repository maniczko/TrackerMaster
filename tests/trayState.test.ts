import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { trayState } from '../src/trayState.ts';

// Owner decision 06.12.2026 (concept A "Pierścień"): the notification-area icon shows idle, running or attention.
const base = { loaded: true, active: null, pendingPeriods: 0, idlePrompt: false };

test('the tray state follows the timer, and anything that needs the user wins over running', () => {
  assert.equal(trayState(base), 'idle');
  assert.equal(trayState({ ...base, active: {} }), 'running');
  assert.equal(trayState({ ...base, active: { recovered: true } }), 'attention', 'a recovered timer needs its end time');
  assert.equal(trayState({ ...base, active: { uncertain: true } }), 'attention', 'an uncertain timer needs verification');
  assert.equal(trayState({ ...base, active: {}, pendingPeriods: 1 }), 'attention', 'a sleep or idle period to resolve');
  assert.equal(trayState({ ...base, pendingPeriods: 2 }), 'attention', 'also without a running timer');
  assert.equal(trayState({ ...base, active: {}, idlePrompt: true }), 'attention', 'an open idle prompt');
  assert.equal(trayState({ ...base, active: {}, loaded: false }), 'attention', 'data that is not current is never shown as fine');
});

test('the main window reports the state from the facts it shows, after the first read, and a failure stays silent', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/trayState.ts', import.meta.url), 'utf8');
  assert.equal(app.match(/useTrayState\(/g)?.length, 1);
  assert.match(app, /useTrayState\(\{ loaded, active: data\.active, pendingPeriods: sleep\.items\.length, idlePrompt: openIdleStartedMs !== null \}\);/);
  assert.match(hook, /const state = seenData\.current \? trayState\(input\) : null;/, 'no "attention" flash while start-up data loads');
  assert.match(hook, /invoke\('set_tray_state', \{ state \}\)\.catch\(\(\) => \{\}\)/, 'the icon never disturbs the app');
  const mock = readFileSync(new URL('../preview/mockCore.ts', import.meta.url), 'utf8');
  assert.match(mock, /'set_tray_state'\]\);/, 'the UI preview accepts the report as a harmless no-op');
});

test('the backend registers the command and ships every drawn variant (3 states × 2 taskbars × 4 sizes)', () => {
  const main = readFileSync(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8');
  const rust = readFileSync(new URL('../src-tauri/src/tray_state.rs', import.meta.url), 'utf8');
  assert.match(main, /^mod tray_state;/m);
  assert.match(main, /tray_state::set_tray_state\]\)/);
  assert.match(main, /app\.manage\(tray_state::TrayShown::default\(\)\);/);
  assert.match(main, /TrayIconBuilder::with_id\(tray_state::TRAY_ID\)/);
  assert.match(rust, /SystemUsesLightTheme/, 'the variant follows the taskbar theme, not the app theme');
  const folder = new URL('../src-tauri/icons/tray/', import.meta.url);
  const files = readdirSync(folder).filter(name => name.endsWith('.rgba')).sort();
  const expected = [];
  for (const state of ['attention', 'idle', 'running']) for (const theme of ['dark', 'light']) for (const size of [16, 20, 24, 32]) {
    expected.push(`${state}-${theme}-${size}.rgba`);
    assert.equal(statSync(new URL(`${state}-${theme}-${size}.rgba`, folder)).size, size * size * 4, `${state}-${theme}-${size}: raw RGBA`);
    assert.ok(rust.includes(`glyph!("${state}", "${theme}", "${size}")`), `${state}-${theme}-${size} is embedded`);
  }
  assert.deepEqual(files, expected.sort());
});
