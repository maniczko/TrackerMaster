import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { groupHistoryRows } from '../src/historyGroups.ts';

type E = {
  id: number; started_at: string; ended_at: string | null; project_id: number; task_id: number | null; description: string;
  billable: boolean; duration_seconds?: number | null; recovered?: boolean; uncertain?: boolean; has_sleep?: boolean; manually_resolved?: boolean;
  sleep_periods?: { decision: string }[];
};
const entry = (id: number, startHour: number, over: Partial<E> = {}): E => ({
  id, started_at: `2026-12-05T${String(startHour).padStart(2, '0')}:00:00.000Z`, ended_at: `2026-12-05T${String(startHour).padStart(2, '0')}:30:00.000Z`,
  project_id: 1, task_id: 7, description: 'Projekt graficzny — iteracja', billable: true, duration_seconds: 1800, ...over,
});
const row = (e: E, over: Record<string, unknown> = {}) => ({ entry: e, date: '2026-12-05', part: 'whole' as const, start: `${e.started_at.slice(11, 16)}`, end: `${e.ended_at?.slice(11, 16) ?? ''}`, seconds: e.duration_seconds ?? null, ...over });

test('identical neighbouring entries form one group whose total is exactly the sum of its rows', () => {
  // Newest first, as History shows a day.
  const rows = [row(entry(3, 13)), row(entry(2, 10)), row(entry(1, 8))];
  const items = groupHistoryRows(rows);
  assert.equal(items.length, 1);
  const group = items[0];
  assert.equal(group.kind, 'group');
  if (group.kind !== 'group') return;
  assert.equal(group.rows.length, 3, 'every entry keeps its own row inside the group');
  assert.equal(group.seconds, 5400);
  assert.equal(group.start, '08:00');
  assert.equal(group.end, '13:30');
  assert.equal(group.newest.id, 3, '"Wznów" continues the newest entry');
  assert.equal(group.key, '1', 'the key stays the oldest entry, so a newer identical entry does not close an open group');
});

test('the day total does not change: grouped and ungrouped seconds add up to the same number', () => {
  const rows = [row(entry(5, 15)), row(entry(4, 14)), row(entry(3, 13, { description: 'Inny opis' })), row(entry(2, 10)), row(entry(1, 8))];
  const items = groupHistoryRows(rows);
  const total = items.reduce((sum, item) => sum + (item.kind === 'group' ? item.seconds : item.row.seconds ?? 0), 0);
  assert.equal(total, rows.reduce((sum, r) => sum + (r.seconds ?? 0), 0));
  assert.deepEqual(items.map(item => item.kind === 'group' ? `g${item.rows.length}` : `r${item.row.entry.id}`), ['g2', 'r3', 'g2']);
  const shown = items.flatMap(item => item.kind === 'group' ? item.rows : [item.row]).map(r => r.entry.id);
  assert.deepEqual(shown, [5, 4, 3, 2, 1], 'no row is lost, duplicated or reordered');
});

test('only the same project, task, description and billing group; a single entry stays a plain row', () => {
  for (const change of [{ project_id: 2 }, { task_id: null }, { description: 'projekt graficzny — iteracja' }, { billable: false }]) {
    const items = groupHistoryRows([row(entry(2, 10, change)), row(entry(1, 8))]);
    assert.deepEqual(items.map(item => item.kind), ['row', 'row'], JSON.stringify(change));
  }
  assert.deepEqual(groupHistoryRows([row(entry(1, 8))]).map(item => item.kind), ['row']);
});

test('rows with anything to notice never hide in a group and break the run around them', () => {
  const flagged: [string, Partial<E>, Record<string, unknown>][] = [
    ['to verify', { duration_seconds: null }, {}],
    ['recovered', { recovered: true }, {}],
    ['uncertain', { uncertain: true }, {}],
    ['with sleep', { has_sleep: true }, {}],
    // The shape the backend really sends for a finished entry: periods, no has_sleep (review of #123).
    ['with a sleep period waiting for a decision', { sleep_periods: [{ decision: 'pending' }] }, {}],
    ['with a decided sleep period', { sleep_periods: [{ decision: 'excluded' }] }, {}],
    ['resolved by hand', { manually_resolved: true }, {}],
    ['crossing midnight', {}, { part: 'first' }],
    ['outside the report', {}, { seconds: null }],
  ];
  for (const [name, change, rowChange] of flagged) {
    const items = groupHistoryRows([row(entry(3, 13)), row(entry(2, 10, change), rowChange), row(entry(1, 8))]);
    assert.deepEqual(items.map(item => item.kind), ['row', 'row', 'row'], name);
  }
  const running = groupHistoryRows([row(entry(3, 13)), row(entry(2, 10)), row(entry(1, 8))], 3);
  assert.deepEqual(running.map(item => item.kind === 'group' ? `g${item.rows.length}` : `r${item.row.entry.id}`), ['r3', 'g2'], 'the running timer keeps its own row');
});

test('History renders groups only in the day view, keeps member rows in the page and edits only single entries', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.equal(app.split('groupHistoryRows(day.rows, data.active?.id)').length - 1, 1, 'grouped once: the day view, not search results');
  const header = app.slice(app.indexOf('const historyGroupRows'), app.indexOf('if (restoreDone)'));
  assert.ok(header.includes('aria-expanded={open}'));
  assert.ok(!header.includes('EntryMenu') && !header.includes('data-entry-id'), 'the group header carries no entry operations');
  assert.ok(header.includes('historyEntryRow(row.entry, row, { hidden: !open })'), 'a closed group hides its rows instead of dropping them');
  // Inline description: the existing compare-and-set command with the shown text as expected; time is not touched.
  // `expected` is the text shown when editing began, not the prop refreshed by polling while the user types; otherwise
  // Enter would overwrite a change made elsewhere in the meantime (review of #123).
  assert.ok(app.includes("onSave={(value, expected) => execute(() => invoke('set_entry_description', { entryId: Number(e.id), expected, description: value }), 'Opis został zapisany.')}"));
  assert.ok(!app.includes('expected: e.description'), 'the refreshed description is never the compare-and-set value');
  const inline = readFileSync(new URL('../src/HistoryDescription.tsx', import.meta.url), 'utf8');
  assert.ok(!/invoke\(/.test(inline), 'the inline editor writes only through the callback it is given');
  assert.ok(inline.includes("event.key === 'Enter'") && inline.includes("event.key === 'Escape'"));
  assert.ok(inline.includes('onSave(value, original.current)'), 'the save is checked against the text shown when editing began');
  assert.ok(inline.includes('original.current = description') && inline.split('original.current = description').length === 2, 'the shown text is captured only when the editor opens');
  assert.ok(inline.includes('description !== original.current'), 'a change made elsewhere while typing is announced');
});
