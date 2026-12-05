import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collapsedStatusLine,
  longTimerLineText,
  DEFAULT_ATTENTION_SETTINGS,
  idlePromptText,
  longTimerReminderText,
  openIdleLabel,
  validateAttentionSettings,
  workWindowStatus,
} from '../src/attentionSchedule.ts';

test('workdays and DST transitions in Europe/Warsaw respect local clock hours (I20)', () => {
  // Saturday: off workday even at 10:00
  const sat = Date.parse('2026-11-28T09:00:00Z');
  assert.equal(workWindowStatus(DEFAULT_ATTENTION_SETTINGS, sat, 'Europe/Warsaw')?.inWorkHours, false);

  // Monday 10:00 CET (+1) -> in hours; Monday 17:00 CET -> out of hours [09:00, 17:00)
  const monIn = Date.parse('2026-11-30T08:30:00Z');
  const monOut = Date.parse('2026-11-30T16:00:00Z');
  assert.equal(workWindowStatus(DEFAULT_ATTENTION_SETTINGS, monIn, 'Europe/Warsaw')?.inWorkHours, true);
  assert.equal(workWindowStatus(DEFAULT_ATTENTION_SETTINGS, monOut, 'Europe/Warsaw')?.inWorkHours, false);

  // Spring forward 2026-03-29 (Sunday) with Sunday enabled and start at skipped 02:30 -> advances to 03:00 CEST (01:00Z)
  const springSettings = { ...DEFAULT_ATTENTION_SETTINGS, workdays: [7], workStart: '02:30', workEnd: '05:00' };
  const beforeSkipped = Date.parse('2026-03-29T00:59:59Z'); // 01:59:59 CET
  const afterSkipped = Date.parse('2026-03-29T01:00:00Z');  // 03:00:00 CEST
  assert.equal(workWindowStatus(springSettings, beforeSkipped, 'Europe/Warsaw')?.inWorkHours, false);
  assert.equal(workWindowStatus(springSettings, afterSkipped, 'Europe/Warsaw')?.inWorkHours, true);

  // Fall back 2026-10-25 (Sunday): window 09:00–17:00 is +1 CET -> 08:00Z..16:00Z
  const autumnSettings = { ...DEFAULT_ATTENTION_SETTINGS, workdays: [7] };
  assert.equal(workWindowStatus(autumnSettings, Date.parse('2026-10-25T07:59:00Z'), 'Europe/Warsaw')?.inWorkHours, false);
  assert.equal(workWindowStatus(autumnSettings, Date.parse('2026-10-25T08:00:00Z'), 'Europe/Warsaw')?.inWorkHours, true);
  assert.equal(workWindowStatus(autumnSettings, Date.parse('2026-10-25T15:59:00Z'), 'Europe/Warsaw')?.inWorkHours, true);
  assert.equal(workWindowStatus(autumnSettings, Date.parse('2026-10-25T16:00:00Z'), 'Europe/Warsaw')?.inWorkHours, false);
});

test('settings validation rejects invalid thresholds, empty workdays and inverted hours (I22)', () => {
  assert.equal(validateAttentionSettings(DEFAULT_ATTENTION_SETTINGS), null);
  assert.ok(validateAttentionSettings({ ...DEFAULT_ATTENTION_SETTINGS, idleThresholdMinutes: 7 }));
  assert.ok(validateAttentionSettings({ ...DEFAULT_ATTENTION_SETTINGS, workdays: [] }));
  assert.ok(validateAttentionSettings({ ...DEFAULT_ATTENTION_SETTINGS, workStart: '17:00', workEnd: '09:00' }));
  assert.ok(validateAttentionSettings({ ...DEFAULT_ATTENTION_SETTINGS, longTimerHours: 5 }));
});

test('idle and reminder Polish messages show exact wall time and duration', () => {
  const start = Date.parse('2026-11-25T09:02:00Z'); // 10:02 CET
  const end = start + 23 * 60_000;                  // 10:25 CET
  assert.equal(openIdleLabel(start, start + 10 * 60_000, 'Europe/Warsaw'), 'Bezczynność od 10:02 — 10 min czeka na decyzję');
  assert.equal(idlePromptText(start, end, 'Europe/Warsaw'), 'Nie było Cię 23 min (10:02–10:25). Co zrobić z tym czasem?');
  assert.match(longTimerReminderText(start, start + 4 * 3_600_000 + 300_000), /^Timer działa od 4 h 5 min \(04:05:00\)\.$/);
});

test('collapsed mini timer: one status line, errors and the idle question are never hidden behind reminders', () => {
  const zone = 'Europe/Warsaw';
  const start = Date.parse('2026-12-05T15:37:00Z');
  const end = Date.parse('2026-12-05T15:52:00Z');
  const now = Date.parse('2026-12-05T16:00:00Z');
  const all = {
    windowError: 'Nie zmieniono rozmiaru okna.',
    completedIdle: { startedMs: start, endedMs: end },
    attentionError: 'Nie udało się zatrzymać pomiaru (pomiar mógł się już zmienić).',
    shortcutError: 'Nie udało się sprawdzić skrótu. Użyj Start / Stop.',
    notice: 'Zapisano',
    longTimer: { startedMs: now - 4 * 3600_000 },
    openIdleStartedMs: now - 10 * 60_000,
    shortcutMessage: 'Skrót nie jest gotowy. Użyj Start / Stop.',
    noTimer: true,
  };
  const empty = { windowError: '', completedIdle: null, attentionError: '', shortcutError: '', notice: '', longTimer: null, openIdleStartedMs: null, shortcutMessage: '', noTimer: false };
  // Remove the winner one by one: the full order, most important first.
  const order = [
    ['window-error', 'windowError'], ['idle', 'completedIdle'], ['attention-error', 'attentionError'], ['shortcut-error', 'shortcutError'],
    ['notice', 'notice'], ['long', 'longTimer'], ['open-idle', 'openIdleStartedMs'], ['shortcut', 'shortcutMessage'], ['start', 'noTimer'],
  ] as const;
  let input: typeof all | typeof empty = { ...all };
  for (const [kind, field] of order) {
    assert.equal(collapsedStatusLine(input, now, zone)?.kind, kind, `${kind} wins once everything above it is gone`);
    input = { ...input, [field]: (empty as Record<string, unknown>)[field] } as typeof all;
  }
  assert.equal(collapsedStatusLine(empty, now, zone), null);

  // The idle question: short line, full question in the tooltip, an action that only opens the panel.
  const idle = collapsedStatusLine({ ...empty, completedIdle: all.completedIdle, longTimer: all.longTimer }, now, zone)!;
  assert.match(idle.text, /^Nie było Cię .*\(16:37–16:52\)$/);
  assert.equal(idle.title, idlePromptText(start, end, zone));
  assert.deepEqual(idle.action, { text: 'Zdecyduj', label: 'Zdecyduj o czasie bezczynności' });
  // A window error (e.g. the panel did not open) is shown, and the idle decision stays one click away.
  const failed = collapsedStatusLine({ ...empty, windowError: all.windowError, completedIdle: all.completedIdle }, now, zone)!;
  assert.deepEqual([failed.kind, failed.tone, failed.live, failed.action?.text], ['window-error', 'error', 'assertive', 'Zdecyduj']);
  assert.ok(failed.title.includes(idlePromptText(start, end, zone)));
  assert.equal(collapsedStatusLine({ ...empty, windowError: all.windowError }, now, zone)!.action, undefined);
  // A stale attention error does not hide a new idle question (the panel shows both).
  assert.equal(collapsedStatusLine({ ...empty, attentionError: all.attentionError, completedIdle: all.completedIdle }, now, zone)?.kind, 'idle');
  // Long timer beats "nothing is measured" even if both were passed.
  assert.equal(collapsedStatusLine({ ...empty, longTimer: all.longTimer, noTimer: true }, now, zone)?.kind, 'long');
  // "Nothing is measured" does not hide the shortcut message any more.
  assert.equal(collapsedStatusLine({ ...empty, shortcutMessage: all.shortcutMessage, noTimer: true }, now, zone)?.kind, 'shortcut');

  // Screen readers: only errors interrupt; announced texts do not tick every second or minute.
  for (const [kind, field] of order) {
    const line = collapsedStatusLine({ ...empty, [field]: all[field] }, now, zone)!;
    assert.equal(line.live, line.tone === 'error' && kind !== 'shortcut' ? 'assertive' : 'polite', kind);
    if (kind === 'long' || kind === 'open-idle') {
      for (const later of [1_000, 59_000, 30 * 60_000]) {
        const next = collapsedStatusLine({ ...empty, [field]: all[field] }, now + later, zone)!;
        assert.equal(next.text, line.text, `${kind} text is steady ${later} ms later`);
      }
    }
  }
  assert.equal(longTimerLineText(now - 4 * 3600_000 - 59 * 60_000, now), 'Timer działa ponad 4 h');
  assert.equal(longTimerLineText(now - 40 * 60_000, now), 'Timer działa od 40 min');

  // Across midnight and with a reversed period (bad data): a readable line, never a negative length.
  const lateStart = Date.parse('2026-12-05T22:50:00Z');
  const lateEnd = Date.parse('2026-12-05T23:10:00Z');
  assert.match(collapsedStatusLine({ ...empty, completedIdle: { startedMs: lateStart, endedMs: lateEnd } }, lateEnd, zone)!.text, /\(23:50–00:10\)$/);
  assert.match(collapsedStatusLine({ ...empty, completedIdle: { startedMs: lateEnd, endedMs: lateStart } }, lateEnd, zone)!.text, /^Nie było Cię 1 min /, 'the shortest length, as in the full question');
  // DST end in Warsaw (25.10.2026, 03:00 CEST → 02:00 CET): the span shows wall-clock times, the length is real time.
  const dstStart = Date.parse('2026-10-25T00:30:00Z');
  const dstEnd = Date.parse('2026-10-25T01:30:00Z');
  assert.equal(collapsedStatusLine({ ...empty, completedIdle: { startedMs: dstStart, endedMs: dstEnd } }, dstEnd, zone)!.text, 'Nie było Cię 1 h (02:30–02:30)');
});
