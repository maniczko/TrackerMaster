import { Temporal } from '@js-temporal/polyfill';
import { splitSleepTime } from './sleepTime.ts';
import type { SleepPeriod } from './sleepTime.ts';

export type ReportEntry = { id: number; started_at: string; ended_at: string; duration_seconds: number; sleep_periods?: readonly SleepPeriod[] };
export type ReportDay = { date: string; seconds: number };
export type EntryContribution = { id: number; days: ReportDay[]; seconds: number; pendingSeconds: number; hasPendingSleep: boolean };
export type ReportResult = { days: ReportDay[]; totalSeconds: number; averageSeconds: number | null; excludedEntryIds: number[]; pendingSeconds: number; pendingPeriodCount: number; contributions: EntryContribution[] };
export type OverlapWarning = { entryIds: number[]; truncated: boolean };

export function validTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone !== timeZone.trim() || timeZone.length > 128 || !/^[A-Za-z0-9_+\-/]+$/.test(timeZone) || (timeZone !== 'UTC' && !timeZone.includes('/'))) return false;
  try { Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(timeZone); return true; } catch { return false; }
}

export function dateInZone(ms: number, timeZone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone).toPlainDate().toString();
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try { return Temporal.PlainDate.from(value).toString() === value; } catch { return false; }
}

// Include a full day on both sides to cover IANA offsets before applying exact local-date boundaries.
const utcDayMs = 86_400_000;

function utcEnvelope(from: string, through: string) {
  return { lower: Date.parse(from) - utcDayMs, upper: Date.parse(through) + 2 * utcDayMs };
}

function daysInCivilMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function twoDigits(value: string, offset: number): number {
  const hi = value.charCodeAt(offset) - 48;
  const lo = value.charCodeAt(offset + 1) - 48;
  return hi >= 0 && hi <= 9 && lo >= 0 && lo <= 9 ? hi * 10 + lo : -1;
}

// Fast path for the stored form YYYY-MM-DDTHH:mm:ss.sssZ only. Anything else returns NaN and falls back to
// the general parser below, so the result is unchanged: a non-string (PR #87 N3) and a year before 1970
// (Date.UTC maps years 0-99 to 1900-1999, N4) take the original path.
function parseFastUtcMillis(value: string): number {
  if (
    typeof value !== "string" || value.length !== 24 || value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45 ||
    value.charCodeAt(10) !== 84 || value.charCodeAt(13) !== 58 || value.charCodeAt(16) !== 58 ||
    value.charCodeAt(19) !== 46 || value.charCodeAt(23) !== 90
  ) return NaN;
  const yHi = twoDigits(value, 0), yLo = twoDigits(value, 2);
  const year = yHi >= 0 && yLo >= 0 ? yHi * 100 + yLo : -1;
  const month = twoDigits(value, 5), day = twoDigits(value, 8);
  const hour = twoDigits(value, 11), minute = twoDigits(value, 14), second = twoDigits(value, 17);
  const m0 = value.charCodeAt(20) - 48, m1 = value.charCodeAt(21) - 48, m2 = value.charCodeAt(22) - 48;
  if (
    year < 1970 || month < 1 || month > 12 || day < 1 || day > daysInCivilMonth(year, month) ||
    hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59 ||
    m0 < 0 || m0 > 9 || m1 < 0 || m1 > 9 || m2 < 0 || m2 > 9
  ) return NaN;
  return Date.UTC(year, month - 1, day, hour, minute, second, m0 * 100 + m1 * 10 + m2);
}

function parseReportTimestamp(value: string): number {
  const fast = parseFastUtcMillis(value);
  if (Number.isFinite(fast)) return fast;
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  try { return Temporal.Instant.from(value).epochMilliseconds; } catch { return NaN; }
}

// Cache timezone boundaries per UTC day so the input order does not affect reuse.
// Splitting at the edge of each cache bucket preserves seconds because all pieces share the anchor.
// The cache lives for the whole process (TECH-15): a day's boundaries depend only on the zone and the
// tzdata built into the Temporal polyfill, which do not change while the app runs. Without it every
// reportByDay / reportOverlaps call paid the slow polyfill lookup again for each UTC day it touched.
type Slice = { readonly until: number; readonly date: string };
const dayBoundaryCache = new Map<string, Map<number, readonly Slice[]>>();
/** Upper bound per zone (about 270 years of days), so a pathological input cannot grow memory without limit. */
const DAY_BOUNDARY_CACHE_LIMIT = 100_000;

function calendarPieces(zone: string) {
  let cache = dayBoundaryCache.get(zone);
  if (!cache) dayBoundaryCache.set(zone, cache = new Map<number, readonly Slice[]>());
  const zoneCache = cache;

  function readBucket(day: number): readonly Slice[] {
    const stored = zoneCache.get(day);
    if (stored) return stored;
    const slices: Slice[] = [];
    const stop = day + utcDayMs;
    for (let at = day; at < stop;) {
      const zoned = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
      const date = zoned.toPlainDate();
      const nextDate = date.add({ days: 1 });
      const nextMidnight = nextDate.toPlainDateTime();
      const transition = zoned.getTimeZoneTransition('next');
      let until = transition && transition.epochMilliseconds > at ? Math.min(stop, transition.epochMilliseconds) : stop;
      for (const disambiguation of ['earlier', 'later'] as const) {
        const candidate = nextMidnight.toZonedDateTime(zone, { disambiguation });
        if (candidate.toPlainDate().equals(nextDate) && candidate.epochMilliseconds > at) {
          until = Math.min(until, candidate.epochMilliseconds);
        }
      }
      slices.push({ until, date: date.toString() });
      at = until;
    }
    if (zoneCache.size >= DAY_BOUNDARY_CACHE_LIMIT) zoneCache.clear();
    const frozen = Object.freeze(slices.map(slice => Object.freeze(slice)));
    zoneCache.set(day, frozen);
    return frozen;
  }

  return (start: number, end: number, anchor = start): ReportDay[] => {
    const result: ReportDay[] = [];
    let cursor = start;
    while (cursor < end) {
      for (const slice of readBucket(Math.floor(cursor / utcDayMs) * utcDayMs)) {
        if (slice.until <= cursor) continue;
        const boundary = Math.min(end, slice.until);
        const seconds = Math.floor((boundary - anchor) / 1000) - Math.floor((cursor - anchor) / 1000);
        result.push({ date: slice.date, seconds });
        cursor = boundary;
        if (cursor === end) break;
      }
    }
    return result;
  };
}

/** Allocate stored durations without silently redistributing ambiguous time. */
/**
 * Adds day pieces to per-date totals. One local date can have several pieces (for example split at UTC
 * midnight or around sleep), so every piece of that date is summed. The report day totals and any
 * per-entry day amount (History) use this same function.
 */
export function addDaySeconds(totals: Map<string, number>, days: readonly ReportDay[]): Map<string, number> {
  for (const day of days) {
    if (day.seconds > 0) totals.set(day.date, (totals.get(day.date) ?? 0) + day.seconds);
  }
  return totals;
}

export function reportByDay(entries: ReportEntry[], from: string, through: string, timeZone: string): ReportResult {
  if (!validDate(from) || !validDate(through) || from > through || from < '1970-01-01') throw new Error('Nieprawidłowy zakres dat raportu.');
  if (!validTimeZone(timeZone)) throw new Error('Nieprawidłowa strefa czasowa.');
  const totals = new Map<string, number>();
  const excludedEntryIds: number[] = [];
  const contributions: EntryContribution[] = [];
  let pendingSeconds = 0;
  let pendingPeriodCount = 0;
  const ids = new Set<number>();
  const { lower, upper } = utcEnvelope(from, through);
  const inRange = (date: string) => date >= from && date <= through;
  const pieces = calendarPieces(timeZone);

  function addEntry(id: number, days: ReportDay[], pending: number, hasPendingSleep: boolean) {
    const seconds = days.reduce((sum, day) => sum + day.seconds, 0);
    addDaySeconds(totals, days);
    pendingSeconds += pending;
    contributions.push({ id, days, seconds, pendingSeconds: pending, hasPendingSleep });
  }

  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error('Powtórzony wpis w danych raportu.');
    ids.add(entry.id);
    const start = parseReportTimestamp(entry.started_at), end = parseReportTimestamp(entry.ended_at);
    if (!Number.isSafeInteger(entry.id) || entry.id <= 0 || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start ||
        end - start > 3660 * 86400_000 || !Number.isSafeInteger(entry.duration_seconds) || entry.duration_seconds < 0) {
      excludedEntryIds.push(entry.id); continue;
    }
    if (entry.sleep_periods !== undefined) {
      try {
        if (!Array.isArray(entry.sleep_periods)) throw new Error('Nieprawidłowe okresy.');
        const split = splitSleepTime(entry.id, start, end, entry.sleep_periods);
        // The native source must supply work duration, excluding pending and rejected sleep.
        if (entry.duration_seconds !== Math.floor(split.workMs / 1000)) throw new Error('Niespójny czas pracy.');
        if (end < lower || start >= upper) continue;
        let workElapsed = 0, pendingElapsed = 0, entryPendingSeconds = 0, entryPendingPeriods = 0;
        const entryTotals = new Map<string, number>();
        for (const part of split.segments) {
          if (part.kind === 'excluded') continue;
          const elapsed = part.kind === 'work' ? workElapsed : pendingElapsed;
          if (part.endedMs >= lower && part.startedMs < upper) {
            let intersectsRange = false;
            for (const day of pieces(part.startedMs, part.endedMs, part.startedMs - elapsed)) {
              if (!inRange(day.date)) continue;
              intersectsRange = true;
              if (day.seconds <= 0) continue;
              if (part.kind === 'work') entryTotals.set(day.date, (entryTotals.get(day.date) ?? 0) + day.seconds);
              else entryPendingSeconds += day.seconds;
            }
            if (part.kind === 'pending' && intersectsRange) entryPendingPeriods++;
          }
          if (part.kind === 'work') workElapsed += part.endedMs - part.startedMs;
          else pendingElapsed += part.endedMs - part.startedMs;
        }
        pendingPeriodCount += entryPendingPeriods;
        if (entryTotals.size || entryPendingPeriods || (start === end && inRange(dateInZone(start, timeZone)))) {
          addEntry(entry.id, Array.from(entryTotals, ([date, seconds]) => ({ date, seconds })),
            entryPendingSeconds, entry.sleep_periods.some(period => period.decision === 'pending'));
        }
      } catch { excludedEntryIds.push(entry.id); }
      continue;
    }
    if (end < lower || start >= upper) continue;
    if (start === end) {
      if (entry.duration_seconds !== 0) excludedEntryIds.push(entry.id);
      else if (inRange(dateInZone(start, timeZone))) addEntry(entry.id, [], 0, false);
      continue;
    }
    const segments = pieces(start, end);
    if (segments.length && !segments.some(segment => inRange(segment.date))) continue;
    const difference = Math.abs(Math.floor((end - start) / 1000) - entry.duration_seconds);
    if (difference !== 0) {
      const dates = new Set(segments.map(segment => segment.date));
      if (difference <= 2 && dates.size === 1) {
        const day = segments[0].date;
        if (inRange(day) && entry.duration_seconds > 0) addEntry(entry.id, [{ date: day, seconds: entry.duration_seconds }], 0, false);
      } else excludedEntryIds.push(entry.id);
      continue;
    }
    const included = segments.filter(segment => inRange(segment.date) && segment.seconds > 0);
    // Under a whole second in the range (e.g. a timer started a moment ago): still a 0 s entry of the
    // range, as for a zero-length one, so the running timer is not missing from the report and calendar.
    if (included.length) addEntry(entry.id, included, 0, false);
    else if (entry.duration_seconds === 0 && segments.some(segment => inRange(segment.date))) addEntry(entry.id, [], 0, false);
  }
  const days = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([date, seconds]) => ({ date, seconds }));
  const totalSeconds = days.reduce((sum, day) => sum + day.seconds, 0);
  return { days, totalSeconds, averageSeconds: days.length ? totalSeconds / days.length : null, excludedEntryIds, pendingSeconds, pendingPeriodCount, contributions };
}

export const reportByWarsawDay = (entries: ReportEntry[], from: string, through: string) => reportByDay(entries, from, through, 'Europe/Warsaw');

// Existing legacy data may contain overlaps even though new ones are rejected.
// Do not silently change historical totals: surface affected IDs for correction.
export function reportOverlaps(entries: ReportEntry[], from: string, through: string, zone: string): OverlapWarning {
  if (!validDate(from) || !validDate(through) || from > through || from < '1970-01-01' || !validTimeZone(zone)) throw new Error('Nieprawidłowy zakres lub strefa.');
  const { lower, upper } = utcEnvelope(from, through);
  const pieces = calendarPieces(zone);
  const inRange = (part: ReportDay) => part.date >= from && part.date <= through;
  const candidates: { id: number; start: number; end: number }[] = [];
  for (const entry of entries) {
    const start = parseReportTimestamp(entry.started_at);
    const end = parseReportTimestamp(entry.ended_at);
    if (
      Number.isFinite(start) && Number.isFinite(end) &&
      start >= 0 && end > start && end - start <= 3660 * 86400_000 &&
      end > lower && start < upper
    ) {
      candidates.push({ id: entry.id, start, end });
    }
  }
  const intervals = candidates
    .sort((a, b) => a.start - b.start || a.id - b.id)
    .filter(entry => pieces(entry.start, entry.end).some(inRange));
  const ids = new Set<number>();
  for (let i = 0; i < intervals.length; i++) {
    for (let j = i + 1; j < intervals.length && intervals[j].start < intervals[i].end; j++) {
      const start = Math.max(intervals[i].start, intervals[j].start);
      const end = Math.min(intervals[i].end, intervals[j].end);
      if (pieces(start, end).some(inRange)) {
        ids.add(intervals[i].id); ids.add(intervals[j].id);
        if (ids.size >= 50) return { entryIds: [...ids], truncated: true };
      }
    }
  }
  return { entryIds: [...ids], truncated: false };
}
