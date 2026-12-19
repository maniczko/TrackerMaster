import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { calendarReturnDate, calendarWeek, clockText, DAY_MINUTES, MIN_BLOCK_PX, newEntryDay, pieceRange, rangeHeading, shiftDate, shiftWeek, validCalendarDate, weekStartOf } from './calendarModel';
import type { CalendarBillable, CalendarBlock, CalendarClockEntry, CalendarFilter, CalendarSpan, CalendarWeek as CalendarWeekView } from './calendarModel';
import { formatDuration as duration } from './reportCsv';
import { dateInZone } from './reportTime';
import { sentence } from './messageText';
import { allReportClients, resolveReportScope } from './reportScope';
import type { ReportCatalog, ReportScope } from './reportScope';
import type { AllClientsReport } from './useAllClientsReport';
import CalendarFilters from './CalendarFilters';
import CalendarEntryDialog from './CalendarEntryDialog';
import type { CalendarEntryRequest } from './CalendarEntryDialog';
import { defaultEnd, duplicateRange, keyboardRange, minuteAt, otherEntries, slotStart } from './calendarEntry';
import { createProposal, DRAG_THRESHOLD_PX, pointerMinute } from './calendarDrag';
import type { CreateProposal } from './calendarDrag';
import { resolveCalendarShortcut } from './keyboardShortcuts';
import { useCalendarMove } from './useCalendarMove';
import type { EditorCloseRequest } from './App';
import { readSavedState, save } from './calendarSaved';
export { readSavedState, readSaved, save } from './calendarSaved';
export type { Saved, SavedRead } from './calendarSaved';
import './calendar.css';

type Props = {
  report: AllClientsReport; catalog: ReportCatalog; loaded: boolean; now: number;
  snapshotActive: CalendarClockEntry | null; snapshotFresh: boolean;
  /** DEV-25 / DEV-37: open on this day/week; timeline span (day | five | week). */
  initialWeek?: string; viewSwitch?: ReactNode; backButton?: ReactNode; span?: CalendarSpan;
  onOpenReport?: (date: string, scope: ReportScope, currentWeek: string | undefined) => void;
  /** DEV-26: adding and editing is possible (data current, no other write running). */
  editable: boolean;
  /** DEV-26: after a saved entry; refreshes the shared data (calendar, History, report). Throws when the refresh fails. */
  onEntrySaved: () => Promise<void>;
  closeReady: boolean; closeRequest: EditorCloseRequest | null;
  onResolveClose: (requestId: number, proceed: boolean) => Promise<void>;
  onEditorState: (open: boolean, dirty: boolean) => void | Promise<void>;
};
/** DEV-26: finished work blocks open the edit form; running, sleep-to-decide and to-verify ones only show details. */
const editableBlock = (block: CalendarBlock, all: readonly CalendarBlock[]) => block.kind === 'work' && !block.running && block.entryEndMs !== null
  && !all.some(other => other.entryId === block.entryId && other.kind !== 'work');

// 40 px/h default (~10.5 h visible at 1280×720); user can zoom to 60 or 80 px/h for fine 15-min editing.
const ZOOM_LEVELS = [40, 60, 80] as const;
type HourPx = (typeof ZOOM_LEVELS)[number];
const ZOOM_LABELS: Record<HourPx, { short: string; title: string }> = {
  40: { short: 'S', title: 'Skala godzin: kompaktowa (40 px/h)' },
  60: { short: 'M', title: 'Skala godzin: średnia (60 px/h)' },
  80: { short: 'L', title: 'Skala godzin: duża (80 px/h)' },
};
const ZOOM_KEY = 'trackermaster.calendar.zoom.v1';
const readZoom = (): HourPx => {
  try {
    const value = Number(window.localStorage.getItem(ZOOM_KEY));
    return value === 60 || value === 80 ? value : 40;
  } catch { return 40; }
};
/** Smallest height of the scrolling grid when the window is very low; the page scrolls below that. */
const MIN_GRID_PX = 240;
const weekday = new Intl.DateTimeFormat('pl-PL', { weekday: 'short', timeZone: 'UTC' });
const dayNumber = new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'numeric', timeZone: 'UTC' });
const utc = (date: string) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const fullDate = (ms: number, zone: string) => new Intl.DateTimeFormat('pl-PL', { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(ms);
const kindLabel = { work: '', pending: 'Uśpienie do rozstrzygnięcia, nie wliczone do sum', unverified: 'Pomiar do weryfikacji, nie wliczony do sum' };

/** PR #83 review B1: pending sleep periods of this week on days the 5-day or 1-day view does not show. */
const pendingOutside = (view: CalendarWeekView) => view.outsidePendingPeriodCount;

function scopeNote(filtered: boolean, zone: string | undefined): string {
  return `${filtered ? 'Sumy dotyczą wybranych filtrów, tak jak raport z tymi samymi filtrami.' : 'Sumy dla wszystkich klientów, tak jak w raporcie.'} Dni w strefie raportu${zone ? ` (${zone})` : ''}. Uśpienie do rozstrzygnięcia i pomiar do weryfikacji nie wliczają się do sum. Kliknij puste miejsce albo przeciągnij po siatce, aby dodać wpis; kliknij wpis, aby zmienić projekt, opis, godziny, wznowić, duplikować lub usunąć. Skróty: N nowy wpis, T dziś, [ ] zmiana okresu, 1–4 tryb, +/− zoom; na bloku: Alt+strzałki, R wznów, D duplikuj, Delete usuń (? pełna lista).`;
}

function blockLabel(block: CalendarBlock): string {
  const state = block.kind !== 'work' ? kindLabel[block.kind] : block.running ? `w trakcie, ${duration(block.seconds)} w tym dniu` : duration(block.seconds);
  return `${block.title} — ${block.path}, ${pieceRange(block)}, ${state}`;
}

export default function CalendarWeek({ report, catalog, loaded, now, snapshotActive, snapshotFresh, initialWeek, viewSwitch, backButton, span = 'week', onOpenReport, editable, onEntrySaved, closeReady, closeRequest, onResolveClose, onEditorState }: Props) {
  const [initialRead] = useState(readSavedState);
  const saved = initialRead.saved;
  const zone = report.read?.data.time_zone;
  const today = zone ? (() => { try { return dateInZone(now, zone); } catch { return null; } })() : null;
  const initialValid = initialWeek && validCalendarDate(initialWeek) ? initialWeek : undefined;
  const [week, setWeek] = useState<string | null>(initialValid ? weekStartOf(initialValid) : saved.week ?? null);
  const [anchorDate, setAnchorDate] = useState<string | null>(initialValid ?? null);
  const [scope, setScope] = useState<ReportScope>(saved.scope ?? allReportClients);
  const [billable, setBillable] = useState<CalendarBillable>(saved.billable ?? 'all');
  const [savedCorrupt, setSavedCorrupt] = useState(initialRead.corrupt);
  const [selected, setSelected] = useState<string | null>(null);
  const [scopeNotice, setScopeNotice] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [gridHeight, setGridHeight] = useState<number | null>(null);
  const [hourPx, setHourPx] = useState<HourPx>(readZoom);
  const minutePx = hourPx / 60;
  const minMinutes = Math.ceil(MIN_BLOCK_PX / minutePx);
  const shownWeek = week ?? (today ? weekStartOf(today) : null);
  const shownDay = shownWeek
    ? (anchorDate && validCalendarDate(anchorDate) && weekStartOf(anchorDate) === shownWeek
        ? anchorDate
        : today && weekStartOf(today) === shownWeek ? today : shownWeek)
    : null;
  const blockRefs = useRef(new Map<string, HTMLButtonElement>());
  const body = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef('');
  // DEV-26: the add/edit form, the control that opened it (focus returns there) and the message after it.
  const [entryForm, setEntryForm] = useState<CalendarEntryRequest | null>(null);
  const [entryFormKey, setEntryFormKey] = useState(0);
  const [entryNote, setEntryNote] = useState<{ text: string; problem: boolean } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const resumeLock = useRef(false);
  // V1.1: drag-to-create on empty grid columns.
  const createDrag = useRef<{ date: string; pointerId: number; x: number; y: number; anchorMinute: number; active: boolean; node: HTMLElement } | null>(null);
  const swallowCreateClick = useRef(false);
  const [creating, setCreating] = useState<CreateProposal | null>(null);

  useEffect(() => { if (!savedCorrupt && shownWeek) save({ week: shownWeek, scope, billable }); }, [savedCorrupt, shownWeek, scope, billable]);

  const resolved = useMemo(() => resolveReportScope(scope, catalog), [scope, catalog]);
  const filter: CalendarFilter = { scope, billable };
  const view = useMemo(() => {
    if (savedCorrupt || !report.read || !shownWeek || resolved.problem) return null;
    try { return calendarWeek({ data: report.read.data, catalog, filter, weekStart: shownWeek, now, snapshotActive, snapshotFresh, minMinutes, span, anchorDate: shownDay ?? undefined }); }
    catch { return null; }
  }, [savedCorrupt, report.read, catalog, scope, billable, shownWeek, shownDay, span, now, snapshotActive, snapshotFresh, resolved.problem, minMinutes]);
  const blocks = view ? view.days.flatMap(day => day.blocks) : [];
  const chosen = blocks.find(block => block.key === selected) ?? null;
  const filtered = scope.clientId !== null || billable !== 'all';
  const createOthers = useMemo(
    () => (report.read && view ? otherEntries(report.read.data.entries, snapshotActive ?? report.read.data.active, view.zone) : []),
    [report.read, snapshotActive, view?.zone],
  );
  // DEV-38: drag, resize and Alt+arrows; saved through the same correction as the form.
  const move = useCalendarMove({ view, blocks, data: report.read?.data, editable: editable && !entryForm && !creating, now, active: snapshotActive, canvas, body,
    minutePx, minBlockPx: MIN_BLOCK_PX, onSaved: message => entrySaved(message), onOutcome: () => setEntryNote(null) });

  // Scroll once per range: today to two hours before now, other dates to about 08:00; keep scroll minute when zooming.
  useLayoutEffect(() => {
    if (!view || !body.current) return;
    const pendingMinute = body.current.dataset.pendingScrollMinute;
    if (pendingMinute !== undefined) {
      delete body.current.dataset.pendingScrollMinute;
      body.current.scrollTop = Math.max(0, Number(pendingMinute) * minutePx);
      return;
    }
    const scrollKey = `${span}:${view.from}`;
    if (scrolledFor.current === scrollKey) return;
    scrolledFor.current = scrollKey;
    const minute = view.nowMinute !== null ? view.nowMinute - 120 : 8 * 60 - 30;
    body.current.scrollTop = Math.max(0, minute) * minutePx;
  });
  // The grid fills the rest of the window and scrolls inside; the day header stays on top (sticky).
  // Re-fit when the grid first appears (the calendar may mount before the data, PR #78 U1) and
  // whenever the layout above it changes (alerts, notes, toolbar wrapping), not only on resize.
  const gridShown = loaded && !report.failed && !!report.read && !!view;
  // Every message rendered above the grid; a change moves the grid's top.
  const above = [scopeNotice, entryNote?.text, savedCorrupt, resolved.problem,
    view ? view.excludedEntryIds.length > 0 || view.missingRelations : null, view ? view.overlapEntryIds.length > 0 : null,
    view ? view.pendingPeriodCount > 0 : null, view?.unverifiedActive, view ? pendingOutside(view) > 0 : null].join('|');
  const fit = useCallback(() => {
    const node = body.current;
    if (!node) return;
    const top = node.getBoundingClientRect().top + window.scrollY;
    const card = node.closest('.calendar');
    const main = node.closest('main');
    const below = card ? card.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom : 0;
    const mainBottom = main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
    const next = Math.max(MIN_GRID_PX, Math.floor(window.innerHeight - top - below - mainBottom - 2));
    setGridHeight(current => current === next ? current : next);
  }, []);
  useLayoutEffect(() => { if (gridShown) fit(); }, [gridShown, above, fit]);
  useLayoutEffect(() => {
    if (!gridShown) return;
    let frame = 0;
    window.addEventListener('resize', fit);
    // Deferred (a task, not a frame) so a fit never runs inside the observer's own layout pass.
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      window.clearTimeout(frame);
      frame = window.setTimeout(fit, 0);
    }) : null;
    const card = body.current?.closest('.calendar');
    observer?.observe(document.body);
    if (card) observer?.observe(card);
    return () => { window.removeEventListener('resize', fit); observer?.disconnect(); window.clearTimeout(frame); };
  }, [gridShown, fit]);
  useEffect(() => { if (chosen) dialog.current?.focus(); }, [chosen?.key]);
  useEffect(() => { if (selected && !chosen) setSelected(null); }, [selected, chosen]);

  function close() {
    const key = selected;
    setSelected(null);
    if (key) window.setTimeout(() => blockRefs.current.get(key)?.focus(), 0);
  }
  function onDialogKey(event: ReactKeyboardEvent) { if (event.key === 'Escape') { event.preventDefault(); close(); } }
  function go(next: string | null) {
    setSelected(null);
    if (next === null) { setWeek(null); setAnchorDate(today); return; }
    setAnchorDate(next);
    setWeek(weekStartOf(next));
  }
  function changeZoom(nextPx: HourPx) {
    if (nextPx === hourPx) return;
    if (body.current) {
      body.current.dataset.pendingScrollMinute = String(body.current.scrollTop / minutePx);
    }
    setHourPx(nextPx);
    try { window.localStorage.setItem(ZOOM_KEY, String(nextPx)); } catch { /* convenience only */ }
  }
  function openForm(request: CalendarEntryRequest, from: HTMLElement | null) {
    if (!editable || entryForm) return;
    if (!closeReady) { setEntryNote({ text: 'Ochrona edycji nie jest jeszcze dostępna. Spróbuj otworzyć formularz ponownie.', problem: true }); return; }
    opener.current = from; setSelected(null); setEntryNote(null); setEntryFormKey(k => k + 1); setEntryForm(request);
  }
  function closeForm(note?: string) {
    setEntryForm(null);
    if (note) setEntryNote({ text: note, problem: false });
    const from = opener.current;
    opener.current = null;
    window.setTimeout(() => (from?.isConnected ? from : addButton.current)?.focus(), 0);
  }
  async function entrySaved(message: string) {
    try { await onEntrySaved(); setEntryNote({ text: message, problem: false }); }
    catch (error) { setEntryNote({ text: `${message} Nie udało się odświeżyć widoku: ${String(error)} Odśwież dane w widoku Timer.`, problem: true }); }
  }
  function openBlock(block: CalendarBlock, node: HTMLElement) {
    if (editableBlock(block, blocks)) openForm({ mode: 'edit', entryId: block.entryId }, node);
    else setSelected(block.key === selected ? null : block.key);
  }
  function addAt(date: string, event: ReactMouseEvent<HTMLDivElement>) {
    const swallowed = swallowCreateClick.current;
    swallowCreateClick.current = false;
    if (swallowed || move.consumeClick() || !view || (event.target as Element).closest('.calendar-block')) return;
    const box = event.currentTarget.getBoundingClientRect();
    const minute = minuteAt(event.clientY - box.top, box.height);
    if (minute === null) return;
    const start = slotStart(date, minute);
    openForm({ mode: 'new', start, end: defaultEnd(start, view.zone) }, null);
  }

  function startCreate(date: string, event: ReactPointerEvent<HTMLDivElement>) {
    swallowCreateClick.current = false;
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || !editable || entryForm || !view
      || createDrag.current || (event.target as Element).closest('.calendar-block')) return;
    const box = event.currentTarget.getBoundingClientRect();
    const anchorMinute = pointerMinute(event.clientY - box.top, box.height);
    createDrag.current = { date, pointerId: event.pointerId, x: event.clientX, y: event.clientY, anchorMinute, active: false, node: event.currentTarget };
  }

  useEffect(() => {
    const cancelCreate = () => {
      const current = createDrag.current;
      createDrag.current = null;
      if (current?.active) {
        swallowCreateClick.current = true;
        window.setTimeout(() => { swallowCreateClick.current = false; }, 0);
      }
      setCreating(null);
    };
    function onMove(event: PointerEvent) {
      const current = createDrag.current;
      if (!current || event.pointerId !== current.pointerId || !view) return;
      if (!current.active) {
        if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < DRAG_THRESHOLD_PX) return;
        current.active = true;
        try { current.node.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
      }
      event.preventDefault();
      const area = body.current?.getBoundingClientRect();
      if (area && body.current) {
        const head = body.current.querySelector('.calendar-head')?.getBoundingClientRect().bottom ?? area.top;
        if (event.clientY < Math.max(area.top, head, 0) + 32) body.current.scrollTop -= 12;
        else if (event.clientY > Math.min(area.bottom, window.innerHeight) - 32) body.current.scrollTop += 12;
      }
      const box = current.node.getBoundingClientRect();
      const minute = pointerMinute(event.clientY - box.top, box.height);
      setCreating(createProposal(current.date, current.anchorMinute, minute, view.zone, now, createOthers));
    }
    function onUp(event: PointerEvent) {
      const current = createDrag.current;
      if (!current || event.pointerId !== current.pointerId) return;
      createDrag.current = null;
      if (current.active) {
        try { current.node.releasePointerCapture(current.pointerId); } catch { /* already released */ }
      }
      if (!current.active || !view) { setCreating(null); return; }
      swallowCreateClick.current = true;
      window.setTimeout(() => { swallowCreateClick.current = false; }, 0);
      const box = current.node.getBoundingClientRect();
      const proposal = createProposal(current.date, current.anchorMinute, pointerMinute(event.clientY - box.top, box.height), view.zone, now, createOthers);
      setCreating(null);
      if (proposal.ok) {
        openForm({ mode: 'new', start: proposal.fields.start, end: proposal.fields.end }, null);
      } else {
        setEntryNote({ text: proposal.problem.message, problem: true });
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && createDrag.current) { event.preventDefault(); event.stopPropagation(); cancelCreate(); }
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancelCreate);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancelCreate);
      window.removeEventListener('keydown', onKey, true);
    };
  });

  const weekShortcutRef = useRef({
    view, editable, span, shownWeek, shownDay, today, now, hourPx, blocks, chosen, entryForm, creating,
    movingKey: move.movingKey, catalog, report, snapshotActive, createOthers,
    go, changeZoom, openForm, entrySaved, setEntryNote,
  });
  weekShortcutRef.current = {
    view, editable, span, shownWeek, shownDay, today, now, hourPx, blocks, chosen, entryForm, creating,
    movingKey: move.movingKey, catalog, report, snapshotActive, createOthers,
    go, changeZoom, openForm, entrySaved, setEntryNote,
  };
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const c = weekShortcutRef.current;
      const activeBlockEl = document.activeElement instanceof HTMLElement ? document.activeElement.closest('.calendar-block') : null;
      const focusedKey = activeBlockEl?.getAttribute('data-block-key') ?? null;
      const focusedBlock = focusedKey ? c.blocks.find(b => b.key === focusedKey) ?? null : null;
      const overlayOpen = Boolean(
        c.entryForm || c.chosen || c.creating || c.movingKey
        || document.querySelector('dialog[open], [role="alertdialog"], [role="menu"]:not([hidden])'),
      );
      const action = resolveCalendarShortcut(event, { overlayOpen, mode: c.span, hasFocusedBlock: Boolean(focusedBlock) });
      if (!action) return;

      if (action === 'new-entry' && c.view && c.editable && c.shownWeek) {
        event.preventDefault();
        const origin = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement : addButton.current;
        c.openForm(
          { mode: 'new', ...keyboardRange(c.shownWeek, c.today, c.now, c.view.zone, c.span === 'day' ? c.shownDay ?? undefined : undefined) },
          origin,
        );
      } else if (action === 'go-today' && c.today && !(c.span === 'day' ? c.shownDay === c.today : !!c.shownWeek && weekStartOf(c.today) === c.shownWeek)) {
        event.preventDefault();
        c.go(null);
      } else if (action === 'prev-range') {
        if (c.span === 'day' && c.shownDay) { event.preventDefault(); c.go(shiftDate(c.shownDay, -1)); }
        else if (c.shownWeek) { event.preventDefault(); c.go(shiftWeek(c.shownWeek, -1)); }
      } else if (action === 'next-range') {
        if (c.span === 'day' && c.shownDay) { event.preventDefault(); c.go(shiftDate(c.shownDay, 1)); }
        else if (c.shownWeek) { event.preventDefault(); c.go(shiftWeek(c.shownWeek, 1)); }
      } else if (action === 'zoom-in') {
        const idx = ZOOM_LEVELS.indexOf(c.hourPx);
        if (idx < ZOOM_LEVELS.length - 1) { event.preventDefault(); c.changeZoom(ZOOM_LEVELS[idx + 1]); }
      } else if (action === 'zoom-out') {
        const idx = ZOOM_LEVELS.indexOf(c.hourPx);
        if (idx > 0) { event.preventDefault(); c.changeZoom(ZOOM_LEVELS[idx - 1]); }
      } else if (focusedBlock && (action === 'resume-block' || action === 'duplicate-block' || action === 'delete-block')) {
        event.preventDefault();
        if (!c.editable) return;
        if (action === 'resume-block') {
          if (resumeLock.current) return;
          if (focusedBlock.running || focusedBlock.entryEndMs === null) {
            c.setEntryNote({ text: 'Trwający pomiar już działa.', problem: true });
            return;
          }
          if (c.snapshotActive?.recovered || c.snapshotActive?.uncertain) {
            c.setEntryNote({ text: 'Najpierw rozlicz aktywny pomiar w widoku Timer.', problem: true });
            return;
          }
          const reportEntry = c.report.read?.data.entries.find(item => item.id === focusedBlock.entryId);
          const project = c.catalog.projects.find(item => String(item.id) === String(reportEntry?.project_id));
          const client = project ? c.catalog.clients.find(item => String(item.id) === String(project.client_id)) : undefined;
          const task = reportEntry?.task_id != null ? c.catalog.tasks.find(item => String(item.id) === String(reportEntry.task_id)) : undefined;
          if (!reportEntry || !project || !client || client.archived || project.archived || task?.archived) {
            c.setEntryNote({ text: 'Zarchiwizowanego projektu lub klienta nie można wznowić.', problem: true });
            return;
          }
          resumeLock.current = true;
          void invoke('resume_entry', {
            sourceId: focusedBlock.entryId,
            expectedActiveId: c.snapshotActive ? Number(c.snapshotActive.id) : null,
          })
            .then(() => c.entrySaved('Pomiar wznowiony.'))
            .catch(error => { c.setEntryNote({ text: `Nie wznowiono: ${sentence(error)}`, problem: true }); })
            .finally(() => { resumeLock.current = false; });
        } else if (action === 'duplicate-block') {
          if (!c.report.read || !c.view) return;
          if (!editableBlock(focusedBlock, c.blocks)) {
            c.setEntryNote({ text: focusedBlock.running ? 'Trwającego pomiaru nie można duplikować.' : 'Wpis wymaga rozstrzygnięcia przed duplikacją.', problem: true });
            return;
          }
          const reportEntry = c.report.read.data.entries.find(item => item.id === focusedBlock.entryId);
          const project = c.catalog.projects.find(item => String(item.id) === String(reportEntry?.project_id));
          const client = project ? c.catalog.clients.find(item => String(item.id) === String(project.client_id)) : undefined;
          const task = reportEntry?.task_id != null ? c.catalog.tasks.find(item => String(item.id) === String(reportEntry.task_id)) : undefined;
          const range = duplicateRange(focusedBlock.entryStartMs, focusedBlock.entryEndMs!, c.now, c.view.zone, c.createOthers);
          c.openForm({
            mode: 'new',
            start: range.start,
            end: range.end,
            clientId: client?.archived ? '' : (client ? String(client.id) : ''),
            projectId: project?.archived || client?.archived ? '' : (project ? String(project.id) : ''),
            taskId: task?.archived || project?.archived || client?.archived ? '' : (task ? String(task.id) : ''),
            description: reportEntry?.description ?? '',
            billable: focusedBlock.billable,
          }, activeBlockEl as HTMLElement);
        } else if (action === 'delete-block') {
          if (!editableBlock(focusedBlock, c.blocks)) {
            c.setEntryNote({ text: focusedBlock.running ? 'Trwającego pomiaru nie można usunąć w kalendarzu.' : 'Wpis z okresami uśpienia nie może zostać usunięty z kalendarza.', problem: true });
            return;
          }
          c.openForm({ mode: 'edit', entryId: focusedBlock.entryId, initialConfirmDelete: true }, activeBlockEl as HTMLElement);
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const zoomSwitch = <div className="calendar-zoom" role="group" aria-label="Skala godzin">
    {ZOOM_LEVELS.map(px => <button key={px} type="button" aria-pressed={hourPx === px} title={ZOOM_LABELS[px].title} onClick={() => changeZoom(px)}>{ZOOM_LABELS[px].short}</button>)}
  </div>;
  const creatingText = creating
    ? creating.ok
      ? `Nowy wpis: ${creating.fields.start.slice(11, 16)}–${creating.fields.end.slice(11, 16)} (${duration(Math.round((creating.endMs - creating.startMs) / 1000))}). Puść, aby utworzyć; Esc anuluje.`
      : creating.problem.message
    : '';

  return <section className="card calendar" aria-label="Kalendarz">
    <div className="calendar-toolbar">
      <div className="calendar-bar">
        {backButton}
        <div className="calendar-nav" role="group" aria-label={span === 'day' ? 'Wybór dnia' : 'Wybór tygodnia'}>
          <button type="button" className="secondary" aria-label={span === 'day' ? 'Poprzedni dzień' : 'Poprzedni tydzień'} title="Poprzedni okres ([)" disabled={span === 'day' ? !shownDay : !shownWeek}
            onClick={() => { if (span === 'day' && shownDay) go(shiftDate(shownDay, -1)); else if (shownWeek) go(shiftWeek(shownWeek, -1)); }}>‹</button>
          <button type="button" className="secondary" aria-label={span === 'day' ? 'Następny dzień' : 'Następny tydzień'} title="Następny okres (])" disabled={span === 'day' ? !shownDay : !shownWeek}
            onClick={() => { if (span === 'day' && shownDay) go(shiftDate(shownDay, 1)); else if (shownWeek) go(shiftWeek(shownWeek, 1)); }}>›</button>
          <button type="button" className="secondary" title="Przejdź do Dziś (T)" disabled={!today || (span === 'day' ? shownDay === today : !!shownWeek && weekStartOf(today) === shownWeek)} onClick={() => go(null)}>Dziś</button>
          <input type="date" className="calendar-date" aria-label="Przejdź do dnia" title="Przejdź do dnia" value={(span === 'day' ? shownDay : shownWeek) ?? ''} min="1970-01-05"
            onChange={event => { if (validCalendarDate(event.target.value)) go(event.target.value); }} />
        </div>
        <h2 className="calendar-range">{view ? rangeHeading(view.from, view.through, span) : span === 'day' ? 'Dzień' : 'Tydzień'}</h2>
        <div className="calendar-bar-right">
          {viewSwitch}
          {zoomSwitch}
          <button type="button" ref={addButton} className="primary calendar-add" aria-label="Dodaj wpis" title="Dodaj wpis (N, albo kliknij/przeciągnij na siatce)"
            disabled={!view || !editable || !shownWeek} onClick={event => { if (view && shownWeek) openForm({ mode: 'new', ...keyboardRange(shownWeek, today, now, view.zone, newEntryDay(span, shownDay, today, view.days.map(day => day.date))) }, event.currentTarget); }}>+ Wpis</button>
        </div>
      </div>
      <div className="calendar-filter-row">
        <CalendarFilters catalog={catalog} scope={scope} billable={billable} resolved={resolved}
          onScope={(next, message) => { setSavedCorrupt(false); setScope(next); setScopeNotice(message); }}
          onBillable={next => { setSavedCorrupt(false); setBillable(next); }} />
        {filtered && <button type="button" className="secondary calendar-filter-clear" onClick={() => { setSavedCorrupt(false); setScope(allReportClients); setBillable('all'); setScopeNotice('Wyczyszczono filtry kalendarza.'); }}>Wyczyść</button>}
        <p className="calendar-total">
          <span>{span === 'day' ? (filtered ? 'Suma dnia (filtry)' : 'Suma dnia') : span === 'five' ? (filtered ? 'Suma 5 dni (filtry)' : 'Suma 5 dni') : (filtered ? 'Suma (filtry)' : 'Suma')}</span>{' '}
          <strong className="calendar-week-total" aria-live="off">{view ? duration(view.weekSeconds) : '—'}</strong>
          {view && span !== 'week' && <span className="calendar-week-full" title="Pełna suma całego tygodnia (Pn–Nd); weekend nie jest usunięty.">· tydzień (Pn–Nd) <strong className="calendar-full-week-total">{duration(view.fullWeekSeconds)}</strong></span>}
          <button type="button" className="secondary calendar-info" aria-label="Jak liczone są sumy" aria-expanded={noteOpen} aria-controls="calendar-scope-note" title={scopeNote(filtered, zone)} onClick={() => setNoteOpen(open => !open)}><span aria-hidden="true">i</span></button></p>
      </div>
    </div>
    {noteOpen && <p id="calendar-scope-note" role="note" className="helper calendar-scope-note">{scopeNote(filtered, zone)}</p>}
    {scopeNotice && <p role="status" className="helper">{scopeNotice}</p>}
    {creating ? <p className="calendar-move-status" role="status" aria-live="polite" data-problem={!creating.ok || undefined}>{creatingText}</p> : move.status}
    {entryNote && <p role={entryNote.problem ? 'alert' : 'status'} className={entryNote.problem ? 'alert error calendar-entry-note' : 'alert success calendar-entry-note'}>{entryNote.text}</p>}
    {savedCorrupt && <p role="alert" className="alert error">Zapisany filtr kalendarza jest nieprawidłowy. Wybierz filtr ręcznie.</p>}
    {!savedCorrupt && resolved.problem && <p role="alert" className="alert error">{resolved.problem} Wybierz inny filtr.</p>}
    {!loaded ? <p role="status" className="alert error">Dane nie są aktualne. Odczytaj je ponownie w widoku Timer.</p>
      : report.failed ? <p role="alert" className="alert error">Nie udało się odczytać wpisów do kalendarza. Spróbuj ponownie za chwilę.</p>
      : !report.read ? <p role="status" className="calendar-loading">Wczytywanie kalendarza…</p>
      : !view ? <p role="alert" className="alert error">Nie można przygotować tego tygodnia (strefa raportu lub data są nieprawidłowe).</p>
      : <>
        {(view.excludedEntryIds.length > 0 || view.missingRelations) && <p role="alert" className="alert error">
          <strong>Suma jest niepełna.</strong> {view.excludedEntryIds.length > 0 && <>Nie można bezpiecznie przypisać do dni wpisów {view.excludedEntryIds.join(', ')}. </>}{view.missingRelations && 'Sprawdź powiązanie wpisów z klientem i projektem.'}</p>}
        {view.overlapEntryIds.length > 0 && <p role="alert" className="alert error"><strong>Nakładające się pomiary</strong> ({view.overlapEntryIds.join(', ')}) są pokazane obok siebie. Suma może liczyć ten sam czas więcej niż raz.</p>}
        {view.pendingPeriodCount > 0 && <p role="status" className="alert">Uśpienie do rozstrzygnięcia ({view.pendingPeriodCount}) <strong>{duration(view.pendingSeconds)}</strong> jest zakreskowane i nie wlicza się do sum.</p>}
        {pendingOutside(view) > 0 && <p role="status" className="alert calendar-pending-outside">Poza widokiem, w tym samym tygodniu: uśpienie do rozstrzygnięcia ({pendingOutside(view)}) <strong>{duration(view.outsidePendingSeconds)}</strong>. Nie wlicza się do sumy tygodnia (Pn–Nd).</p>}
        {view.unverifiedActive && <p role="status" className="alert">Aktywny pomiar wymaga weryfikacji. Jest zakreskowany i nie wlicza się do sum.</p>}
        {chosen && view && <div className="calendar-details" role="dialog" aria-modal="false" aria-labelledby="calendar-details-title" tabIndex={-1} ref={dialog} onKeyDown={onDialogKey}>
          <div className="section-top"><h3 id="calendar-details-title">{chosen.title}</h3><button type="button" className="secondary" onClick={close}>Zamknij</button></div>
          <dl>
            <dt>Klient / projekt</dt><dd>{chosen.path}</dd>
            <dt>Wpis</dt><dd>{fullDate(chosen.entryStartMs, view.zone)} – {chosen.entryEndMs === null ? 'trwa' : fullDate(chosen.entryEndMs, view.zone)}</dd>
            <dt>Czas wpisu</dt><dd>{chosen.entrySeconds === null ? (chosen.kind === 'unverified' ? 'do weryfikacji' : 'w trakcie') : duration(chosen.entrySeconds)}</dd>
            <dt>Ten dzień</dt><dd>{pieceRange(chosen)}{chosen.kind === 'work' ? ` · ${duration(chosen.seconds)}` : ''}</dd>
            <dt>Rozliczalność</dt><dd>{chosen.billable ? 'Rozliczalny' : 'Nierozliczalny'}</dd>
          </dl>
          {chosen.kind === 'pending' && <p className="alert">Uśpienie do rozstrzygnięcia nie wlicza się do sum. Rozstrzygnij je na liście okresów uśpienia w widoku Timer.</p>}
          {chosen.kind === 'unverified' && <p className="alert">Pomiar wymaga weryfikacji i nie wlicza się do sum. Rozlicz go w widoku Timer.</p>}
          {chosen.running && chosen.kind === 'work' && <p className="helper">Pomiar trwa od {clockText(chosen.entryStartMs, view.zone)}. Czas zapisze się przy zatrzymaniu.</p>}
          <p className="helper">{chosen.running ? 'Trwającego pomiaru nie edytuje się w kalendarzu.' : 'Tego wpisu nie można edytować w kalendarzu, dopóki ma okres do rozstrzygnięcia lub weryfikacji.'}</p>
          {onOpenReport && <div className="actions"><button type="button" className="secondary" onClick={() => onOpenReport(chosen.date, scope, calendarReturnDate(span, shownDay, shownWeek))}>Pokaż dzień w raporcie</button></div>}
        </div>}
        <div className="calendar-grid">
          <div className="calendar-body" ref={body} tabIndex={-1} style={gridHeight ? { height: gridHeight } : undefined}>
          <div className="calendar-head" data-cols={view.days.length}>
            <span aria-hidden="true" />
            {view.days.map(day => <div key={day.date} className={day.isToday ? 'calendar-day-head is-today' : 'calendar-day-head'}>
              {onOpenReport
                ? <button type="button" className="calendar-day-head-button"
                    aria-label={`Pokaż dzień ${dayNumber.format(utc(day.date))} (${duration(day.seconds)}) w szczegółach raportu`}
                    title="Pokaż ten dzień w szczegółach raportu"
                    onClick={() => onOpenReport(day.date, scope, calendarReturnDate(span, shownDay, shownWeek))}>
                    <small>{weekday.format(utc(day.date))}</small> <strong>{dayNumber.format(utc(day.date))}</strong>
                    <span className="calendar-day-total">{duration(day.seconds)}</span>
                  </button>
                : <><small>{weekday.format(utc(day.date))}</small> <strong>{dayNumber.format(utc(day.date))}</strong>
                  <span className="calendar-day-total">{duration(day.seconds)}</span></>}
            </div>)}
          </div>
            <div className="calendar-canvas" ref={canvas} data-cols={view.days.length} style={{ height: DAY_MINUTES * minutePx }}>
              <div className="calendar-hours" aria-hidden="true">{Array.from({ length: 24 }, (_, hour) => <span key={hour} style={{ top: hour * hourPx }}>{String(hour).padStart(2, '0')}:00</span>)}</div>
              {view.days.map(day => <div key={day.date} className={day.isToday ? 'calendar-column is-today' : 'calendar-column'} role="group"
                aria-label={`${new Intl.DateTimeFormat('pl-PL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(utc(day.date))}: ${duration(day.seconds)}, wpisów ${day.blocks.length}`}
                data-date={day.date} data-addable={editable || undefined} style={{ backgroundSize: `100% ${hourPx}px` }}
                onPointerDown={event => startCreate(day.date, event)} onClick={event => addAt(day.date, event)}>
                {day.blocks.length === 0 && <span className="calendar-empty-day">Brak wpisów</span>}
                {day.blocks.map(block => <button key={block.key} type="button" ref={node => { if (node) blockRefs.current.set(block.key, node); else blockRefs.current.delete(block.key); }}
                  className="calendar-block" data-block-key={block.key} data-kind={block.kind} data-size={(block.bottom - block.top) * minutePx < 44 ? "short" : undefined} data-running={block.running || undefined} data-project-colour={block.colour}
                  aria-label={blockLabel(block) + (move.movable(block) ? '. Alt+strzałki przesuwają, R wznawia, D duplikuje, Delete usuwa' : '')} title={`${block.title}\n${block.path}\n${pieceRange(block)}`} aria-haspopup="dialog" aria-expanded={selected === block.key}
                  aria-keyshortcuts={move.movable(block) ? 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowUp Alt+Shift+ArrowDown r d Delete' : undefined}
                  data-movable={move.movable(block) || undefined} data-moving={move.movingKey === block.key || move.savingId === block.entryId || undefined}
                  style={{ top: block.top * minutePx, height: (block.bottom - block.top) * minutePx, left: `${(100 * block.lane) / block.lanes}%`, width: `${100 / block.lanes}%` }}
                  onPointerDown={event => move.onPointerDown(block, event)} onKeyDown={event => { move.onKeyDown(block, event); }}
                  onClick={event => { if (!move.consumeClick()) openBlock(block, event.currentTarget); }}>
                  {move.movable(block) && block.startMs === block.entryStartMs && <span className="calendar-handle" data-edge="start" aria-hidden="true" title="Przeciągnij, aby zmienić początek" />}
                  {move.movable(block) && block.endMs === block.entryEndMs && <span className="calendar-handle" data-edge="end" aria-hidden="true" title="Przeciągnij, aby zmienić koniec" />}
                  {(block.bottom - block.top) * minutePx < 44
                    ? <strong className="calendar-block-compact"><span className="calendar-block-title">{block.title}</span><small className="calendar-block-time">{pieceRange(block)}</small></strong>
                    : <><strong>{block.title}</strong><span>{block.path}</span><small>{pieceRange(block)}</small></>}
                </button>)}
                {move.ghosts(day.date)}
                {creating && creating.date === day.date && <span className="calendar-ghost calendar-create-ghost" data-invalid={!creating.ok || undefined} aria-hidden="true"
                  style={{ top: creating.startMinute * minutePx, height: Math.max(MIN_BLOCK_PX, (creating.endMinute - creating.startMinute) * minutePx) }}>
                  <small>{`${String(Math.floor(creating.startMinute / 60)).padStart(2, '0')}:${String(creating.startMinute % 60).padStart(2, '0')}–${String(Math.floor(creating.endMinute / 60)).padStart(2, '0')}:${String(creating.endMinute % 60).padStart(2, '0')}`}</small>
                </span>}
                {day.isToday && view.nowMinute !== null && <span className="calendar-now" style={{ top: view.nowMinute * minutePx }} aria-hidden="true" />}
              </div>)}
            </div>
          </div>
        </div>
        {blocks.length === 0 && <p className="muted calendar-empty">W tym tygodniu nie ma wpisów{filtered ? ' dla wybranych filtrów' : ''}.</p>}
        {entryForm && report.read && <CalendarEntryDialog key={entryForm.mode === 'edit' ? `edit:${entryForm.entryId}` : `new:${entryFormKey}`}
          request={entryForm} zone={view.zone} now={now} catalog={catalog} data={report.read.data}
          active={snapshotActive} enabled={editable} closeRequest={closeRequest} onResolveClose={onResolveClose} onEditorState={onEditorState}
          onClose={closeForm} onDuplicate={next => { setEntryFormKey(k => k + 1); setEntryForm(next); }} onSaved={entrySaved} />}
      </>}
  </section>;
}
