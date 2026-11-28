// History search in the History card (PTT-63 / DEV-41b): the range choice, the day groups of a result and the
// result line. Pure, no I/O; the matching and totals are src/historySearch.ts (J1 + J3, TECH-14).
//
// Every figure shown comes from the search base (one makeReportView over all entries for the range): day headers are
// the matched entries' seconds per day (summary.days), so their sum is the result total and equals the report of the
// matched entries alone, to the second.
import { Temporal } from '@js-temporal/polyfill';
import { addDaySeconds, dateInZone } from './reportTime.ts';
import { groupHistoryDays } from './reportDayModel.ts';
import type { HistoryDay, HistoryEntry } from './reportDayModel.ts';
import { reportPresetRange, reportPresets } from './reportPresets.ts';
import type { ReportPreset } from './reportPresets.ts';
import type { SearchBase, SearchSummary } from './historySearch.ts';
import { pluralForm } from './plural.ts';

export const searchRanges = [['all', 'Cały okres'], ['year', 'Ostatnie 12 miesięcy'], ...reportPresets] as const;
export type SearchRangeId = typeof searchRanges[number][0];
/**
 * D-5 (TECH-14 §8.3): the whole history is the intended default once the persistent day-boundary cache (TECH-15, PR #74)
 * is in main; until then the last 12 months keep the first search after start well under a second at 10 000 entries.
 */
export const DEFAULT_SEARCH_RANGE: SearchRangeId = 'year';

export const isSearchRange = (value: string): value is SearchRangeId => searchRanges.some(([id]) => id === value);

type Span = { started_at: string; ended_at: string | null };

/**
 * Dates [from, through] of a range choice in the reporting zone. "Cały okres" runs from the first local day of any
 * entry to today (or to the last entry day when that is later); "Ostatnie 12 miesięcy" ends today and starts on the
 * same day a year ago plus one day (365 or 366 days). Throws on an invalid zone, like the report.
 */
export function searchRange(id: SearchRangeId, entries: readonly Span[], now: number, zone: string): { from: string; through: string } {
  const today = dateInZone(now, zone);
  if (id === 'year') return { from: Temporal.PlainDate.from(today).subtract({ years: 1 }).add({ days: 1 }).toString(), through: today };
  if (id === 'all') {
    let from = today, through = today;
    for (const entry of entries) {
      const start = Date.parse(entry.started_at);
      if (!Number.isFinite(start)) continue;
      const end = entry.ended_at === null ? NaN : Date.parse(entry.ended_at);
      const first = dateInZone(start, zone);
      if (first < from) from = first;
      if (Number.isFinite(end) && end > start) { const last = dateInZone(end - 1, zone); if (last > through) through = last; }
    }
    return { from, through };
  }
  return reportPresetRange(id as ReportPreset, now, zone);
}

/** Day groups of a result: the matched entries' pieces inside the range, day headers from summary.days. */
export function searchHistoryDays<E extends HistoryEntry & { id: number }>(base: SearchBase, summary: { entries: readonly E[]; days: SearchSummary['days'] },
  zone: string, now: number): HistoryDay<E>[] {
  const totals = new Map(summary.days.map(day => [day.date, day.seconds]));
  return groupHistoryDays(summary.entries, zone, now, {
    entryDays: entry => { const item = base.contributions.get(entry.id); return item ? addDaySeconds(new Map(), item.days) : null; },
    dayTotal: date => totals.get(date) ?? 0,
  }, base);
}

/** The first `limit` rows (day pieces) of the day groups; a day cut by the limit keeps its full total. */
export function pageHistoryDays<E extends HistoryEntry>(days: readonly HistoryDay<E>[], limit: number): { days: HistoryDay<E>[]; shown: number; total: number } {
  const total = days.reduce((sum, day) => sum + day.rows.length, 0);
  const shown: HistoryDay<E>[] = [];
  let left = Math.max(0, limit);
  for (const day of days) {
    if (left <= 0) break;
    const rows = day.rows.slice(0, left);
    shown.push(rows.length === day.rows.length ? day : { ...day, rows });
    left -= rows.length;
  }
  return { days: shown, shown: Math.min(total, Math.max(0, limit)), total };
}

/** Rows per page of a search result ("Pokaż kolejne"). */
export const SEARCH_PAGE_ROWS = 100;

/** "1 wpis", "3 wpisy", "5 wpisów". */
export const entryCount = (count: number) => `${count} ${pluralForm(count, 'wpis', 'wpisy', 'wpisów')}`;

/** Clock text used by History and the report: hh:mm:ss, whole seconds. */
export const clockDuration = (value: number) => {
  const seconds = Math.max(0, Math.floor(value));
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
};

/** The result line and its notes (pending sleep, running timer, entries outside the total), in the report's words. */
export function searchResultText(summary: Pick<SearchSummary, 'entries' | 'seconds' | 'pendingSeconds' | 'pendingEntries' | 'excludedEntries' | 'includesRunning'>) {
  const notes: string[] = [];
  if (summary.pendingEntries > 0) notes.push(`+ ${clockDuration(summary.pendingSeconds)} oczekuje na decyzję (${entryCount(summary.pendingEntries)} z uśpieniem)`);
  if (summary.includesRunning) notes.push('w tym trwający pomiar');
  if (summary.excludedEntries > 0) notes.push(`${entryCount(summary.excludedEntries)} poza sumą: niespójne dane, jak w raporcie`);
  return { line: `${entryCount(summary.entries.length)} · ${clockDuration(summary.seconds)}`, notes };
}
