process.env.TZ = 'Europe/Warsaw';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  applyDurationPreset,
  formatSheetDuration,
  shiftLocalValue,
  shiftZonedValue,
  suggestedNextRange,
  zonedInputValue,
} from '../src/mobileEntryModel.ts';
import { parseLocalDate } from '../src/localDateTime.ts';

test('suggestedNextRange chains sequentially after the latest finished entry today', () => {
  const now = new Date(2026, 11, 6, 14, 15, 0).getTime();
  const entries = [
    { started_at: new Date(2026, 11, 5, 9, 0, 0).toISOString(), ended_at: new Date(2026, 11, 5, 17, 0, 0).toISOString() },
    { started_at: new Date(2026, 11, 6, 9, 0, 0).toISOString(), ended_at: new Date(2026, 11, 6, 10, 30, 0).toISOString() },
    { started_at: new Date(2026, 11, 6, 11, 0, 0).toISOString(), ended_at: new Date(2026, 11, 6, 12, 15, 0).toISOString() },
  ];
  const next = suggestedNextRange(entries, now);
  assert.equal(next.fromPrevious, true);
  assert.equal(next.start, '2026-12-06T12:15:00');
  assert.equal(next.end, '2026-12-06T12:45:00');
});

test('suggestedNextRange clamps end at now and falls back to last 30 min when no earlier entry today exists', () => {
  const now = new Date(2026, 11, 6, 12, 25, 0).getTime();
  const recentEntry = [
    { started_at: new Date(2026, 11, 6, 12, 10, 0).toISOString(), ended_at: new Date(2026, 11, 6, 12, 15, 0).toISOString() },
  ];
  const clamped = suggestedNextRange(recentEntry, now);
  assert.equal(clamped.fromPrevious, true);
  assert.equal(clamped.start, '2026-12-06T12:15:00');
  assert.equal(clamped.end, '2026-12-06T12:25:00');

  const fallback = suggestedNextRange([], now);
  assert.equal(fallback.fromPrevious, false);
  assert.equal(fallback.start, '2026-12-06T11:55:00');
  assert.equal(fallback.end, '2026-12-06T12:25:00');
});

test('shiftLocalValue and applyDurationPreset clamp bounds and ignore DST-ambiguous instants', () => {
  const now = new Date(2026, 11, 6, 15, 0, 0).getTime();
  assert.equal(shiftLocalValue('2026-12-06T14:40:00', 15, now), '2026-12-06T14:55:00');
  assert.equal(shiftLocalValue('2026-12-06T14:50:00', 30, now), '2026-12-06T15:00:00');
  assert.equal(shiftLocalValue('2026-12-06T14:10:00', -15, now, new Date(2026, 11, 6, 14, 0, 0).getTime()), '2026-12-06T14:00:00');

  assert.equal(applyDurationPreset('2026-12-06T13:00:00', 60, now), '2026-12-06T14:00:00');
  assert.equal(applyDurationPreset('2026-12-06T14:30:00', 60, now), '2026-12-06T15:00:00');

  assert.equal(formatSheetDuration('2026-12-06T13:00:00', '2026-12-06T14:30:00'), '01:30:00');
  assert.equal(formatSheetDuration('2026-12-06T14:00:00', '2026-12-06T14:00:00'), null);

  // Europe/Warsaw fall-back DST on 2026-10-25 02:30 is ambiguous; shift refuses to land there.
  assert.equal(parseLocalDate('2026-10-25T02:30:00'), null);
  const beforeDst = '2026-10-25T01:45:00';
  const dstMax = Date.parse('2026-10-25T10:00:00Z');
  assert.equal(shiftLocalValue(beforeDst, 45, dstMax), beforeDst);
});

test('CalendarShell respects defaultSpan when no explicit mode was saved', () => {
  const shell = readFileSync(new URL('../src/CalendarShell.tsx', import.meta.url), 'utf8');
  assert.ok(shell.includes('defaultSpan?: CalendarSpan'));
  assert.ok(shell.includes("defaultSpan = 'week'"));
  assert.ok(shell.includes('readMode(defaultSpan)'));
});

test('shiftZonedValue and zonedInputValue respect IANA zones and DST ambiguity', () => {
  const nowMs = Date.parse('2026-10-25T10:00:00Z');
  assert.equal(zonedInputValue(Date.parse('2026-12-06T12:00:00Z'), 'Europe/Warsaw'), '2026-12-06T13:00:00');
  assert.equal(shiftZonedValue('2026-12-06T13:00:00', 'Europe/Warsaw', 15, Date.parse('2026-12-06T14:00:00Z')), '2026-12-06T13:15:00');
  assert.equal(shiftZonedValue('2026-10-25T01:45:00', 'Europe/Warsaw', 45, nowMs), '2026-10-25T01:45:00');
});

test('MobileEntrySheet, EntryDraftEditor presets and mobile calendar 1-day default are wired in App', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const sheet = readFileSync(new URL('../src/MobileEntrySheet.tsx', import.meta.url), 'utf8');
  const draft = readFileSync(new URL('../src/EntryDraftEditor.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('<MobileEntrySheet'));
  assert.ok(app.includes("defaultSpan={isMobileShell ? 'day' : 'week'}"));
  assert.ok(app.includes('mobile-sticky-add'));
  assert.ok(sheet.includes('suggestedNextRange'));
  assert.ok(sheet.includes('applyDurationPreset'));
  assert.ok(draft.includes('tm-time-presets'));
});
