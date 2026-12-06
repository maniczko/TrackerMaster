import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultEnd, formProblem, keyboardRange, minuteAt, otherEntries, overlapping, slotStart, wallInstant, wallValue } from '../src/calendarEntry.ts';
import type { FormInput } from '../src/calendarEntry.ts';
import { draftRange } from '../src/entryDraft.ts';
import { reportByDay } from '../src/reportTime.ts';
import { makeReportView } from '../src/reportView.ts';
import type { ActiveReportEntry } from '../src/reportView.ts';
import { calendarWeek } from '../src/calendarModel.ts';
import { allReportClients } from '../src/reportScope.ts';

// DEV-26 (calendar package B). Synthetic data only; the reporting zone is Europe/Warsaw.
const zone = 'Europe/Warsaw';
const at = (iso: string) => Date.parse(iso);
const nowMs = at('2026-11-23T12:00:00Z');
const base = (patch: Partial<FormInput> = {}): FormInput => ({
  start: '2026-11-20T09:00:00', end: '2026-11-20T09:30:00', description: '', zone, nowMs,
  entryId: null, needsProject: true, projectId: 7, others: [], ...patch,
});

test('a click on an empty slot starts on the quarter-hour at or before it and ends 30 minutes later', () => {
  assert.equal(slotStart('2026-11-20', 9 * 60 + 14.9), '2026-11-20T09:00:00');
  assert.equal(slotStart('2026-11-20', 9 * 60 + 15), '2026-11-20T09:15:00');
  assert.equal(slotStart('2026-11-20', 0), '2026-11-20T00:00:00');
  assert.equal(slotStart('2026-11-20', 1439.9), '2026-11-20T23:45:00');
  assert.equal(slotStart('2026-11-20', -3), '2026-11-20T00:00:00');
  assert.equal(defaultEnd('2026-11-20T09:15:00', zone), '2026-11-20T09:45:00');
  // 40 px per hour: 9:20 is 373.3 px into a 960 px column.
  assert.equal(slotStart('2026-11-20', minuteAt(9 * 40 + 13.3, 960)!), '2026-11-20T09:15:00');
  assert.equal(minuteAt(-1, 960), null);
  assert.equal(minuteAt(960, 960), null);
  assert.equal(minuteAt(10, 0), null);
});

test('midnight: a slot at 23:45 ends at 00:15 of the next day and is one 30-minute entry', () => {
  const start = slotStart('2026-11-20', 23 * 60 + 50);
  const end = defaultEnd(start, zone);
  assert.deepEqual([start, end], ['2026-11-20T23:45:00', '2026-11-21T00:15:00']);
  assert.equal(formProblem(base({ start, end })), null);
  assert.deepEqual(draftRange({ start, end, description: '', inputTimeZone: zone }),
    { startedAt: '2026-11-20T22:45:00Z', endedAt: '2026-11-20T23:15:00Z' });
});

test('DST 29.03.2026: 02:00–03:00 does not exist; the form names it and the default end counts real time', () => {
  for (const minute of [120, 135, 165]) {
    const start = slotStart('2026-03-29', minute);
    assert.deepEqual(wallInstant(start, zone), { problem: 'nonexistent' });
    const problem = formProblem(base({ start, end: '2026-03-29T03:30:00' }));
    assert.equal(problem?.field, 'start');
    assert.match(problem!.message, /^Rozpoczęcie: godzina 02:\d\d w dniu 29\.03\.2026 nie istnieje \(zmiana czasu na letni\)/);
  }
  // 01:45 CET + 30 min = 03:15 CEST (30 minutes of work, not 1 h 30 min).
  assert.equal(defaultEnd('2026-03-29T01:45:00', zone), '2026-03-29T03:15:00');
  assert.equal(formProblem(base({ start: '2026-03-29T01:45:00', end: '2026-03-29T03:15:00' })), null);
  assert.deepEqual(draftRange({ start: '2026-03-29T01:45:00', end: '2026-03-29T03:15:00', description: '', inputTimeZone: zone }),
    { startedAt: '2026-03-29T00:45:00Z', endedAt: '2026-03-29T01:15:00Z' });
  assert.match(formProblem(base({ start: '2026-03-29T01:30:00', end: '2026-03-29T02:30:00' }))!.message, /^Zakończenie: godzina 02:30 .* nie istnieje/);
});

test('DST 25.10.2026: 02:00–03:00 happens twice; the form refuses to guess which one', () => {
  assert.deepEqual(wallInstant('2026-10-25T02:15:00', zone), { problem: 'ambiguous' });
  assert.deepEqual(wallInstant('2026-10-25T01:59:59', zone), { ms: at('2026-10-24T23:59:59Z') });
  assert.deepEqual(wallInstant('2026-10-25T03:00:00', zone), { ms: at('2026-10-25T02:00:00Z') });
  const problem = formProblem(base({ start: '2026-10-25T02:15:00', end: '2026-10-25T03:30:00' }));
  assert.equal(problem?.field, 'start');
  assert.match(problem!.message, /godzina 02:15 w dniu 25\.10\.2026 występuje dwa razy \(zmiana czasu na zimowy\)/);
  // 01:45 CEST + 30 min = 02:15 CEST, a repeated wall time: the end is named, nothing is saved by guess.
  assert.equal(defaultEnd('2026-10-25T01:45:00', zone), '2026-10-25T02:15:00');
  assert.equal(formProblem(base({ start: '2026-10-25T01:45:00', end: defaultEnd('2026-10-25T01:45:00', zone) }))?.field, 'end');
  // The whole 25-hour day around the change is fine when both ends are unique.
  assert.equal(formProblem(base({ start: '2026-10-25T01:30:00', end: '2026-10-25T03:30:00' })), null);
  assert.throws(() => draftRange({ start: '2026-10-25T02:15:00', end: '2026-10-25T03:30:00', description: '', inputTimeZone: zone }));
});

test('validation: missing or malformed times, end not after start, future, project and description length', () => {
  assert.deepEqual(formProblem(base({ start: '' })), { field: 'start', message: 'Podaj datę i godzinę: rozpoczęcie.' });
  assert.equal(formProblem(base({ end: '2026-11-20' }))?.message, 'Zakończenie: sprawdź datę i godzinę.');
  assert.equal(formProblem(base({ start: '2026-02-30T09:00:00' }))?.message, 'Rozpoczęcie: sprawdź datę i godzinę.');
  assert.deepEqual(formProblem(base({ end: '2026-11-20T09:00:00' })), { field: 'end', message: 'Koniec musi być późniejszy od początku.' });
  assert.deepEqual(formProblem(base({ end: '2026-11-20T08:59:00' })), { field: 'end', message: 'Koniec musi być późniejszy od początku.' });
  assert.deepEqual(formProblem(base({ start: '2026-11-23T12:45:00', end: '2026-11-23T13:15:00' })),
    { field: 'end', message: 'Czas zakończenia nie może być w przyszłości.' });
  // Ending exactly now is allowed (the backend refuses only end > now).
  assert.equal(formProblem(base({ start: '2026-11-23T12:30:00', end: '2026-11-23T13:00:00' })), null);
  assert.deepEqual(formProblem(base({ projectId: null })), { field: 'project', message: 'Wybierz klienta i projekt.' });
  assert.equal(formProblem(base({ projectId: null, needsProject: false })), null);
  assert.equal(formProblem(base({ description: 'ż'.repeat(2000) })), null);
  assert.equal(formProblem(base({ description: 'ż'.repeat(2001) }))?.field, 'description');
});

test('overlap follows ensure_no_overlap: touching is fine, the edited entry and zero-length entries are ignored, a running timer is open-ended', () => {
  const others = [
    { id: 1, startMs: at('2026-11-20T08:00:00Z'), endMs: at('2026-11-20T08:30:00Z'), label: 'wpis #1, 20.11.2026 09:00–09:30' },
    { id: 2, startMs: at('2026-11-20T10:00:00Z'), endMs: at('2026-11-20T10:00:00Z'), label: 'wpis #2' },
    { id: 3, startMs: at('2026-11-23T11:00:00Z'), endMs: null, label: 'trwający pomiar od 12:00' },
  ];
  assert.equal(formProblem(base({ others, start: '2026-11-20T09:30:00', end: '2026-11-20T10:00:00' })), null);
  assert.equal(formProblem(base({ others, start: '2026-11-20T08:30:00', end: '2026-11-20T09:00:00' })), null);
  assert.deepEqual(formProblem(base({ others, start: '2026-11-20T09:15:00', end: '2026-11-20T09:45:00' })), {
    field: 'start', message: 'Ten czas nakłada się na istniejący pomiar (wpis #1, 20.11.2026 09:00–09:30). Popraw godziny przed zapisaniem.' });
  // Editing entry #1 itself, the same range is no overlap.
  assert.equal(formProblem(base({ others, entryId: 1, needsProject: false, projectId: null, start: '2026-11-20T09:00:00', end: '2026-11-20T09:45:00' })), null);
  assert.equal(overlapping(at('2026-11-20T09:55:00Z'), at('2026-11-20T10:05:00Z'), others, null), null);
  assert.equal(overlapping(at('2026-11-23T10:00:00Z'), at('2026-11-23T11:30:00Z'), others, null)?.id, 3);
  assert.equal(overlapping(at('2026-11-23T10:00:00Z'), at('2026-11-23T11:00:00Z'), others, null), null);
});

test('overlap candidates of a 20 000-entry report make no label until a message names one (N1 flake, run 47619272031)', () => {
  // Built on every report read for the whole report; three Temporal conversions per entry took 1.3–2 s per build.
  const made: string[] = [];
  const entries = Array.from({ length: 20_000 }, (_, index) => ({ id: index + 1,
    started_at: new Date(at('2020-01-01T08:00:00Z') + index * 3_600_000).toISOString(),
    ended_at: new Date(at('2020-01-01T08:30:00Z') + index * 3_600_000).toISOString() }));
  const others = otherEntries([...entries, { id: 30_000, started_at: 'nieczytelny', ended_at: '2020-01-01T00:00:00Z' }],
    { id: '40000', started_at: '2026-11-23T10:00:00.000Z' },
    (id, startMs, endMs) => {
      made.push(`#${id}`);
      const start = wallValue(startMs, zone);
      return `wpis #${id}, ${Number(start.slice(8, 10))}.${start.slice(5, 7)}.${start.slice(0, 4)} ${start.slice(11, 16)}–${wallValue(endMs, zone).slice(11, 16)}`;
    },
    startMs => { made.push('running'); return `trwający pomiar od ${wallValue(startMs, zone).slice(11, 16)}`; });
  assert.equal(others.length, 20_001, 'every readable entry and the running timer; an unreadable start is left out');
  assert.deepEqual(made, [], 'building the list makes no label');
  assert.equal(others[20_000].id, 40_000);
  assert.equal(others[20_000].endMs, null, 'the running timer is open-ended');
  // The form names only the entry it overlaps, with the same text as before.
  assert.deepEqual(formProblem(base({ others, start: '2020-01-01T10:10:00', end: '2020-01-01T10:20:00' })), {
    field: 'start', message: 'Ten czas nakłada się na istniejący pomiar (wpis #2, 1.01.2020 10:00–10:30). Popraw godziny przed zapisaniem.' });
  assert.deepEqual(made, ['#2']);
  assert.match(formProblem(base({ others, start: '2026-11-23T11:10:00', end: '2026-11-23T11:20:00' }))?.message ?? '', /\(trwający pomiar od 11:00\)/);
  assert.deepEqual(made, ['#2', 'running']);
  // A label is made once and kept: the same message again, or reading the labels again, makes no new one (review S4).
  formProblem(base({ others, start: '2020-01-01T10:10:00', end: '2020-01-01T10:20:00' }));
  assert.equal(others[1].label, 'wpis #2, 1.01.2020 10:00–10:30');
  assert.equal(others[20_000].label, 'trwający pomiar od 11:00');
  assert.deepEqual(made, ['#2', 'running']);
});

test('keyboard "+ Wpis": the last full half hour of today, or 09:00 on Monday of another week', () => {
  assert.deepEqual(keyboardRange('2026-11-23', '2026-11-23', at('2026-11-23T12:07:00Z'), zone), { start: '2026-11-23T12:30:00', end: '2026-11-23T13:00:00' });
  assert.equal(formProblem(base({ ...keyboardRange('2026-11-23', '2026-11-23', at('2026-11-23T12:07:00Z'), zone), nowMs: at('2026-11-23T12:07:00Z') })), null);
  assert.deepEqual(keyboardRange('2026-03-23', '2026-11-23', nowMs, zone), { start: '2026-03-23T09:00:00', end: '2026-03-23T09:30:00' });
  assert.equal(wallValue(at('2026-03-29T01:00:00Z'), zone), '2026-03-29T03:00:00');
});

test('a timer started under a second ago is a running block at once, not after the next report read (CI 45335156987)', () => {
  // The report projects the running timer up to its read instant; 0.4 s gives 0 whole seconds.
  const started = '2026-11-23T10:00:00.000Z', read = '2026-11-23T10:00:00.400Z';
  const fresh = [{ id: 9, started_at: started, ended_at: read, duration_seconds: 0 }];
  assert.deepEqual(reportByDay(fresh, '2026-11-23', '2026-11-29', zone).contributions,
    [{ id: 9, days: [], seconds: 0, pendingSeconds: 0, hasPendingSleep: false }], 'a 0 s entry of the range, like a zero-length one');
  assert.deepEqual(reportByDay([{ ...fresh[0], ended_at: started }], '2026-11-23', '2026-11-29', zone).contributions.map(item => item.id), [9]);
  // Outside the range: still nothing.
  assert.deepEqual(reportByDay(fresh, '2026-11-30', '2026-12-06', zone).contributions, []);
  const catalog = { clients: [{ id: 1, name: 'Klient' }], projects: [{ id: 10, client_id: 1, name: 'Projekt' }], tasks: [] };
  const active: ActiveReportEntry = { id: 9, task_id: null, project_id: 10, started_at: started, ended_at: read, duration_seconds: 0,
    billable: true, description: 'Dopiero start', unresolved: false };
  const snapshot = { id: 9, project_id: 10, task_id: null, started_at: started, description: 'Dopiero start', billable: true };
  const now = at('2026-11-23T10:00:05.000Z');
  const view = calendarWeek({ data: { entries: [], active, time_zone: zone }, catalog, filter: { scope: allReportClients, billable: 'all' },
    weekStart: '2026-11-23', now, snapshotActive: snapshot, snapshotFresh: true })!;
  const running = view.days[0].blocks.filter(block => block.running);
  assert.equal(running.length, 1);
  assert.equal(running[0].startMinute, 11 * 60, 'from the start of the timer (10:00 UTC = 11:00 in Warsaw)');
  // The same data in the Report: one row, so the week total still equals the Report.
  assert.deepEqual(makeReportView({ entries: [], active, time_zone: zone }, catalog, allReportClients, '2026-11-23', '2026-11-29').rows.map(row => row.source.id), [9]);
});
