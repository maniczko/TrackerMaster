// The running entry the calendar gets from the main window snapshot, with an identity that changes only when its
// content does. App builds a new `snapshotActive` object in every render, and the clock renders it every second
// while a timer runs, so every memo keyed on that object ran again every second. In the week view one of them
// formatted a label for every entry of the report (20 000 in the E2E database, 1.3–2 s each time), which kept the
// main window's thread busy until its 2.5 s snapshot reads were dropped one after another (N1 flake, run 47619272031).
import { useMemo } from 'react';
import type { CalendarClockEntry } from './calendarModel.ts';

/**
 * Every field of the running entry, by name; equal keys mean equal content. `satisfies` lists all fields of
 * CalendarClockEntry, so adding a field to the type without adding it here fails `tsc -b` (npm run build, CI):
 * a field left out of the key would let the memo below keep an entry with stale content.
 */
export function clockEntryKey(entry: CalendarClockEntry | null): string {
  if (!entry) return '';
  return JSON.stringify({
    id: entry.id, project_id: entry.project_id, task_id: entry.task_id, started_at: entry.started_at,
    description: entry.description, billable: entry.billable,
    // Optional flags: missing and false are the same content.
    recovered: !!entry.recovered, uncertain: !!entry.uncertain, idle: !!entry.idle,
  } satisfies Record<keyof CalendarClockEntry, unknown>);
}

/** The same object for as long as the running entry's content stays the same (DEV-25 month view, N1 week view). */
export function useStableClockEntry(entry: CalendarClockEntry | null): CalendarClockEntry | null {
  const key = clockEntryKey(entry);
  // Keyed on the content, not on `entry` (react-hooks/exhaustive-deps would ask for it): the object's identity is
  // what changes every second. The key covers every field (see clockEntryKey), so the returned entry is never stale.
  return useMemo(() => entry, [key]);
}
