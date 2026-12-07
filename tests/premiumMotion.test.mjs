import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = ['app.css', 'calendar.css'].map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')).join('\n');
const tokens = Object.fromEntries([...css.matchAll(/--(motion-[a-z]+):\s*(\d+)ms/g)].map(([, name, ms]) => [name, Number(ms)]));

test('premium phase 4: every motion token is between 120 and 200 ms', () => {
  assert.ok(Object.keys(tokens).length >= 4, JSON.stringify(tokens));
  for (const [name, ms] of Object.entries(tokens)) assert.ok(ms >= 120 && ms <= 200, `${name}: ${ms} ms`);
});

test('transitions and animations use those tokens or a literal 120–200 ms', () => {
  const uses = [...css.matchAll(/(?:transition|animation)(?:-duration)?:\s*([^;}]+)/g)].map(match => match[1]);
  for (const value of uses) {
    if (/^none/.test(value.trim())) continue;
    for (const literal of value.matchAll(/(\d+)ms/g)) assert.ok(Number(literal[1]) >= 120 && Number(literal[1]) <= 200, value);
    for (const used of value.matchAll(/var\(--(motion-[a-z]+)\)/g)) assert.ok(used[1] in tokens, `unknown token in ${value}`);
  }
});

test('entry animations only fade, so nothing moves under the pointer, and reduced motion switches everything off', () => {
  const fade = /@keyframes tm-fade-in \{([^}]*\}[^}]*)\}/.exec(css)?.[1] ?? '';
  assert.ok(fade.includes('opacity') && !fade.includes('transform'), fade);
  assert.ok(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after, \*::backdrop \{ transition: none !important; animation: none !important; \}/.test(css), 'including the dialog backdrop fade (review of #126)');
});
