// Mini timer icons (owner decision no. 4, icon audit 06.12.2026): one drawing style with the premium icon set
// (24×24 grid, stroke 1.75, round caps and joins), shared glyphs identical to that set, a pin whose shape shows
// whether the widget is kept on top, and no text characters standing in for icons.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const panel = source('MiniTimerPanel.tsx');
const widget = source('Widget.tsx');

const block = /const timerIcons = \{([\s\S]*?)\n\};/.exec(panel)?.[1];
const glyphs = new Map([...(block ?? '').matchAll(/^\s+(\w+): (.+),\r?$/gm)].map(([, name, jsx]) => [name, jsx]));
const svg = /export function TimerIcon[\s\S]*?return (<svg[^>]*>)/.exec(panel)?.[1] ?? '';

test('TimerIcon draws on the premium grid: 24×24, stroke 1.75, round caps and joins, decorative', () => {
  assert.ok(block, 'timerIcons table not found in MiniTimerPanel.tsx');
  assert.match(svg, /viewBox="0 0 24 24"/);
  assert.match(svg, /strokeWidth="1\.75"/);
  assert.match(svg, /strokeLinecap="round"/);
  assert.match(svg, /strokeLinejoin="round"/);
  assert.match(svg, /aria-hidden="true"/);
  assert.match(svg, /focusable="false"/);
  assert.doesNotMatch(block, /strokeWidth=/, 'no glyph overrides the shared stroke');
});

test('the widget has every glyph it uses, including both pin states', () => {
  assert.deepEqual([...glyphs.keys()].sort(),
    ['check', 'close', 'collapse', 'expand', 'grip', 'pin', 'pinned', 'play', 'search', 'stop']);
  for (const [, name] of `${widget}\n${panel}`.matchAll(/TimerIcon name="(\w+)"/g)) assert.ok(glyphs.has(name), `missing glyph ${name}`);
});

// The same strings as in src/icons.tsx of the premium layout (1ca898d). When that file is on main, compare with it
// directly and move these glyphs there.
const premium = {
  play: '<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z"',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.5"',
  expand: '<path d="M6.5 9.5l5.5 5.5 5.5-5.5" />',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />',
  search: '<><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5" />',
};

test('shared glyphs keep the premium set geometry; play, stop and grip are filled shapes', () => {
  for (const [name, start] of Object.entries(premium)) assert.ok(glyphs.get(name).startsWith(start), `${name} differs from the premium set`);
  for (const name of ['play', 'stop']) assert.match(glyphs.get(name), /fill="currentColor" stroke="none"/, `${name} is filled`);
  assert.equal([...glyphs.get('grip').matchAll(/<circle cx="(9|15)" cy="(6|12|18)" r="1\.4" \/>/g)].length, 6, 'grip = six "more" dots');
  assert.match(glyphs.get('grip'), /^<g fill="currentColor" stroke="none">/);
  assert.equal(glyphs.get('collapse'), '<path d="M6.5 14.5L12 9l5.5 5.5" />', 'collapse mirrors the down chevron');
  // Filled play/stop without an outline need 20 px to keep their weight in the 44 px Start/Stop circle.
  assert.match(source('miniTimer.css'), /\.qp-toggle svg \{ width: 20px; height: 20px;/);
});

test('the pin shows its state by shape: outline when free, filled when kept on top', () => {
  assert.doesNotMatch(glyphs.get('pin'), /fill=/, 'free pin is an outline');
  assert.match(glyphs.get('pinned'), /fill="currentColor"/, 'pinned has a filled body');
  assert.match(widget, /aria-pressed=\{onTop\}[^\n]*<TimerIcon name=\{onTop \? 'pinned' : 'pin'\} \/>/);
});

test('no text characters stand in for icons in the widget', () => {
  // Comments may mention sizes such as 440×390; only code and visible text count.
  const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  for (const [file, text] of [['Widget.tsx', widget], ['MiniTimerPanel.tsx', panel]]) {
    // The ellipsis is punctuation in status texts ("Zapisywanie…"), not an icon, so it is not in the list.
    const found = [...withoutComments(text).matchAll(/[▶►▸▾▴■□⇄◷⋯×✕✖✓✔↑↓⌄⌃]/gu)].map(([char]) => char);
    assert.deepEqual(found, [], `${file} uses ${found.join(' ')} as icons`);
  }
});
