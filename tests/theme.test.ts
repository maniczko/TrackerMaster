import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyTheme, parseThemePreference, readThemePreference, resolveTheme, THEME_KEY } from '../src/theme.ts';

test('the saved choice is read safely: anything unknown or unreadable means "system"', () => {
  assert.equal(parseThemePreference('dark'), 'dark');
  assert.equal(parseThemePreference('light'), 'light');
  assert.equal(parseThemePreference('system'), 'system');
  for (const value of [null, undefined, '', 'Dark', 'blue']) assert.equal(parseThemePreference(value), 'system');
  assert.equal(readThemePreference({ getItem: key => (key === THEME_KEY ? 'dark' : null) }), 'dark');
  assert.equal(readThemePreference({ getItem: () => { throw new Error('blocked'); } }), 'system');
  assert.equal(readThemePreference(null), 'system');
});

test('"system" follows Windows; an explicit choice wins over it', () => {
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  const root = { dataset: {} as DOMStringMap };
  applyTheme(root, 'dark');
  assert.equal(root.dataset.theme, 'dark');
});

test('the theme is set before the first render, for both windows, and offered in Settings', () => {
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  assert.ok(main.indexOf('startTheme();') > 0 && main.indexOf('startTheme();') < main.indexOf('createRoot('), 'before render, in the entry shared by the main window and the mini timer');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('<ThemeSettings />'));
  const settings = readFileSync(new URL('../src/ThemeSettings.tsx', import.meta.url), 'utf8');
  assert.ok(settings.includes('role="radiogroup"') && settings.includes('type="radio"'));
  assert.ok(!/invoke\(/.test(settings), 'a display preference only: nothing is written to the database');
});

test('review of #127: in High Contrast the chosen theme stays visible', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  const forced = css.slice(css.indexOf('@media (forced-colors: active) {'), css.indexOf('}', css.indexOf('.theme-choice[data-checked] { border: 2px solid Highlight; }')) + 1);
  assert.ok(forced.includes('.theme-choice[data-checked] { border: 2px solid Highlight; }'), 'inside the forced-colors block');
  assert.ok(!forced.slice(0, forced.indexOf('.theme-choice')).includes('@media (prefers'), 'not in another media block');
});
