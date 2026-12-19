import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { CalendarClockEntry, CalendarSpan } from './calendarModel';
import type { ReportCatalog, ReportScope } from './reportScope';
import type { AllClientsReport } from './useAllClientsReport';
import type { EditorCloseRequest } from './App';
import { resolveCalendarShortcut } from './keyboardShortcuts';
import CalendarWeek from './CalendarWeek';
import CalendarMonth from './CalendarMonth';
import { weekJumpAfter } from './calendarModel';
import type { WeekJump } from './calendarModel';

// DEV-25 / DEV-34 / DEV-37: the calendar shell with Dzień | 5 dni | Tydzień | Miesiąc modes sharing the report read,
// filters, drill-down hooks and live clock; the month leads to the week of a chosen day.
export type CalendarRestore = {
  key: number;
  mode: CalendarSpan | 'month';
  week?: string;
  month?: string;
  selectedDate?: string | null;
};

type Props = {
  report: AllClientsReport; catalog: ReportCatalog; loaded: boolean; now: number;
  snapshotActive: CalendarClockEntry | null; snapshotFresh: boolean;
  /** DEV-26: the timeline views add and edit entries; the month stays read only. */
  editable: boolean; onEntrySaved: () => Promise<void>;
  closeReady: boolean; closeRequest: EditorCloseRequest | null;
  onResolveClose: (requestId: number, proceed: boolean) => Promise<void>;
  onEditorState: (open: boolean, dirty: boolean) => void | Promise<void>;
  backButton?: ReactNode;
  restore?: CalendarRestore | null;
  onMonthToWeek?: (date: string, fromMonth?: string) => void;
  onOpenReport?: (date: string, scope: ReportScope, state: { mode: CalendarSpan | 'month'; week?: string; month?: string; selectedDate?: string | null }) => void;
};
type Mode = CalendarSpan | 'month';
const MODE_KEY = 'trackermaster.calendar.mode.v1';
const readMode = (): Mode => {
  try {
    const saved = window.localStorage.getItem(MODE_KEY);
    return saved === 'day' || saved === 'five' || saved === 'week' || saved === 'month' ? saved : 'week';
  } catch { return 'week'; }
};

export default function CalendarShell({ closeReady, closeRequest, onResolveClose, onEditorState, backButton, restore, onMonthToWeek, onOpenReport, ...shared }: Props) {
  const [mode, setMode] = useState<Mode>(readMode);
  const [weekJump, setWeekJump] = useState<WeekJump>(null);
  function show(next: Mode, jumpDate?: string) {
    setWeekJump(prev => weekJumpAfter(prev, next, jumpDate));
    setMode(next);
    try { window.localStorage.setItem(MODE_KEY, next); } catch { /* convenience only */ }
  }
  const shortcutRef = useRef({ mode, show });
  shortcutRef.current = { mode, show };
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const overlayOpen = Boolean(document.querySelector('dialog[open], [role="alertdialog"], [role="menu"]:not([hidden]), .calendar-details'));
      const action = resolveCalendarShortcut(event, { overlayOpen, mode: shortcutRef.current.mode, hasFocusedBlock: false });
      if (action === 'mode-day') { event.preventDefault(); shortcutRef.current.show('day'); }
      else if (action === 'mode-five') { event.preventDefault(); shortcutRef.current.show('five'); }
      else if (action === 'mode-week') { event.preventDefault(); shortcutRef.current.show('week'); }
      else if (action === 'mode-month') { event.preventDefault(); shortcutRef.current.show('month'); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useEffect(() => {
    if (!restore?.key) return;
    if (restore.week) setWeekJump(prev => ({ key: (prev?.key ?? 0) + 1, date: restore.week! }));
    setMode(restore.mode);
    try { window.localStorage.setItem(MODE_KEY, restore.mode); } catch { /* convenience only */ }
  }, [restore?.key]);
  const viewSwitch = <div className="calendar-mode" role="group" aria-label="Zakres kalendarza">
    <button type="button" aria-pressed={mode === 'day'} onClick={() => show('day')}>Dzień</button>
    <button type="button" aria-pressed={mode === 'five'} onClick={() => show('five')}>5 dni</button>
    <button type="button" aria-pressed={mode === 'week'} onClick={() => show('week')}>Tydzień</button>
    <button type="button" aria-pressed={mode === 'month'} onClick={() => show('month')}>Miesiąc</button>
  </div>;
  return mode === 'month'
    ? <CalendarMonth {...shared} backButton={backButton} viewSwitch={viewSwitch}
      initialRestore={restore ? { key: restore.key, month: restore.month, selected: restore.selectedDate } : undefined}
      onOpenWeek={(date, fromMonth) => { onMonthToWeek?.(date, fromMonth); show('week', date); }}
      onOpenReport={onOpenReport ? (date, scope, state) => onOpenReport(date, scope, { mode: 'month', ...state }) : undefined} />
    : <CalendarWeek key={weekJump?.key ?? 0} {...shared} closeReady={closeReady} closeRequest={closeRequest} onResolveClose={onResolveClose} onEditorState={onEditorState}
      backButton={backButton} span={mode} initialWeek={weekJump?.date} viewSwitch={viewSwitch}
      onOpenReport={onOpenReport ? (date, scope, week) => onOpenReport(date, scope, { mode, week }) : undefined} />;
}
