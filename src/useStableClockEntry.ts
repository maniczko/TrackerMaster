// The running entry the calendar gets from the main window snapshot, with an identity that changes only when its
// content does. App builds a new `snapshotActive` object in every render, and the clock renders it every second
// while a timer runs, so every memo keyed on that object ran again every second. In the week view one of them
// formatted a label for every entry of the report (20 000 in the E2E database, 1.3–2 s each time), which kept the
// main window's thread busy until its 2.5 s snapshot reads were dropped one after another (N1 flake, run 47619272031).
import { useMemo } from 'react';
import type { CalendarClockEntry } from './calendarModel.ts';

/** Every field of the running entry the calendar reads; equal keys mean equal content. */
export function clockEntryKey(entry: CalendarClockEntry | null): string {
  return entry ? JSON.stringify([entry.id, entry.project_id, entry.task_id, entry.started_at, entry.description, entry.billable,
    !!entry.recovered, !!entry.uncertain, !!entry.idle]) : '';
}

/** The same object for as long as the running entry's content stays the same (DEV-25 month view, N1 week view). */
export function useStableClockEntry(entry: CalendarClockEntry | null): CalendarClockEntry | null {
  const key = clockEntryKey(entry);
  return useMemo(() => entry, [key]);
}
