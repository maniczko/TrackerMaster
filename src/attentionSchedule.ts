// Pure idle / reminder schedule & UI text helpers (TECH-12 / DEV-39). Zero I/O, zero logging.
import { Temporal } from '@js-temporal/polyfill';
import { formatDuration } from './reportCsv.ts';
import { validTimeZone } from './reportTime.ts';

export const IDLE_THRESHOLDS = [5, 10, 15, 30, 60] as const;
export const FIRST_REMINDER_MINUTES = [5, 10, 15, 30, 60] as const;
export const REPEAT_REMINDER_MINUTES = [15, 30, 60, 120] as const;
export const LONG_TIMER_HOURS = [2, 3, 4, 6, 8] as const;

export type AttentionSettings = {
  idleEnabled: boolean;
  idleThresholdMinutes: number;
  startReminderEnabled: boolean;
  workdays: number[];
  workStart: string;
  workEnd: string;
  firstReminderMinutes: number;
  repeatReminderMinutes: number;
  longTimerEnabled: boolean;
  longTimerHours: number;
  notificationsEnabled: boolean;
};

export const DEFAULT_ATTENTION_SETTINGS: AttentionSettings = {
  idleEnabled: true,
  idleThresholdMinutes: 10,
  startReminderEnabled: true,
  workdays: [1, 2, 3, 4, 5],
  workStart: '09:00',
  workEnd: '17:00',
  firstReminderMinutes: 15,
  repeatReminderMinutes: 30,
  longTimerEnabled: true,
  longTimerHours: 4,
  notificationsEnabled: true,
};

export const WEEKDAY_LABELS: readonly [number, string][] = [
  [1, 'Pn'], [2, 'Wt'], [3, 'Śr'], [4, 'Cz'], [5, 'Pt'], [6, 'Sb'], [7, 'Nd'],
];

function parseClockMinutes(hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function validateAttentionSettings(settings: AttentionSettings): string | null {
  if (!(IDLE_THRESHOLDS as readonly number[]).includes(settings.idleThresholdMinutes)) {
    return 'Wybierz dozwolony próg bezczynności (5, 10, 15, 30 lub 60 min).';
  }
  if (!settings.workdays.length || settings.workdays.some(d => !Number.isInteger(d) || d < 1 || d > 7)) {
    return 'Wybierz co najmniej jeden dzień pracy.';
  }
  const start = parseClockMinutes(settings.workStart);
  const end = parseClockMinutes(settings.workEnd);
  if (start === null || end === null || start >= end) {
    return 'Godzina końca pracy musi być późniejsza niż godzina rozpoczęcia.';
  }
  if (!(FIRST_REMINDER_MINUTES as readonly number[]).includes(settings.firstReminderMinutes)) {
    return 'Nieprawidłowe opóźnienie pierwszego przypomnienia.';
  }
  if (!(REPEAT_REMINDER_MINUTES as readonly number[]).includes(settings.repeatReminderMinutes)) {
    return 'Nieprawidłowy interwał powtarzania przypomnienia.';
  }
  if (!(LONG_TIMER_HOURS as readonly number[]).includes(settings.longTimerHours)) {
    return 'Wybierz dozwolony próg długiego pomiaru (2, 3, 4, 6 lub 8 h).';
  }
  return null;
}

export type WorkWindowStatus = {
  localDate: string;
  inWorkHours: boolean;
  startMs: number | null;
  endMs: number | null;
};

/**
 * Evaluate workdays & local HH:MM window in IANA `reportTimezone` (including 23h/25h DST days).
 * Non-existent wall times during spring-forward advance to the first valid instant (compatible disambiguation).
 */
export function workWindowStatus(settings: AttentionSettings, nowMs: number, zone: string): WorkWindowStatus | null {
  if (!validTimeZone(zone) || validateAttentionSettings(settings) !== null) return null;
  const nowZdt = Temporal.Instant.fromEpochMilliseconds(nowMs).toZonedDateTimeISO(zone);
  const localDate = nowZdt.toPlainDate().toString();
  if (!settings.workdays.includes(nowZdt.dayOfWeek)) {
    return { localDate, inWorkHours: false, startMs: null, endMs: null };
  }
  const date = nowZdt.toPlainDate();
  const [sh, sm] = settings.workStart.split(':').map(Number);
  const [eh, em] = settings.workEnd.split(':').map(Number);
  const resolveWall = (hour: number, minute: number) => {
    const zdt = date.toZonedDateTime({
      timeZone: zone,
      plainTime: new Temporal.PlainTime(hour, minute),
    });
    // Spring-forward DST gap (TECH-12 §2.1): advance to the first existing minute after the transition.
    if (zdt.hour !== hour || zdt.minute !== minute) {
      const transition = zdt.getTimeZoneTransition('previous');
      if (transition && transition.toPlainDate().equals(date)) return transition;
    }
    return zdt;
  };
  const startZdt = resolveWall(sh, sm);
  const endZdt = resolveWall(eh, em);
  const startMs = startZdt.epochMilliseconds;
  const endMs = endZdt.epochMilliseconds;
  return {
    localDate,
    inWorkHours: nowMs >= startMs && nowMs < endMs,
    startMs,
    endMs,
  };
}

export function formatIdleClock(ms: number, zone: string): string {
  try {
    const time = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);
    return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
  } catch {
    return new Intl.DateTimeFormat('pl-PL', { hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
  }
}

export function formatIdleDurationWords(seconds: number): string {
  const totalMinutes = Math.max(1, Math.round(Math.max(0, seconds) / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (!hours) return `${minutes} min`;
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

export function openIdleLabel(startedMs: number, nowMs: number, zone: string): string {
  const start = formatIdleClock(startedMs, zone);
  const minutes = Math.max(0, Math.floor((nowMs - startedMs) / 60_000));
  return `Bezczynność od ${start} — ${minutes} min czeka na decyzję`;
}

export function idlePromptText(startedMs: number, endedMs: number, zone: string): string {
  const { span, len } = idleParts(startedMs, endedMs, zone);
  return `Nie było Cię ${len} (${span}). Co zrobić z tym czasem?`;
}

export function longTimerReminderText(startedMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  return `Timer działa od ${formatIdleDurationWords(sec)} (${formatDuration(sec)}).`;
}

/**
 * Collapsed mini timer (76 px): under the bar there is room for one status line, not for a reminder card.
 * This picks that line; its action opens the panel with all choices (it never decides anything itself).
 * An error is "fresh" for ERROR_LINE_MS after it appears: then it interrupts and goes first. After that it
 * steps back to the end, so an old error never hides a reminder (the open panel still shows it).
 * Order, most important first:
 *  1. a fresh window error (e.g. the panel did not open); while an idle period waits it counts only if it
 *     appeared after that period ended, and its action is still "Zdecyduj";
 *  2. a finished idle period awaiting a decision (adding or dropping time is the person's call);
 *  3. a fresh attention error;  4. a fresh shortcut check error;  5. a fresh failed shortcut press;
 *  6. a short notice ("Zapisano");  7. a long-running timer;  8. an idle period still running;
 *  9. the shortcut is not available (or an old failed press);  10. "nothing is measured";  11. an old error.
 * Texts that a screen reader announces change at most once an hour (no seconds), and only fresh errors interrupt.
 */
export const ERROR_LINE_MS = 60_000;
export type CollapsedLineKind = 'window-error' | 'idle' | 'attention-error' | 'shortcut-error' | 'shortcut-failed' | 'notice' | 'long' | 'open-idle' | 'shortcut' | 'start' | 'old-error';
export type CollapsedLine = {
  kind: CollapsedLineKind;
  text: string;
  title: string;
  tone: 'error' | 'warn' | 'quiet';
  /** 'assertive' only for fresh errors; everything else is polite. */
  live: 'assertive' | 'polite';
  action?: { text: string; label: string };
};
/** A message and when it appeared (ms); an empty text means none. */
export type StampedText = { text: string; atMs: number };
export type CollapsedLineInput = {
  windowError: StampedText;
  attentionError: StampedText;
  shortcutError: StampedText;
  /** From the shortcut status: when registered, a message is a failed press; otherwise the shortcut is unavailable. */
  shortcut: StampedText & { registered: boolean };
  notice: string;
  completedIdle: { startedMs: number; endedMs: number } | null;
  longTimer: { startedMs: number } | null;
  openIdleStartedMs: number | null;
  noTimer: boolean;
};
const DECIDE = { text: 'Zdecyduj', label: 'Zdecyduj o czasie bezczynności' };
const SHOW_ERROR = { text: 'Pokaż', label: 'Pokaż szczegóły błędu' };

function zoneOffset(ms: number, zone: string): string | null {
  try { return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).offset; } catch { return null; }
}

function idleParts(startedMs: number, endedMs: number, zone: string) {
  const from = zoneOffset(startedMs, zone);
  const to = zoneOffset(endedMs, zone);
  // Across a clock change the wall-clock span alone can look empty or reversed (02:30–02:30); say why.
  const shift = from !== null && to !== null && from !== to ? ', zmiana czasu' : '';
  const span = `${formatIdleClock(startedMs, zone)}–${formatIdleClock(endedMs, zone)}${shift}`;
  const len = formatIdleDurationWords(Math.floor(Math.max(0, endedMs - startedMs) / 1000));
  return { span, len };
}

/** A long timer as one calm line: whole hours only, so it does not change every second. */
export function longTimerLineText(startedMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const hours = Math.floor(sec / 3600);
  return hours >= 1 ? `Timer działa ponad ${hours} h` : `Timer działa od ${formatIdleDurationWords(sec)}`;
}

export function collapsedStatusLine(input: CollapsedLineInput, nowMs: number, zone: string): CollapsedLine | null {
  const fresh = (item: StampedText) => Boolean(item.text) && nowMs - item.atMs < ERROR_LINE_MS;
  const error = (kind: CollapsedLineKind, text: string, live: CollapsedLine['live'], action?: CollapsedLine['action']): CollapsedLine =>
    ({ kind, text, title: text, tone: 'error', live, ...(action ? { action } : {}) });
  const idle = input.completedIdle;
  const question = idle ? idlePromptText(idle.startedMs, idle.endedMs, zone) : '';
  const windowNow = fresh(input.windowError) && (!idle || input.windowError.atMs >= idle.endedMs);
  if (windowNow) {
    const line = error('window-error', input.windowError.text, 'assertive', idle ? DECIDE : undefined);
    return idle ? { ...line, title: `${line.text} ${question}` } : line;
  }
  if (idle) {
    const { span, len } = idleParts(idle.startedMs, idle.endedMs, zone);
    return { kind: 'idle', text: `Nie było Cię ${len} (${span})`, title: question, tone: 'warn', live: 'polite', action: DECIDE };
  }
  if (fresh(input.attentionError)) return error('attention-error', input.attentionError.text, 'assertive', SHOW_ERROR);
  if (fresh(input.shortcutError)) return error('shortcut-error', input.shortcutError.text, 'assertive');
  if (input.shortcut.registered && fresh(input.shortcut)) return error('shortcut-failed', input.shortcut.text, 'assertive');
  if (input.notice) return { kind: 'notice', text: input.notice, title: input.notice, tone: 'quiet', live: 'polite' };
  if (input.longTimer) {
    const text = longTimerLineText(input.longTimer.startedMs, nowMs);
    return { kind: 'long', text, title: `${text}. Sprawdź, czy pomiar nadal trwa.`, tone: 'warn', live: 'polite', action: { text: 'Pokaż', label: 'Pokaż przypomnienie o długim pomiarze' } };
  }
  if (input.openIdleStartedMs !== null) {
    const start = formatIdleClock(input.openIdleStartedMs, zone);
    return { kind: 'open-idle', text: `Bezczynność od ${start} czeka na decyzję`, title: openIdleLabel(input.openIdleStartedMs, nowMs, zone), tone: 'warn', live: 'polite' };
  }
  if (input.shortcut.text) return error('shortcut', input.shortcut.text, 'polite');
  if (input.noTimer) {
    return { kind: 'start', text: 'Nic nie mierzysz.', title: 'Nic nie mierzysz. Uruchom timer, jeśli pracujesz.', tone: 'quiet', live: 'polite', action: { text: 'Wybierz projekt', label: 'Wybierz projekt i rozpocznij pomiar' } };
  }
  if (input.windowError.text) return error('old-error', input.windowError.text, 'polite');
  if (input.attentionError.text) return error('old-error', input.attentionError.text, 'polite', SHOW_ERROR);
  if (input.shortcutError.text) return error('old-error', input.shortcutError.text, 'polite');
  return null;
}
