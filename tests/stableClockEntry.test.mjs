import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// N1 flake (PR #111, run 47619272031; also run 47563168028): while a timer ran, the week view rebuilt the overlap
// candidates of the whole report (20 000 entries in the E2E database, 1.3–2 s each) on every one-second render, because
// App passes a new `snapshotActive` object in every render. The main window's thread stayed busy, its 2.5 s snapshot
// reads came back late and each was dropped as older than the next one, so the calendar never showed the new timer.
// The real useStableClockEntry hook runs here with a deterministic useMemo (tests/support/fakeReactHooks.mjs); the
// wiring test below checks that the calendar views use it the way this test drives it. No timing is measured.
const fakeReact = new URL('./support/fakeReactHooks.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react' && context.parentURL?.endsWith('/src/useStableClockEntry.ts')) return { url: fakeReact, shortCircuit: true };
    return next(specifier, context);
  },
});
const { render, unmount, useMemo } = await import(fakeReact);
const { clockEntryKey, useStableClockEntry } = await import('../src/useStableClockEntry.ts');
const { otherEntries } = await import('../src/calendarEntry.ts');

// App.tsx builds this object literal in every render (the clock renders every second while a timer runs).
const snapshotActive = (patch = {}) => ({ id: 20062, project_id: 10, task_id: null, started_at: '2026-12-06T06:59:25.123Z',
  description: 'N1 aktywny pomiar', billable: false, recovered: false, uncertain: false, idle: false, ...patch });

test('the running entry keeps one identity while App renders a new object with the same content every second', () => {
  try {
    const first = render(() => useStableClockEntry(snapshotActive()));
    for (let tick = 1; tick <= 60; tick++) assert.equal(render(() => useStableClockEntry(snapshotActive())), first, `tick ${tick}`);
    // Any change of what the calendar reads gives the new content at once.
    const changes = { id: 20063, project_id: 11, task_id: 5, started_at: '2026-12-06T07:00:00.000Z', description: 'inny', billable: true,
      recovered: true, uncertain: true, idle: true };
    let previous = first;
    for (const [field, value] of Object.entries(changes)) {
      const next = render(() => useStableClockEntry({ ...previous, [field]: value }));
      assert.notEqual(next, previous, `${field} changed`);
      assert.equal(next[field], value);
      previous = next;
    }
    assert.equal(render(() => useStableClockEntry(null)), null);
    assert.equal(render(() => useStableClockEntry(null)), null);
  } finally { unmount(); }
});

test('the key covers every field of the running entry and treats missing flags as false', () => {
  const base = snapshotActive();
  assert.equal(clockEntryKey(null), '');
  assert.equal(clockEntryKey({ ...base }), clockEntryKey(base));
  const { recovered: _r, uncertain: _u, idle: _i, ...withoutFlags } = base;
  assert.equal(clockEntryKey(withoutFlags), clockEntryKey(base));
  for (const [field, value] of Object.entries({ id: 1, project_id: 2, task_id: 3, started_at: 'x', description: 'y', billable: true, recovered: true, uncertain: true, idle: true })) {
    assert.notEqual(clockEntryKey({ ...base, [field]: value }), clockEntryKey(base), field);
  }
  // A separator in the description cannot make two different entries equal.
  assert.notEqual(clockEntryKey({ ...base, description: 'a","b' }), clockEntryKey({ ...base, description: 'a', billable: 'b' }));
});

test('one minute of a running timer: the 20 000-entry overlap list is built once and makes no label (60 times before the fix)', () => {
  const entries = Array.from({ length: 20_000 }, (_, index) => ({ id: index + 1,
    started_at: new Date(Date.UTC(2020, 0, 1, 8) + index * 3_600_000).toISOString(),
    ended_at: new Date(Date.UTC(2020, 0, 1, 8, 30) + index * 3_600_000).toISOString() }));
  const data = { entries, active: null, time_zone: 'Europe/Warsaw' };
  const zone = 'Europe/Warsaw';
  // The memo of useCalendarMove and CalendarEntryDialog: useMemo(() => otherEntries(...), [data, active, zone]).
  const minute = stable => {
    let builds = 0, labels = 0;
    try {
      for (let tick = 0; tick < 60; tick++) {
        render(() => {
          const raw = snapshotActive();
          const active = stable ? useStableClockEntry(raw) : raw;
          return useMemo(() => { builds++; return otherEntries(data.entries, active ?? data.active, () => { labels++; return ''; }, () => { labels++; return ''; }); }, [data, active, zone]);
        });
      }
    } finally { unmount(); }
    return { builds, labels };
  };
  assert.deepEqual(minute(false), { builds: 60, labels: 0 }, 'a new object every second rebuilds the list every second (the flake)');
  assert.deepEqual(minute(true), { builds: 1, labels: 0 }, 'the stable entry builds it once');
});

test('wiring: the week and month views pass only the stable running entry on; the overlap lists are built by otherEntries', () => {
  const read = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
  const week = read('CalendarWeek.tsx');
  assert.match(week, /const active = useStableClockEntry\(snapshotActive\);/);
  assert.match(week, /calendarWeek\(\{[^}]*\bsnapshotActive: active,[^}]*\}\)/);
  assert.match(week, /useCalendarMove\(\{[^}]*\bnow, active, canvas/);
  assert.match(week, /<CalendarEntryDialog[^>]*\bactive=\{active\}/);
  assert.match(week, /\[savedCorrupt, report\.read, catalog, scope, billable, shownWeek, shownDay, span, now, active, snapshotFresh, resolved\.problem\]/);
  // The prop itself is read only by the hook (besides its type and the parameter list).
  const rest = week.replace('snapshotActive: CalendarClockEntry | null;', '').replace('now, snapshotActive, snapshotFresh,', '').replace('snapshotActive: active,', '');
  assert.deepEqual(rest.match(/\bsnapshotActive\b./g), ['snapshotActive)']);

  const month = read('CalendarMonth.tsx');
  assert.match(month, /const stableActive = useStableClockEntry\(snapshotActive\);/);
  assert.doesNotMatch(month, /activeKey/);

  for (const name of ['useCalendarMove.tsx', 'CalendarEntryDialog.tsx']) {
    const source = read(name);
    assert.match(source, /const others = useMemo\(\(\): OtherEntry\[\] => otherEntries\(/, `${name}: the list comes from otherEntries`);
    assert.match(source, /\), \[data, active, zone\]\);/, `${name}: rebuilt only when the data, the running entry or the zone change`);
  }
});
