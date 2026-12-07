import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isWindows11, startBackdrop, startWindowTheme, windowThemeFor } from '../src/backdrop.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('phase 5d: Mica turns on only when WebView2 reports Windows 11', async () => {
  assert.equal(isWindows11('Windows', '15.0.0'), true);
  assert.equal(isWindows11('Windows', '13.0.0'), true);
  for (const [platform, version] of [['Windows', '10.0.0'], ['Windows', '0.3.0'], ['Windows', ''], ['Windows', undefined], ['Linux', '15.0.0'], [undefined, '15.0.0'], ['Windows', 'x']] as const)
    assert.equal(isWindows11(platform, version), false, `${platform} ${version}`);
  const root = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  const nav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgentData: { getHighEntropyValues: async () => ({ platform: 'Windows', platformVersion: '15.0.0' }) } } });
  try {
    await startBackdrop('widget', root);
    assert.equal(root.dataset.backdrop, undefined, 'the widget window stays opaque');
    await startBackdrop('main', root);
    assert.equal(root.dataset.backdrop, 'mica');
    const failing = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgentData: { getHighEntropyValues: async () => { throw new Error('blocked'); } } } });
    await startBackdrop('main', failing);
    assert.equal(failing.dataset.backdrop, undefined, 'any doubt keeps the window opaque');
  } finally { Object.defineProperty(globalThis, 'navigator', { configurable: true, value: nav }); }
});

test('phase 5d: the main window uses the native title bar with Mica; the product name and the widget stay as they are', () => {
  const config = JSON.parse(read('src-tauri/tauri.conf.json'));
  const [window] = config.app.windows;
  assert.equal(window.title, 'TrackerMaster');
  assert.equal(window.decorations, undefined, 'native title bar (decorations default to on)');
  assert.equal(window.transparent, true);
  assert.deepEqual(window.windowEffects, { effects: ['mica'] });
  assert.equal(config.productName, 'Personal Time Tracker', 'package and executable names are not part of this change');
  for (const script of ['tests/windows-window.ps1', 'packaging/msix/Test-TestMsixLifecycle.ps1'])
    assert.ok(read(script).includes("MainWindowTitle -eq 'TrackerMaster'"), `${script} finds the renamed window`);
});

const hex = (value: string) => [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map(c => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: number[], b: number[]) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('phase 5d: translucent only behind the sidebar, and its text keeps WCAG AA even over a white Mica', () => {
  const css = read('src/app.css');
  const rules = css.split('\n').filter(line => line.includes("[data-backdrop='mica']"));
  assert.ok(rules.length >= 3);
  assert.ok(rules.every(line => /body|\.app-workspace|\.sidebar/.test(line)), 'cards, lists and dialogs stay opaque');
  const share = Number(/color-mix\(in srgb, var\(--side-bg\) (\d+)%, transparent\)/.exec(css)?.[1]);
  assert.ok(share >= 90, `sidebar keeps ${share}% of its colour`);
  const root = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')));
  const dark = css.slice(css.indexOf(":root[data-theme='dark']"), css.indexOf('}', css.indexOf(":root[data-theme='dark']")));
  const token = (block: string, name: string) => /#[0-9a-f]{6}/i.exec(block.slice(block.indexOf(`${name}:`)))?.[0] ?? '';
  const sides = [
    { bg: token(root, '--tm-midnight'), text: token(root, '--side-text'), muted: token(root, '--side-muted') },
    { bg: token(dark, '--side-bg'), text: token(root, '--side-text'), muted: token(dark, '--side-muted') },
  ];
  for (const side of sides) {
    const blended = hex(side.bg).map(c => c * share / 100 + 255 * (1 - share / 100));
    for (const text of [side.text, side.muted]) assert.ok(contrast(hex(text), blended) >= 4.5, `${text} on ${side.bg} over white: ${contrast(hex(text), blended).toFixed(2)}`);
  }
});

test('review of #130: the title bar and Mica tint follow the theme chosen in the app, only in the main window', () => {
  assert.equal(windowThemeFor('system'), null, 'system hands the theme back to Windows');
  assert.equal(windowThemeFor('dark'), 'dark');
  assert.equal(windowThemeFor('light'), 'light');
  const listeners = new Map<string, ((event: { key?: string }) => void)[]>();
  const store = new Map<string, string>([['trackermaster.theme', 'dark']]);
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: { getItem: (key: string) => store.get(key) ?? null },
    addEventListener: (name: string, fn: (event: { key?: string }) => void) => listeners.set(name, [...(listeners.get(name) ?? []), fn]),
  };
  try {
    const calls: (string | null)[] = [];
    startWindowTheme('widget', async theme => { calls.push(theme); });
    assert.deepEqual(calls, [], 'the mini timer keeps its own window');
    startWindowTheme('main', async theme => { calls.push(theme); });
    assert.deepEqual(calls, ['dark']);
    store.set('trackermaster.theme', 'system');
    for (const fn of listeners.get('tm-theme-change') ?? []) fn({});
    assert.deepEqual(calls, ['dark', null], 'a change in Settings reaches the window');
    store.set('trackermaster.theme', 'light');
    for (const fn of listeners.get('storage') ?? []) fn({ key: 'inna' });
    assert.equal(calls.length, 2, 'other keys are ignored');
    for (const fn of listeners.get('storage') ?? []) fn({ key: 'trackermaster.theme' });
    assert.deepEqual(calls, ['dark', null, 'light']);
    assert.doesNotThrow(() => startWindowTheme('main', () => { throw new Error('refused'); }), 'a refused call changes nothing else');
  } finally { (globalThis as { window?: unknown }).window = previous; }
  const capability = JSON.parse(read('src-tauri/capabilities/window-theme.json'));
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.permissions, ['core:window:allow-set-theme'], 'one narrow permission');
  assert.ok(read('src/main.tsx').includes('startWindowTheme(label, theme => getCurrentWindow().setTheme(theme));'));
  const css = read('src/app.css');
  assert.ok(css.includes(":root[data-backdrop='mica'] .app-shell:not(.app-workspace) { background: var(--color-bg); }"), 'a page without the sidebar stays opaque');
});
