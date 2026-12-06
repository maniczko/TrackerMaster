import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('src/App.tsx');
const welcome = read('src/Welcome.tsx');

test('the welcome shows only on the first run, in place of the old warning, and above the timer', () => {
  assert.equal(app.split('<Welcome ').length - 1, 1);
  assert.ok(app.includes('{needsStructure && <Welcome '), 'shown only while there is no client yet');
  assert.ok(app.includes('const needsStructure = loaded && data.clients.length === 0;'), 'not shown before data is read');
  assert.ok(!app.includes('Aby rozpocząć pomiar, dodaj najpierw klienta i projekt'), 'the warning banner is gone');
  assert.ok(app.indexOf('<Welcome ') < app.indexOf('<section className="timer card"'));
});

test('the welcome writes nothing and creates no sample data (owner decision 7)', () => {
  assert.ok(!/invoke\(|@tauri-apps/.test(welcome), 'no backend call from the welcome');
  assert.ok(!/przykład|sample|demo/i.test(welcome.replace(/\/\*[\s\S]*?\*\//g, '')), 'no sample project in the code (the comment may say so)');
  const handler = app.slice(app.indexOf('const openRestore'), app.indexOf('useEffect(', app.indexOf('const openRestore')));
  assert.ok(!handler.includes('invoke('), 'restore only opens the existing checked form');
  assert.ok(app.includes('<details id="restore-backup"><summary>Przywróć kopię</summary>'));
});

test('the welcome is accessible: one heading names the section, the art is hidden from assistive technology', () => {
  assert.ok(welcome.includes('aria-labelledby="welcome-title"') && welcome.includes('<h1 id="welcome-title">'));
  assert.ok(welcome.includes('aria-hidden="true"'));
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(welcome), 'colours come from theme tokens, so the dark theme applies');
});
