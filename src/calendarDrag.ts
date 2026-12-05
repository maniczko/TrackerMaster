// DEV-38: moving and resizing calendar blocks (mouse and keyboard). Pure rules, no I/O.
//
// A drop only proposes new wall-clock values for the edit form's fields (start, end); the save goes through
// the same transactional correction as the DEV-26 form (save_entry_draft → apply_entry_draft), and the
// form's rules (formProblem) decide whether it may be sent. Only what the user changed changes:
// - move: the grabbed piece lands on the 15-minute grid and the entry keeps its exact length;
// - start/end handle: only that end moves to the grid; the other one is sent as it is shown (whole
//   seconds) and the backend keeps its stored instant (#58), so no second is lost or shifted silently.
import { Temporal } from '@js-temporal/polyfill';
import { formProblem, SLOT_MINUTES, wallInstant, wallValue } from './calendarEntry.ts';
import type { FormProblem, OtherEntry, WallProblem } from './calendarEntry.ts';

const DAY_MINUTES = 24 * 60;
/** Pointer travel (CSS px) before a press becomes a drag; less is a plain click (opens the form). */
export const DRAG_THRESHOLD_PX = 6;
/** Keyboard step of Alt+arrows. */
export const KEY_STEP_MINUTES = SLOT_MINUTES;

export type DragKind = 'move' | 'start' | 'end';
/** The dragged entry (finished, exact stored instants) and the piece of it that was grabbed (one day). */
export type DragEntry = { id: number; startMs: number; endMs: number };
export type DragPiece = { date: string; startMs: number; endMs: number };
export type DragFields = { start: string; end: string };
export type DragProposal =
  | { ok: true; fields: DragFields; startMs: number; endMs: number; changed: boolean }
  | { ok: false; problem: FormProblem };

/** The nearest quarter-hour of a wall-clock minute, kept within the day (0–1440). */
export function snapMinute(minute: number): number {
  return Math.min(DAY_MINUTES, Math.max(0, Math.round(minute / SLOT_MINUTES) * SLOT_MINUTES));
}

/** `datetime-local` value of a wall-clock minute (0–1440) of a day; 1440 is 00:00 of the next day. */
export function wallAt(date: string, minute: number): string {
  const whole = Math.round(minute);
  return Temporal.PlainDate.from(date).toPlainDateTime().add({ minutes: whole }).toString({ smallestUnit: 'second' });
}

const shortDate = (value: string) => { const [y, m, d] = value.slice(0, 10).split('-'); return `${Number(d)}.${m}.${y}`; };
function gridProblem(label: string, value: string, problem: WallProblem): FormProblem {
  const at = `${value.slice(11, 16)} w dniu ${shortDate(value)}`;
  const field = label === 'Rozpoczęcie' ? 'start' : 'end';
  if (problem === 'nonexistent') return { field, message: `${label}: godzina ${at} nie istnieje (zmiana czasu na letni). Upuść wpis w innym miejscu.` };
  if (problem === 'ambiguous') return { field, message: `${label}: godzina ${at} występuje dwa razy (zmiana czasu na zimowy), więc nie wiadomo, o którą chodzi. Upuść wpis w innym miejscu albo popraw go w formularzu.` };
  return { field, message: `${label}: nie można ustalić tej godziny. Upuść wpis w innym miejscu.` };
}

/**
 * New field values for a drop. `target.minute` is the wall-clock minute where the grabbed piece's top
 * (move), the start edge or the end edge lands on `target.date`; it is snapped to the grid here.
 */
export function dropFields(kind: DragKind, entry: DragEntry, piece: DragPiece, target: { date: string; minute: number }, zone: string):
  { fields: DragFields; startMs: number; endMs: number } | { problem: FormProblem } {
  const minute = snapMinute(target.minute);
  const wall = wallAt(target.date, minute);
  const at = wallInstant(wall, zone);
  if (!('ms' in at)) return { problem: gridProblem(kind === 'end' ? 'Zakończenie' : 'Rozpoczęcie', wall, at.problem) };
  if (kind === 'start') return { fields: { start: wall, end: wallValue(entry.endMs, zone) }, startMs: at.ms, endMs: entry.endMs };
  if (kind === 'end') return { fields: { start: wallValue(entry.startMs, zone), end: wall }, startMs: entry.startMs, endMs: at.ms };
  // Move: the grabbed piece's start goes to the grid; the whole entry shifts by the same real time.
  // Whole seconds are sent, so the start is a whole second and the length stays exact (see keyFields).
  const startMs = Math.floor((entry.startMs + at.ms - piece.startMs) / 1000) * 1000;
  const endMs = startMs + (entry.endMs - entry.startMs);
  return { fields: { start: wallValue(startMs, zone), end: wallValue(endMs, zone) }, startMs, endMs };
}

/** New field values for Alt+arrows: move by ±15 minutes or ±1 day (wall clock), or the end by ±15 minutes. */
export function keyFields(action: 'earlier' | 'later' | 'previousDay' | 'nextDay' | 'shorter' | 'longer', entry: DragEntry, zone: string):
  { fields: DragFields; startMs: number; endMs: number } | { problem: FormProblem } {
  const shift = (ms: number, change: { minutes?: number; days?: number }) => Temporal.PlainDateTime.from(wallValue(ms, zone)).add(change).toString({ smallestUnit: 'second' });
  if (action === 'shorter' || action === 'longer') {
    const wall = shift(entry.endMs, { minutes: action === 'longer' ? KEY_STEP_MINUTES : -KEY_STEP_MINUTES });
    const at = wallInstant(wall, zone);
    if (!('ms' in at)) return { problem: gridProblem('Zakończenie', wall, at.problem) };
    return { fields: { start: wallValue(entry.startMs, zone), end: wall }, startMs: entry.startMs, endMs: at.ms };
  }
  const change = action === 'earlier' ? { minutes: -KEY_STEP_MINUTES } : action === 'later' ? { minutes: KEY_STEP_MINUTES }
    : action === 'previousDay' ? { days: -1 } : { days: 1 };
  const wall = shift(entry.startMs, change);
  const at = wallInstant(wall, zone);
  if (!('ms' in at)) return { problem: gridProblem('Rozpoczęcie', wall, at.problem) };
  // The start keeps its shown seconds (whole seconds are sent); the length stays exact in real time, also
  // over a DST change, so the saved whole-second length equals today's (a start's milliseconds could add one).
  const startMs = at.ms;
  const endMs = startMs + (entry.endMs - entry.startMs);
  return { fields: { start: wallValue(startMs, zone), end: wallValue(endMs, zone) }, startMs, endMs };
}

/**
 * Checks proposed values with the edit form's rules (end after start, not in the future, no overlap, no
 * nonexistent or repeated hour). `changed` is false when the values are the ones shown now: nothing is saved.
 */
export function checkProposal(proposed: { fields: DragFields; startMs: number; endMs: number } | { problem: FormProblem },
  entry: DragEntry, zone: string, nowMs: number, others: readonly OtherEntry[]): DragProposal {
  if ('problem' in proposed) return { ok: false, problem: proposed.problem };
  const { fields } = proposed;
  const changed = fields.start !== wallValue(entry.startMs, zone) || fields.end !== wallValue(entry.endMs, zone);
  if (!changed) return { ok: true, fields, startMs: entry.startMs, endMs: entry.endMs, changed: false };
  const problem = formProblem({ start: fields.start, end: fields.end, description: '', zone, nowMs, entryId: entry.id, needsProject: false, projectId: null, others });
  if (problem) return { ok: false, problem };
  return { ok: true, fields, startMs: proposed.startMs, endMs: proposed.endMs, changed: true };
}

/** Wall-clock minute of the pointer in a day column (clamped to the day), for drags that leave the column. */
export function pointerMinute(offsetPx: number, heightPx: number): number {
  if (!(heightPx > 0)) return 0;
  return Math.min(DAY_MINUTES, Math.max(0, (offsetPx / heightPx) * DAY_MINUTES));
}

/** Whole seconds of the entry after the change, as the report counts them (for the announcement). */
export const proposalSeconds = (startMs: number, endMs: number) => Math.floor(endMs / 1000) - Math.floor(startMs / 1000);

/** What `canMove` reads from a calendar block (CalendarBlock in calendarModel.ts). */
export type MovableBlock = { entryId: number; kind: string; running: boolean; entryEndMs: number | null };

/** Ids of entries with any period in sleep_periods (sleep or idle, decided or not): their time does not change here. */
export function entriesWithPeriods(entries: readonly { id: number; sleep_periods?: readonly unknown[] }[]): Set<number> {
  return new Set(entries.filter(entry => (entry.sleep_periods?.length ?? 0) > 0).map(entry => entry.id));
}

export type CreateProposal =
  | { ok: true; date: string; startMinute: number; endMinute: number; fields: DragFields; startMs: number; endMs: number }
  | { ok: false; date: string; startMinute: number; endMinute: number; problem: FormProblem };

/**
 * Quarter-hour snapped drag-to-create range between two pointer minutes on `date`.
 * Enforces at least one 15-minute slot and validates future/overlap rules via `formProblem`.
 */
export function createProposal(
  date: string,
  anchorMinute: number,
  currentMinute: number,
  zone: string,
  nowMs: number,
  others: readonly OtherEntry[],
): CreateProposal {
  const low = Math.min(anchorMinute, currentMinute);
  const high = Math.max(anchorMinute, currentMinute);
  let startMinute = Math.min(DAY_MINUTES - SLOT_MINUTES, Math.max(0, Math.floor(low / SLOT_MINUTES) * SLOT_MINUTES));
  let endMinute = Math.min(DAY_MINUTES, Math.max(startMinute + SLOT_MINUTES, Math.ceil(high / SLOT_MINUTES) * SLOT_MINUTES));
  if (endMinute <= startMinute) {
    startMinute = Math.max(0, DAY_MINUTES - SLOT_MINUTES);
    endMinute = DAY_MINUTES;
  }
  const startWall = wallAt(date, startMinute);
  const endWall = wallAt(date, endMinute);
  const startAt = wallInstant(startWall, zone);
  if (!('ms' in startAt)) return { ok: false, date, startMinute, endMinute, problem: gridProblem('Rozpoczęcie', startWall, startAt.problem) };
  const endAt = wallInstant(endWall, zone);
  if (!('ms' in endAt)) return { ok: false, date, startMinute, endMinute, problem: gridProblem('Zakończenie', endWall, endAt.problem) };
  const fields = { start: startWall, end: endWall };
  const problem = formProblem({ start: startWall, end: endWall, description: '', zone, nowMs, entryId: null, needsProject: false, projectId: null, others });
  if (problem) return { ok: false, date, startMinute, endMinute, problem };
  return { ok: true, date, startMinute, endMinute, fields, startMs: startAt.ms, endMs: endAt.ms };
}

/**
 * Only a finished work entry without any sleep or idle period moves (the backend refuses time changes of an
 * entry with periods, ensure_no_sleep_periods). A running timer (also one with an open idle period, DEV-39),
 * a recovered or to-verify timer, pending sleep and every piece of an entry that has a non-work piece never do.
 */
export function canMove(block: MovableBlock, blocks: readonly MovableBlock[], withPeriods: ReadonlySet<number>, editable: boolean, busy: boolean): boolean {
  return editable && !busy && block.kind === 'work' && !block.running && block.entryEndMs !== null && !withPeriods.has(block.entryId)
    && !blocks.some(other => other.entryId === block.entryId && other.kind !== 'work');
}

/**
 * DEV-37 modes (1, 5 or 7 days): a move must still touch a day the view shows. The mouse reaches only the
 * shown columns; Alt+←/→ follows the same rule, so the ghost is always visible and a day outside the view
 * (another day in the 1-day view, the weekend in the 5-day view) is reached by the form or another view.
 */
export function inShownDays<T extends { startMs: number; endMs: number }>(proposed: T | { problem: FormProblem }, shown: readonly string[], zone: string): T | { problem: FormProblem } {
  if ('problem' in proposed) return proposed;
  const first = wallValue(proposed.startMs, zone).slice(0, 10);
  const last = wallValue(Math.max(proposed.startMs, proposed.endMs - 1), zone).slice(0, 10);
  if (shown.some(day => day >= first && day <= last)) return proposed;
  const label = `${Number(first.slice(8, 10))}.${first.slice(5, 7)}`;
  return { problem: { field: 'start', message: `Dzień ${label} nie jest pokazany w tym widoku. Przełącz kalendarz na ten dzień albo na tydzień, albo zmień datę w formularzu wpisu (kliknij wpis).` } };
}
