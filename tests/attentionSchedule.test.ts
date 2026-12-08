import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collapsedStatusLine,
  longTimerLineText,
  ERROR_LINE_MS,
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

test('collapsed mini timer: one status line; fresh errors first, old errors never hide the idle question or reminders', () => {
  const zone = 'Europe/Warsaw';
  const start = Date.parse('2026-12-05T15:37:00Z');
  const end = Date.parse('2026-12-05T15:52:00Z');
  const now = Date.parse('2026-12-05T16:00:00Z');
  const justNow = now - 1_000;
  const none = { text: '', atMs: 0 };
  const all = {
    windowError: { text: 'Nie zmieniono rozmiaru okna.', atMs: justNow },
    completedIdle: { startedMs: start, endedMs: end },
    attentionError: { text: 'Nie udało się zatrzymać pomiaru (pomiar mógł się już zmienić).', atMs: justNow },
    shortcutError: { text: 'Nie udało się sprawdzić skrótu. Użyj Start / Stop.', atMs: justNow },
    shortcut: { text: 'Wybierz projekt w mini timerze przed użyciem skrótu.', atMs: justNow, registered: true },
    notice: 'Zapisano',
    longTimer: { startedMs: now - 4 * 3600_000 },
    openIdleStartedMs: now - 10 * 60_000,
    noTimer: true,
  };
  const empty = { windowError: none, completedIdle: null, attentionError: none, shortcutError: none, shortcut: { ...none, registered: true }, notice: '', longTimer: null, openIdleStartedMs: null, noTimer: false };
  type Input = Parameters<typeof collapsedStatusLine>[0];
  const line = (input: Partial<Input>, at = now) => collapsedStatusLine({ ...empty, ...input } as Input, at, zone);

  // Remove the winner one by one: the full order for fresh errors, most important first.
  const order = [
    ['window-error', 'windowError'], ['idle', 'completedIdle'], ['attention-error', 'attentionError'], ['shortcut-error', 'shortcutError'],
    ['shortcut-failed', 'shortcut'], ['notice', 'notice'], ['long', 'longTimer'], ['open-idle', 'openIdleStartedMs'], ['start', 'noTimer'],
  ] as const;
  let input: Partial<Input> = { ...all };
  for (const [kind, field] of order) {
    assert.equal(line(input)?.kind, kind, `${kind} wins once everything above it is gone`);
    input = { ...input, [field]: (empty as Record<string, unknown>)[field] };
  }
  assert.equal(line({}), null);

  // The idle question: short line, full question in the tooltip, an action that only opens the panel.
  const idle = line({ completedIdle: all.completedIdle, longTimer: all.longTimer })!;
  assert.match(idle.text, /^Nie było Cię .*\(16:37–16:52\)$/);
  assert.equal(idle.title, idlePromptText(start, end, zone));
  assert.deepEqual(idle.action, { text: 'Zdecyduj', label: 'Zdecyduj o czasie bezczynności' });

  // A window error that appeared after the idle period ended (e.g. "Zdecyduj" could not open the panel) is shown,
  // with the decision still one click away. An error from before the period ended does not hide the question.
  const failed = line({ windowError: all.windowError, completedIdle: all.completedIdle })!;
  assert.deepEqual([failed.kind, failed.tone, failed.live, failed.action?.text], ['window-error', 'error', 'assertive', 'Zdecyduj']);
  assert.ok(failed.title.includes(idlePromptText(start, end, zone)));
  assert.equal(line({ windowError: { text: 'Nie przywrócono przypięcia.', atMs: end - 60_000 }, completedIdle: all.completedIdle }, end + 1_000)?.kind, 'idle');
  assert.equal(line({ windowError: all.windowError })!.action, undefined);

  // Fresh errors interrupt for ERROR_LINE_MS, then step back behind every reminder (and never vanish).
  const later = now + ERROR_LINE_MS;
  for (const field of ['windowError', 'attentionError', 'shortcutError'] as const) {
    assert.equal(line({ [field]: all[field], completedIdle: all.completedIdle }, later)?.kind, 'idle', `old ${field} vs idle`);
    assert.equal(line({ [field]: all[field], longTimer: all.longTimer }, later)?.kind, 'long', `old ${field} vs long timer`);
    assert.equal(line({ [field]: all[field], openIdleStartedMs: all.openIdleStartedMs }, later)?.kind, 'open-idle', `old ${field} vs running idle`);
    assert.equal(line({ [field]: all[field], noTimer: true }, later)?.kind, 'start', `old ${field} vs nothing measured`);
    const old = line({ [field]: all[field] }, later)!;
    assert.deepEqual([old.kind, old.tone, old.live, old.text], ['old-error', 'error', 'polite', all[field].text], `old ${field} alone`);
  }
  // The same text set again (a repeated failure) carries a new time and is fresh again.
  for (const field of ['windowError', 'attentionError', 'shortcutError'] as const) {
    assert.equal(line({ [field]: { text: all[field].text, atMs: later - 1_000 }, longTimer: all.longTimer }, later)?.live, 'assertive', `repeated ${field}`);
  }
  // A stale attention error does not hide a new idle question, even while fresh (the panel shows both).
  assert.equal(line({ attentionError: all.attentionError, completedIdle: all.completedIdle })?.kind, 'idle');
  assert.equal(line({ attentionError: all.attentionError })!.action?.text, 'Pokaż');

  // Shortcut: a failed press (registered) is a fresh error, then calm; an unavailable shortcut is calm.
  const pressed = line({ shortcut: all.shortcut, longTimer: all.longTimer })!;
  assert.deepEqual([pressed.kind, pressed.live], ['shortcut-failed', 'assertive']);
  assert.equal(line({ shortcut: all.shortcut, longTimer: all.longTimer }, later)?.kind, 'long');
  assert.deepEqual([line({ shortcut: all.shortcut }, later)?.kind, line({ shortcut: all.shortcut }, later)?.live], ['shortcut', 'polite']);
  const unavailable = { text: 'Wybrany globalny skrót jest niedostępny lub zajęty. Możesz wybrać inny w ustawieniach.', atMs: justNow, registered: false };
  assert.deepEqual([line({ shortcut: unavailable })?.kind, line({ shortcut: unavailable })?.live], ['shortcut', 'polite']);
  assert.equal(line({ shortcut: unavailable, noTimer: true })?.kind, 'shortcut', '"nothing is measured" does not hide the shortcut state');
  assert.equal(line({ longTimer: all.longTimer, noTimer: true })?.kind, 'long');

  // Screen readers: only fresh errors interrupt; announced texts do not tick every second or minute.
  for (const [kind, field] of order) {
    const one = line({ [field]: all[field] })!;
    assert.equal(one.live, one.tone === 'error' ? 'assertive' : 'polite', kind);
    if (kind === 'long' || kind === 'open-idle') {
      for (const step of [1_000, 59_000, 30 * 60_000]) {
        assert.equal(line({ [field]: all[field] }, now + step)!.text, one.text, `${kind} text is steady ${step} ms later`);
      }
    }
  }
  assert.equal(longTimerLineText(now - 4 * 3600_000 - 59 * 60_000, now), 'Timer działa ponad 4 h');
  assert.equal(longTimerLineText(now - 40 * 60_000, now), 'Timer działa od 40 min');

  // Across midnight and with a reversed period (bad data): a readable line, never a negative length.
  const lateStart = Date.parse('2026-12-05T22:50:00Z');
  const lateEnd = Date.parse('2026-12-05T23:10:00Z');
  assert.match(line({ completedIdle: { startedMs: lateStart, endedMs: lateEnd } }, lateEnd)!.text, /\(23:50–00:10\)$/);
  assert.match(line({ completedIdle: { startedMs: lateEnd, endedMs: lateStart } }, lateEnd)!.text, /^Nie było Cię 1 min /, 'the shortest length, as in the full question');
  // DST end in Warsaw (25.10.2026, 03:00 CEST → 02:00 CET): wall-clock times look equal, so the line says why.
  const dstStart = Date.parse('2026-10-25T00:30:00Z');
  const dstEnd = Date.parse('2026-10-25T01:30:00Z');
  assert.equal(line({ completedIdle: { startedMs: dstStart, endedMs: dstEnd } }, dstEnd)!.text, 'Nie było Cię 1 h (02:30–02:30, zmiana czasu)');
  assert.equal(idlePromptText(dstStart, dstEnd, zone), 'Nie było Cię 1 h (02:30–02:30, zmiana czasu). Co zrobić z tym czasem?');
});
