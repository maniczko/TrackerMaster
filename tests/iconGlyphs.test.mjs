import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

// Premium UI, phase 2 (owner decision no. 4): decorative icons are the own SVG set in src/icons.tsx, never Unicode
// glyphs, which render differently per font and Windows version. Arrows in readable text ("Klient → projekt",
// key names such as "↑ / ↓" in the shortcut list) are words, not icons, and stay.
const glyph = /[×←-⇿⋯⌀-⏿■-◿☀-➿⬀-⯿]/u;
const sources = readdirSync(new URL('../src/', import.meta.url)).filter(name => name.endsWith('.tsx'))
  .map(name => ({ name, text: readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8') }));
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

test('no aria-hidden element draws an icon with a Unicode glyph', () => {
  const found = [];
  for (const { name, text } of sources) {
    for (const match of text.matchAll(/aria-hidden="true"[^>]*>([^<]*)</g)) {
      if (glyph.test(match[1])) found.push(`${name}:${lineOf(text, match.index)} ${match[1].trim()}`);
    }
  }
  assert.deepEqual(found, [], 'use <Icon name=…> from src/icons.tsx');
});

test('no element holds a lone Unicode glyph as its whole content (an icon in disguise)', () => {
  const found = [];
  for (const { name, text } of sources) {
    for (const match of text.matchAll(/>\s*(\{\s*)?(['"]?)\s*(\S)\s*\2\s*\}?\s*</gu)) {
      if (glyph.test(match[3])) found.push(`${name}:${lineOf(text, match.index)} ${match[3]}`);
    }
    for (const match of text.matchAll(/\?\s*'\s*(\S)\s*'\s*:\s*'\s*(\S)\s*'/gu)) {
      if (glyph.test(match[1]) || glyph.test(match[2])) found.push(`${name}:${lineOf(text, match.index)} ${match[0]}`);
    }
  }
  assert.deepEqual(found, [], 'use <Icon name=…> from src/icons.tsx');
});

test('every icon a component asks for exists in the set', () => {
  const icons = readFileSync(new URL('../src/icons.tsx', import.meta.url), 'utf8');
  const names = new Set([...icons.matchAll(/^\s{2}(\w+): </gm)].map(match => match[1]));
  assert.ok(names.has('up') && names.has('down') && names.has('more'), 'the set must be parsed');
  const used = new Set();
  for (const { text } of sources) {
    for (const match of text.matchAll(/<Icon name=(?:"(\w+)"|\{([^}]*)\})/g)) {
      if (match[1]) used.add(match[1]);
      else for (const literal of match[2].matchAll(/'(\w+)'/g)) used.add(literal[1]);
    }
  }
  assert.ok(used.size > 0);
  assert.deepEqual([...used].filter(name => !names.has(name)), [], 'unknown icon names');
});

// Owner decision 06.12.2026 (concept A "Pierścień"): the sidebar shows the app mark, not a letter. The geometry is the
// app icon's 32 px+ master (src-tauri/icons/source/app-large.svg, PR #111): ring path and Teal Glint dot.
test('the sidebar shows the "Pierścień" mark of the app icon, not a letter', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const icons = readFileSync(new URL('../src/icons.tsx', import.meta.url), 'utf8');
  assert.match(app, /<div className="brand">\s*<BrandMark \/>/);
  assert.doesNotMatch(app, /className="brand-mark"[^>]*>\s*[A-Za-z]\s*</, 'no letter as the mark');
  const mark = icons.slice(icons.indexOf('export function BrandMark('));
  assert.ok(mark.includes('d="M24 11.5A12.5 12.5 0 1 1 11.5 24"') && mark.includes('stroke="#ffffff" strokeWidth="5"'), 'the white 3/4 ring of the master');
  assert.ok(mark.includes('cx="15.161" cy="15.161" r="3.6" fill="#1bb5b2"'), 'the Teal Glint dot of the master');
  assert.match(mark, /aria-hidden="true"/, 'decorative; the product name is text');
});
