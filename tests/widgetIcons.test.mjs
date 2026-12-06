// Mini timer icons (owner decision no. 4, icon audit 06.12.2026): one drawing style with the premium icon set
// (24×24 grid, stroke 1.75, round caps and joins), shared glyphs identical to that set, a pin whose shape shows
// whether the widget is kept on top, and no text characters standing in for icons.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const sourceUrl = (path) => new URL(`../src/${path}`, import.meta.url);
const source = (path) => readFileSync(sourceUrl(path), 'utf8');
const panel = source('MiniTimerPanel.tsx');
const widget = source('Widget.tsx');
// Rendered inside the expanded widget (compact), so it counts as widget UI too.
const banner = source('AttentionBanner.tsx');

const block = /const timerIcons = \{([\s\S]*?)\n\};/.exec(panel)?.[1];
const glyphs = new Map([...(block ?? '').matchAll(/^\s+(\w+): (.+),\r?$/gm)].map(([, name, jsx]) => [name, jsx]));
const svg = /export function TimerIcon[\s\S]*?return (<svg[^>]*>)/.exec(panel)?.[1] ?? '';

test('TimerIcon draws on the premium grid: 24×24, stroke 1.75, round caps and joins, decorative', () => {
  assert.ok(block, 'timerIcons table not found in MiniTimerPanel.tsx (one glyph per line)');
  assert.match(svg, /viewBox="0 0 24 24"/);
  assert.match(svg, /strokeWidth="1\.75"/);
  assert.match(svg, /strokeLinecap="round"/);
  assert.match(svg, /strokeLinejoin="round"/);
  assert.match(svg, /aria-hidden="true"/);
  assert.match(svg, /focusable="false"/);
  assert.doesNotMatch(block, /strokeWidth=/, 'no glyph overrides the shared stroke');
});

test('every glyph name the widget passes to TimerIcon exists, literal or chosen by a condition', () => {
  assert.deepEqual([...glyphs.keys()].sort(),
    ['check', 'close', 'collapse', 'expand', 'grip', 'pin', 'pinned', 'play', 'search', 'stop']);
  // name="pin" and name={onTop ? 'pinned' : 'pin'}; TypeScript (TimerIconName) checks any other expression.
  const used = [];
  for (const [, literal, expression] of `${widget}\n${panel}`.matchAll(/<TimerIcon\b[^>]*?\bname=(?:"(\w+)"|\{([^}]*)\})/g)) {
    if (literal) used.push(literal);
    else used.push(...[...expression.matchAll(/'(\w+)'/g)].map(([, name]) => name));
  }
  assert.ok(used.length >= 10, `expected the widget's icon uses, found ${used.length}`);
  for (const name of used) assert.ok(glyphs.has(name), `missing glyph ${name}`);
  for (const name of ['pin', 'pinned', 'play', 'stop', 'expand', 'collapse']) assert.ok(used.includes(name), `${name} is used`);
});

// Shared glyphs must stay identical to the premium set. While src/icons.tsx is not in this branch (it comes with the
// premium layout, 1ca898d), the test compares with a copy of its strings; once the file is there, it reads the file,
// so a later change to the premium set cannot drift away from the widget unnoticed.
const premiumCopy = {
  play: '<path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" />',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2.5" />',
  down: '<path d="M6.5 9.5l5.5 5.5 5.5-5.5" />',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />',
  search: '<><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5" />',
};
const premiumFile = existsSync(sourceUrl('icons.tsx')) ? source('icons.tsx') : null;
const premiumGlyph = (name) => {
  if (!premiumFile) return premiumCopy[name];
  const line = new RegExp(`^\\s+${name}: (.+),\\r?$`, 'm').exec(premiumFile)?.[1];
  assert.ok(line, `src/icons.tsx has no "${name}" glyph`);
  return line;
};
// Fill and stroke are set per glyph here and on the <svg> in Icon; the geometry is what must match.
const geometry = (jsx) => jsx.replace(/\s(fill|stroke)="[^"]*"/g, '');

test(`shared glyphs keep the premium set geometry (${premiumFile ? 'src/icons.tsx' : 'copy of src/icons.tsx @ 1ca898d'})`, () => {
  for (const [widgetName, premiumName] of [['play', 'play'], ['stop', 'stop'], ['expand', 'down'], ['close', 'x'], ['search', 'search'], ['check', 'check']]) {
    assert.equal(geometry(glyphs.get(widgetName)), geometry(premiumGlyph(premiumName)), `${widgetName} differs from the premium "${premiumName}"`);
  }
  for (const name of ['play', 'stop']) assert.match(glyphs.get(name), /fill="currentColor" stroke="none"/, `${name} is filled`);
  assert.equal([...glyphs.get('grip').matchAll(/<circle cx="(9|15)" cy="(6|12|18)" r="1\.4" \/>/g)].length, 6, 'grip = six dots like "more"');
  assert.match(glyphs.get('grip'), /^<g fill="currentColor" stroke="none">/);
  assert.equal(glyphs.get('collapse'), '<path d="M6.5 14.5L12 9l5.5 5.5" />', 'collapse mirrors the down chevron');
  // Filled play/stop without an outline need 20 px to keep their weight in the 44 px Start/Stop circle.
  assert.match(source('miniTimer.css'), /\.qp-toggle svg \{ width: 20px; height: 20px;/);
});

test('the pin shows its state by shape: outline when free, filled when kept on top, same silhouette', () => {
  assert.doesNotMatch(glyphs.get('pin'), /fill=/, 'free pin is an outline');
  assert.match(glyphs.get('pinned'), /fill="currentColor"/, 'pinned has a filled body');
  // The filled body keeps the shared 1.75 stroke, so its outer edge is the outline pin's outer edge; without the
  // stroke it would shrink by half a stroke on every side and the pin would jump when toggled.
  assert.doesNotMatch(glyphs.get('pinned'), /stroke="none"/, 'pinned body keeps the outline stroke');
  assert.ok(glyphs.get('pin').includes('M9.75 3.75v5l-3 3.75h10.5l-3-3.75v-5'), 'free pin body');
  assert.ok(glyphs.get('pinned').includes('M9.75 3.75h4.5v5l3 3.75H6.75l3-3.75z'), 'pinned body = the same outline, closed and filled');
  assert.match(widget, /aria-pressed=\{onTop\}[^\n]*<TimerIcon name=\{onTop \? 'pinned' : 'pin'\} \/>/);
});

/** Removes // and /* *\/ comments (also JSX {/* *\/}) outside string literals, so "440×390" in a comment is ignored. */
function withoutComments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      out += char;
      if (char === '\\') { out += next ?? ''; i += 1; } else if (char === quote) quote = null;
    } else if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      if (char === '"' || char === "'" || char === '`') quote = char;
      out += char;
    }
  }
  return out;
}

// Symbols that read as icons: arrows, technical and geometric symbols, dingbats, other symbol blocks, emoji, ×.
// Typography (· … – — „ ”) is text, not an icon, and stays allowed.
const ICON_LIKE = /[×←-⇿⌀-⏿─-➿⤀-⥿⬀-⯿\u{1f300}-\u{1faff}]|\p{Extended_Pictographic}/gu;

test('comment stripping keeps code and strings', () => {
  const stripped = withoutComments(widget);
  assert.match(stripped, /aria-label="Zamknij mini timer"/);
  assert.match(stripped, /title="Zamknij mini timer \(pomiar trwa dalej\)"/);
  assert.doesNotMatch(stripped, /Two rows fill the space/);
  assert.equal(withoutComments('a = "x // y"; // note ×\nb'), 'a = "x // y"; \nb');
});

test('no text characters stand in for icons in the widget', () => {
  for (const [file, text] of [['Widget.tsx', widget], ['MiniTimerPanel.tsx', panel], ['AttentionBanner.tsx', banner]]) {
    const found = [...withoutComments(text).matchAll(ICON_LIKE)].map(([char]) => `${char} (U+${char.codePointAt(0).toString(16).toUpperCase()})`);
    assert.deepEqual(found, [], `${file} uses ${found.join(', ')} as icons`);
  }
});
