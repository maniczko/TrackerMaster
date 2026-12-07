/*
 * Premium phase 3, owner decision 5 (05.12.2026): History groups identical neighbouring entries, as Toggl does.
 * A group is presentation only: its total is the sum of its rows' report seconds, every entry keeps its own row (edit,
 * correction and deletion stay on the single entry), and nothing about the entries changes.
 * Only plain, finished, whole-day rows group: a running timer, an entry to verify, one with sleep or a hand-resolved
 * period, and a piece of an entry crossing midnight always keep their own visible row, so no warning hides in a group.
 */
import type { HistoryEntry, HistoryRow } from './reportDayModel';

export type GroupableEntry = HistoryEntry & {
  project_id: string | number; task_id: string | number | null; description: string; billable: boolean;
  duration_seconds?: number | null; recovered?: boolean; uncertain?: boolean; has_sleep?: boolean; manually_resolved?: boolean;
  /** Finished entries carry their sleep as periods, not as has_sleep. */
  sleep_periods?: readonly unknown[];
};

export type HistoryGroup<E extends GroupableEntry> = {
  kind: 'group';
  /** Stable while newer identical entries join: the oldest entry's id. */
  key: string;
  /** Newest first, as in the day. */
  rows: HistoryRow<E>[];
  seconds: number;
  /** Clock range of the group: start of the oldest row, end of the newest. */
  start: string; end: string;
  /** The entry "Wznów" continues: the newest one. */
  newest: E;
};
export type HistoryItem<E extends GroupableEntry> = { kind: 'row'; row: HistoryRow<E> } | HistoryGroup<E>;

/** The entry fields that make two entries "the same work". */
export const groupSignature = (entry: GroupableEntry) =>
  JSON.stringify([String(entry.project_id), entry.task_id === null ? null : String(entry.task_id), entry.description, entry.billable]);

export function groupable<E extends GroupableEntry>(row: HistoryRow<E>, runningId: string | number | null | undefined): boolean {
  const entry = row.entry;
  return row.part === 'whole' && row.seconds !== null && entry.ended_at !== null
    && entry.duration_seconds !== null && entry.duration_seconds !== undefined
    && !entry.recovered && !entry.uncertain && !entry.has_sleep && !entry.manually_resolved && !entry.sleep_periods?.length
    && (runningId === null || runningId === undefined || String(entry.id) !== String(runningId));
}

/** Groups runs of two or more neighbouring identical rows of one day; every other row stays as it is, in order. */
export function groupHistoryRows<E extends GroupableEntry>(rows: readonly HistoryRow<E>[], runningId?: string | number | null): HistoryItem<E>[] {
  const items: HistoryItem<E>[] = [];
  let run: HistoryRow<E>[] = [];
  const flush = () => {
    if (run.length >= 2) {
      const byStart = [...run].sort((a, b) => Date.parse(a.entry.started_at) - Date.parse(b.entry.started_at));
      const oldest = byStart[0], newest = byStart[byStart.length - 1];
      items.push({
        kind: 'group', key: String(oldest.entry.id), rows: run,
        seconds: run.reduce((sum, row) => sum + (row.seconds ?? 0), 0),
        start: oldest.start, end: newest.end, newest: newest.entry,
      });
    } else for (const row of run) items.push({ kind: 'row', row });
    run = [];
  };
  for (const row of rows) {
    if (!groupable(row, runningId)) { flush(); items.push({ kind: 'row', row }); continue; }
    if (run.length && groupSignature(run[0].entry) !== groupSignature(row.entry)) flush();
    run.push(row);
  }
  flush();
  return items;
}
