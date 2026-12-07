import { Temporal } from '@js-temporal/polyfill';
import { parseLocalDate, toLocalInputValue } from './localDateTime.ts';

type TimedEntry = { started_at: string; ended_at: string | null };

export type SuggestedRange = {
  start: string;
  end: string;
  fromPrevious: boolean;
};

function sameLocalDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Suggests the next contiguous entry range on phones ("+ Wpis"): starts at the latest
 * completed entry's end from today when >= 60s before `nowMs`, otherwise falls back to
 * the most recent 30-minute window ending at `nowMs`.
 */
export function suggestedNextRange(entries: readonly TimedEntry[], nowMs: number): SuggestedRange {
  const safeNow = Math.floor(nowMs / 1000) * 1000;
  let latestEndedToday: number | null = null;
  for (const entry of entries) {
    if (!entry.ended_at) continue;
    const endedMs = Date.parse(entry.ended_at);
    if (!Number.isFinite(endedMs) || endedMs > safeNow || !sameLocalDay(endedMs, safeNow)) continue;
    if (latestEndedToday === null || endedMs > latestEndedToday) {
      latestEndedToday = Math.floor(endedMs / 1000) * 1000;
    }
  }

  if (latestEndedToday !== null && safeNow - latestEndedToday >= 60_000) {
    const startValue = toLocalInputValue(latestEndedToday);
    const candidateEndMs = Math.min(latestEndedToday + 30 * 60_000, safeNow);
    const endValue = toLocalInputValue(candidateEndMs);
    if (parseLocalDate(startValue) && parseLocalDate(endValue)) {
      return { start: startValue, end: endValue, fromPrevious: true };
    }
  }

  const fallbackStartMs = Math.max(0, safeNow - 30 * 60_000);
  return {
    start: toLocalInputValue(fallbackStartMs),
    end: toLocalInputValue(safeNow),
    fromPrevious: false,
  };
}

/**
 * Shifts a local `datetime-local` value by `deltaMinutes`, clamped to `[minMs, maxMs]`
 * and rejected if the resulting instant is DST-ambiguous or non-existent.
 */
export function shiftLocalValue(
  value: string,
  deltaMinutes: number,
  maxMs: number,
  minMs?: number,
): string {
  const parsed = parseLocalDate(value);
  if (!parsed) return value;
  let nextMs = parsed.getTime() + deltaMinutes * 60_000;
  if (minMs !== undefined && Number.isFinite(minMs)) nextMs = Math.max(minMs, nextMs);
  nextMs = Math.min(Math.floor(maxMs / 1000) * 1000, nextMs);
  const candidate = toLocalInputValue(nextMs);
  return parseLocalDate(candidate) ? candidate : value;
}

/**
 * Sets `end` to `start + durationMinutes`, clamped safely to `nowMs`.
 */
export function applyDurationPreset(startValue: string, durationMinutes: number, nowMs: number): string {
  const parsed = parseLocalDate(startValue);
  if (!parsed) return startValue;
  const maxMs = Math.floor(nowMs / 1000) * 1000;
  const targetMs = Math.min(maxMs, parsed.getTime() + durationMinutes * 60_000);
  if (targetMs <= parsed.getTime()) return toLocalInputValue(maxMs);
  const candidate = toLocalInputValue(targetMs);
  return parseLocalDate(candidate) ? candidate : toLocalInputValue(maxMs);
}

/**
 * Returns formatted `HH:MM:SS` duration for a valid positive local range, or `null`.
 */
export function formatSheetDuration(startValue: string, endValue: string): string | null {
  const start = parseLocalDate(startValue);
  const end = parseLocalDate(endValue);
  if (!start || !end) return null;
  const seconds = Math.floor((end.getTime() - start.getTime()) / 1000);
  if (seconds <= 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':');
}

/**
 * Formats an epoch timestamp as a second-precision string in `timeZone` (`YYYY-MM-DDTHH:MM:SS`).
 */
export function zonedInputValue(epochMs: number, timeZone: string): string {
  const wholeSeconds = Math.floor(epochMs / 1000) * 1000;
  try {
    return Temporal.Instant.fromEpochMilliseconds(wholeSeconds)
      .toZonedDateTimeISO(timeZone)
      .toPlainDateTime()
      .toString({ smallestUnit: 'second' });
  } catch {
    return toLocalInputValue(wholeSeconds);
  }
}

/**
 * Shifts a `datetime-local` string in `timeZone` by `deltaMinutes`, clamped to `[minMs, maxMs]`
 * and rejected if the resulting wall time is DST-ambiguous or non-existent in that zone.
 */
export function shiftZonedValue(
  value: string,
  timeZone: string,
  deltaMinutes: number,
  maxMs: number,
  minMs?: number,
): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return value;
  try {
    const instant = Temporal.PlainDateTime.from(value)
      .toZonedDateTime(timeZone, { disambiguation: 'reject' })
      .toInstant();
    let targetMs = instant.epochMilliseconds + deltaMinutes * 60_000;
    if (minMs !== undefined && Number.isFinite(minMs)) targetMs = Math.max(minMs, targetMs);
    targetMs = Math.min(Math.floor(maxMs / 1000) * 1000, targetMs);
    const candidate = Temporal.Instant.fromEpochMilliseconds(targetMs)
      .toZonedDateTimeISO(timeZone)
      .toPlainDateTime()
      .toString({ smallestUnit: 'second' });
    // Verify round-trip disambiguation stays unambiguous.
    Temporal.PlainDateTime.from(candidate).toZonedDateTime(timeZone, { disambiguation: 'reject' });
    return candidate;
  } catch {
    return value;
  }
}
