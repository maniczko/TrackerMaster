import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import Report from './Report';
import ShortcutSettings from './ShortcutSettings';
import AttentionSettingsPanel from './AttentionSettings';
import AttentionBanner from './AttentionBanner';
import { openIdleLabel } from './attentionSchedule';
import { useAttention } from './useAttention';
import AutostartSettings from './AutostartSettings';
import ThemeSettings from './ThemeSettings';
import Welcome from './Welcome';
import { SleepNote, SleepPendingList, SleepReadError, usePendingSleep } from './SleepPending';
import EntryDraftEditor from './EntryDraftEditor';
import type { EntryDraftEditorHandle } from './EntryDraftEditor';
import { localInputRange, localRangeProblem, parseLocalDate } from './localDateTime';
import type { LocalRangeProblem } from './localDateTime';
import { sentence } from './messageText';
import { clientLabels } from './clientLabels';
import EntryMenu from './EntryMenu';
import HistorySearchBar from './HistorySearchBar';
import HistoryDescription from './HistoryDescription';
import { groupHistoryRows } from './historyGroups';
import type { HistoryGroup } from './historyGroups';
import type { HistoryRangeMode } from './HistorySearchBar';
import { buildSearchIndex, dataDateBounds, matchEntries, SEARCH_PAGE_ENTRIES, searchBase, searchHighlightParts, searchHistoryPage, searchSummary, searchTerms } from './historySearch';
import { pluralForm } from './plural';
import { reportPresetRange } from './reportPresets';
import { validReportFilter } from './reportFilterStorage';
import { entryTimeRange } from './historyFormat';
import { defaultShortcut, shortcutLabel } from './shortcut';
import { MiniTimerTaskPicker } from './MiniTimerPanel';
import { choicesFor, createActionSettle, createRequestGate, projectColour, recentChoices } from './miniTimerModel';
import { mainAction, selectionFor, selectionKey, startBlocked } from './timerChoice';
import { historyDays, liveTimerTotals, timerTotals, totalsBaseData } from './reportDayModel';
import { dateInZone } from './reportTime';
import { formatClock } from './reportCsv';
import type { HistoryRow } from './reportDayModel';
import { snapshotSignature, useAllClientsReport } from './useAllClientsReport';
import CalendarShell from './CalendarShell';
import KeyboardShortcutsDialog from './KeyboardShortcutsDialog';
import ProjectsView from './ProjectsView';
import { resolveAppShortcut } from './keyboardShortcuts';
import { BrandMark, Icon } from './icons';
import './miniTimer.css';

type Id = number | string;
type Client = { id: Id; name: string; archived: boolean; internal?: boolean };
type Project = { id: Id; client_id: Id; name: string; archived: boolean; billable: boolean; colour?: number | null };
type Task = { id: Id; project_id: Id; name: string; archived: boolean };
type Entry = { id: Id; task_id: Id | null; project_id: Id; started_at: string; ended_at: string | null; duration_seconds?: number | null; recovered?: boolean; uncertain?: boolean; has_sleep?: boolean; excluded_sleep_ms?: number; open_idle_started_ms?: number | null; manually_resolved?: boolean; billable: boolean; description: string;
  // Only for the snapshot signature (review of #101, N1): decisions of completed entries' periods and of the running timer's periods.
  sleep_periods?: { id: number; startedMs: number; endedMs: number | null; decision: string; source?: string; manualResume?: boolean }[]; period_states?: { id: number; ended_ms: number | null; decision: string }[] };
type DeletedEntry = { id: Id; task_id: Id | null; project_id: Id; started_at: string; ended_at: string; duration_seconds: number; deleted_at: string };
type Revision = { id: Id; changed_at: string; before_start: string; before_end: string; before_seconds: number; after_start: string; after_end: string; after_seconds: number };
type BillingRevision = { id: Id; changed_at: string; before_billable: boolean; after_billable: boolean };
type DescriptionRevision = { id: Id; changed_at: string; before_description: string; after_description: string };
type DraftOrigin = { sourceEntryId: Id; createdAt: string };
type DatabaseHealth = { schema_version: number; clients: number; projects: number; tasks: number; completed_entries: number; open_entries: number };
type RestorePreview = { token: string; health: DatabaseHealth };
type ShortcutStatus = { registered: boolean; message: string; shortcut: string };
export type EditorCloseRequest = { id: number; action: 'hide' | 'quit' };
type EditorCloseState = { request: EditorCloseRequest; step: 'calendar' | 'draft' } | null;
export type Snapshot = { clients: Client[]; projects: Project[]; tasks: Task[]; active: Entry | null; entries: Entry[] };
const EMPTY: Snapshot = { clients: [], projects: [], tasks: [], active: null, entries: [] };
export const same = (a: Id | undefined | null, b: Id | undefined | null) => a != null && b != null && String(a) === String(b);
/** On-screen duration, 0:30:00 (decision 3); files keep HH:MM:SS through reportCsv.formatDuration. */
export const formatDuration = (value: number) => formatClock(value);
const formatDate = (value: string | null) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
};
const formatPreciseDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'medium' });
};

// Wording differs from the backend errors on purpose: the backend message still proves a rejected save.
const recoveryHints: Record<LocalRangeProblem, string> = {
  invalid: 'Tej godziny nie da się jednoznacznie ustalić (zmiana czasu). Wybierz inną.',
  before: 'Ta godzina jest wcześniejsza niż rozpoczęcie pomiaru. Wybierz późniejszą.',
  after: 'Ta godzina jest w przyszłości. Wybierz czas nie późniejszy niż teraz.',
};

export default function App() {
  const [data, setData] = useState<Snapshot>(EMPTY);
  const [snapshotAt, setSnapshotAt] = useState(0);
  const [clientId, setClientId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [taskId, setTaskId] = useState('');
  const [names, setNames] = useState({ client: '', project: '', task: '' });
  const [clientlessProject, setClientlessProject] = useState(false);
  const [newProjectColour, setNewProjectColour] = useState<number | null>(null);
  const [rename, setRename] = useState<{ kind: 'client' | 'project' | 'task'; id: Id; expected: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recoveryEnd, setRecoveryEnd] = useState('');
  const [manualStart, setManualStart] = useState('');
  const [manualEnd, setManualEnd] = useState('');
  const [timerDescription, setTimerDescription] = useState('');
  const [manualDescription, setManualDescription] = useState('');
  const [describe, setDescribe] = useState<{ id: Id; expected: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const [deleted, setDeleted] = useState<DeletedEntry[] | null>(null);
  const [lastBackup, setLastBackup] = useState('');
  const [databaseHealth, setDatabaseHealth] = useState<DatabaseHealth | null>(null);
  const [restorePath, setRestorePath] = useState('');
  const [restorePreview, setRestorePreview] = useState<RestorePreview | null>(null);
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [restoreDone, setRestoreDone] = useState('');
  const [revisions, setRevisions] = useState<{ entryId: Id; items: Revision[]; billing: BillingRevision[]; descriptions: DescriptionRevision[]; origin: DraftOrigin | null; reveal: boolean } | null>(null);
  const revisionsRequest = useRef(0);
  const revisionSection = useRef<HTMLElement>(null);
  const entryEditor = useRef<EntryDraftEditorHandle>(null);
  const editorStateRef = useRef({ draft: false, calendar: false, calendarDirty: false });
  const [closeReady, setCloseReady] = useState(false);
  const [closeState, setCloseState] = useState<EditorCloseState>(null);
  const closeStateRef = useRef<EditorCloseState>(null);
  closeStateRef.current = closeState;
  const hasUnsavedReportEdit = useCallback(
    () => (entryEditor.current?.hasUnsavedChanges() ?? false) || editorStateRef.current.calendarDirty,
    [],
  );
  const syncEditorGuard = useCallback((source: 'draft' | 'calendar', open: boolean, dirty = false) => {
    if (source === 'draft') editorStateRef.current.draft = open;
    else {
      editorStateRef.current.calendar = open;
      editorStateRef.current.calendarDirty = open && dirty;
    }
    const guardOpen = editorStateRef.current.draft || editorStateRef.current.calendar;
    return invoke<void>('set_entry_editor_guard', { open: guardOpen });
  }, []);
  const handleDraftOpenChange = useCallback((open: boolean) => syncEditorGuard('draft', open), [syncEditorGuard]);
  const handleCalendarEditorState = useCallback((open: boolean, dirty: boolean) => syncEditorGuard('calendar', open, dirty), [syncEditorGuard]);
  const handleResolveClose = useCallback(async (requestId: number, proceed: boolean) => {
    const active = closeStateRef.current;
    if (proceed && active?.step === 'calendar' && editorStateRef.current.draft) {
      setView('timer');
      try { window.localStorage.setItem('trackermaster.view.v1', 'timer'); } catch { /* convenience only */ }
      setCloseState({ request: active.request, step: 'draft' });
      return;
    }
    try {
      await invoke('resolve_entry_editor_close', { requestId, proceed });
    } finally {
      setCloseState(current => current?.request.id === requestId ? null : current);
    }
  }, []);
  const descriptionRef = useRef<HTMLElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [reportRevision, setReportRevision] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcut, setShortcut] = useState<ShortcutStatus | null>(null);
  const readShortcut = useCallback(() => { invoke<ShortcutStatus>('shortcut_status').then(setShortcut, () => setShortcut(null)); }, []);
  useEffect(() => {
    readShortcut();
    window.addEventListener('focus', readShortcut);
    return () => window.removeEventListener('focus', readShortcut);
  }, [readShortcut]);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    setCloseReady(false);
    void listen<EditorCloseRequest>('entry-editor-close', event => {
      if (disposed) return;
      const request = event.payload;
      const state = editorStateRef.current;
      if (state.calendar) {
        setCloseState({ request, step: 'calendar' });
        return;
      }
      if (state.draft) {
        setCloseState({ request, step: 'draft' });
        return;
      }
      void invoke('resolve_entry_editor_close', { requestId: request.id, proceed: true }).catch(() => {});
    }).then(stop => {
      if (disposed) stop();
      else {
        unlisten = stop;
        setCloseReady(true);
      }
    }).catch(() => {
      if (!disposed) setCloseReady(false);
    });
    return () => {
      disposed = true;
      unlisten?.();
      void invoke('set_entry_editor_guard', { open: false }).catch(() => {});
    };
  }, []);
  const needsStructure = loaded && data.clients.length === 0;
  const openStructure = () => {
    showView('projects');
    window.setTimeout(() => document.getElementById('new-client')?.focus(), 0);
  };
  // The welcome's restore only opens the existing restore form; checking and confirming the backup stay there.
  const openRestore = () => {
    showView('settings');
    window.setTimeout(() => {
      const form = document.getElementById('restore-backup') as HTMLDetailsElement | null;
      if (!form) return;
      form.open = true;
      form.scrollIntoView({ block: 'center' });
      form.querySelector('input')?.focus();
    }, 0);
  };
  useEffect(() => { if (describe) descriptionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [describe?.id]);
  useEffect(() => { if (revisions?.reveal) revisionSection.current?.scrollIntoView({ block: 'start' }); }, [revisions]);
  // One write at a time: a fast double click cannot send a second start before the first returns.
  const writes = useRef(createRequestGate()).current;
  const readSnapshot = useCallback(async (poll: boolean) => {
    if (poll && writes.writing) return;
    const ticket = writes.beginRead();
    try {
      const next = await invoke<Snapshot>('get_snapshot');
      if (!writes.isCurrent(ticket)) return;
      setData(next);
      setSnapshotAt(Date.now());
      setLoaded(true);
    } catch (e) {
      if (!writes.isCurrent(ticket)) return;
      setLoaded(false);
      throw e;
    }
  }, [writes]);
  const refresh = useCallback(async () => {
    await readSnapshot(false);
  }, [readSnapshot]);

  useEffect(() => {
    refresh().catch(e => setError(`Nie udało się odczytać danych: ${String(e)}`));
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const sync = window.setInterval(() => readSnapshot(true).catch(e => setError(`Nie udało się odczytać danych: ${String(e)}`)), 2500);
    return () => { window.clearInterval(timer); window.clearInterval(sync); };
  }, [refresh, readSnapshot]);

  const projects = data.projects.filter(p => same(p.client_id, clientId) && (showArchived || !p.archived));
  const selectedProject = data.projects.find(p => same(p.id, projectId));
  const selectedClient = data.clients.find(c => same(c.id, clientId));
  const clientLabelById = useMemo(() => clientLabels(data.clients), [data.clients]);
  const selectedTask = data.tasks.find(t => same(t.id, taskId));
  const tasks = data.tasks.filter(t => same(t.project_id, projectId) && (showArchived || !t.archived));
  const activeTask = data.tasks.find(t => same(t.id, data.active?.task_id));
  const activeProject = data.projects.find(p => same(p.id, data.active?.project_id));
  const activeClient = data.clients.find(c => same(c.id, activeProject?.client_id));
  const entries = useMemo(() => [...data.entries].sort((a, b) => b.started_at.localeCompare(a.started_at)), [data.entries]);
  // Quick start: the mini timer's project/task choice (same model and component), mapped onto the lists below.
  const pickerInput = useRef<HTMLInputElement>(null);
  const timerDescriptionInput = useRef<HTMLInputElement>(null);
  // Premium layout: the project search lives in a panel under the one-line timer bar, opened by the project pill.
  const [pickerOpen, setPickerOpen] = useState(false);
  const openPicker = () => { setPickerOpen(true); window.setTimeout(() => { pickerInput.current?.focus(); pickerInput.current?.scrollIntoView({ block: 'nearest' }); }, 0); };
  const choices = useMemo(() => choicesFor(data), [data]);
  const recent = useMemo(() => recentChoices(choices, data.entries), [choices, data.entries]);
  const catalog = useMemo(() => ({ clients: data.clients, projects: data.projects, tasks: data.tasks }), [data.clients, data.projects, data.tasks]);
  // Day/week totals and History day groups come from the report's own calculation (all clients).
  // Read again after every confirmed change (reportRevision) and whenever the snapshot shows other data,
  // e.g. a start or stop from the mini timer; the open report itself still follows reportRevision only.
  const shownData = useMemo(() => snapshotSignature(data.entries, data.active), [data.entries, data.active]);
  const allClients = useAllClientsReport(loaded, `${reportRevision}|${shownData}`);
  // App views (DEV-24 / V1.1 workspace sidebar): Timer, Calendar, Reports, Projects, Settings.
  type AppView = 'timer' | 'calendar' | 'reports' | 'projects' | 'settings';
  const [view, setView] = useState<AppView>(() => {
    try {
      const saved = window.localStorage.getItem('trackermaster.view.v1');
      return saved === 'calendar' || saved === 'reports' || saved === 'projects' || saved === 'settings' ? saved : 'timer';
    } catch { return 'timer'; }
  });
  const showView = (next: AppView) => {
    setView(next);
    try { window.localStorage.setItem('trackermaster.view.v1', next); } catch { /* convenience only */ }
  };
  // Totals run with the clock: the report base (re-read on changes, focus and every 60 s) plus the
  // running timer after its report projection, only while the fresh snapshot shows it resolved.
  const clockActive = data.active ? { id: data.active.id, recovered: data.active.recovered, uncertain: data.active.uncertain } : null;
  const baseData = useMemo(() => allClients.read ? totalsBaseData(allClients.read.data, clockActive) : null,
    [allClients.read, clockActive?.id, clockActive?.recovered, clockActive?.uncertain]);
  const totalsDay = baseData ? (() => { try { return dateInZone(now, baseData.time_zone); } catch { return ''; } })() : '';
  const totalsBase = useMemo(() => {
    if (!baseData) return null;
    try { return timerTotals(baseData, catalog, now); } catch { return null; }
  }, [baseData, catalog, totalsDay]);
  const historySearchInput = useRef<HTMLInputElement>(null);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyRangeMode, setHistoryRangeMode] = useState<HistoryRangeMode>('all');
  const [historyCustomRange, setHistoryCustomRange] = useState<{ from: string; through: string }>(() => {
    const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now());
    return { from: today, through: today };
  });
  const [historyPageLimit, setHistoryPageLimit] = useState(SEARCH_PAGE_ENTRIES);
  const [historyShownLimit, setHistoryShownLimit] = useState(50);
  // Groups of identical neighbouring entries the user opened (phase 3, decision 5); keyed by day and oldest entry.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [historySearchFocused, setHistorySearchFocused] = useState(false);
  const searchTermsList = useMemo(() => searchTerms(historyQuery), [historyQuery]);
  const isSearchMode = searchTermsList.length > 0 || historyRangeMode !== 'all';
  // PR #80 review B1: the index and the base are prepared as soon as the field has focus, so the first character only
  // filters (matchEntries + searchSummary) and groups one page; they are kept while the field has focus or a search runs.
  const searchWanted = isSearchMode || historySearchFocused;
  // The snapshot is read every 2.5 s with new arrays; the search keeps one catalog object while its content is the same,
  // so the index and the base are rebuilt only for a new report read or another range, not on every snapshot.
  const catalogKey = useMemo(() => JSON.stringify([data.clients, data.projects, data.tasks]), [data.clients, data.projects, data.tasks]);
  const searchCatalog = useMemo(() => catalog, [catalogKey]);
  const searchCustomInvalid = historyRangeMode === 'custom' && !validReportFilter({ kind: 'custom', ...historyCustomRange });
  const searchZone = allClients.read?.data.time_zone ?? 'Europe/Warsaw';
  const searchToday = useMemo(() => {
    try { return dateInZone(now, searchZone); } catch { return ''; }
  }, [now, searchZone]);
  const searchBounds = useMemo(() => {
    if (!searchWanted || !allClients.read) return null;
    if (historyRangeMode === 'custom') return searchCustomInvalid ? null : historyCustomRange;
    if (historyRangeMode === 'all') return dataDateBounds(allClients.read.data, allClients.read.at);
    try { return reportPresetRange(historyRangeMode, now, allClients.read.data.time_zone); }
    catch { return null; }
  }, [searchWanted, allClients.read, historyRangeMode, searchCustomInvalid, historyCustomRange, searchToday]);
  const boundsKey = searchBounds ? `${searchBounds.from}|${searchBounds.through}` : '';
  const deferredBoundsKey = useDeferredValue(boundsKey);
  const searchTotalsPending = isSearchMode && Boolean(boundsKey) && deferredBoundsKey !== boundsKey;
  const searchIndex = useMemo(
    () => searchWanted && allClients.read ? buildSearchIndex(allClients.read.data, searchCatalog) : null,
    [searchWanted, allClients.read, searchCatalog],
  );
  const searchBaseView = useMemo(() => {
    if (!searchWanted || !allClients.read || !deferredBoundsKey) return null;
    const [from, through] = deferredBoundsKey.split('|');
    try { return searchBase(allClients.read.data, searchCatalog, from, through); }
    catch { return null; }
  }, [searchWanted, allClients.read, searchCatalog, deferredBoundsKey]);
  const snapshotById = useMemo(
    () => new Map(data.entries.map(item => [String(item.id), item])),
    [data.entries],
  );
  // Count and total first (cheap: J1 filter + J3 sums), independent of the list below (PR #80 review, B1).
  const searchResult = useMemo(() => {
    if (!isSearchMode || !searchIndex || !searchBaseView) return null;
    return searchSummary(searchBaseView, matchEntries(searchIndex, searchTermsList));
  }, [isSearchMode, searchIndex, searchTermsList, searchBaseView]);
  // Rows: only the shown page of entries is grouped into day pieces; day headers keep the whole result's totals.
  const searchPage = useMemo(() => {
    if (!searchResult || !searchBaseView || !allClients.read) return null;
    return searchHistoryPage(searchResult, searchBaseView, allClients.read.data, searchCatalog, allClients.read.at, historyPageLimit);
  }, [searchResult, searchBaseView, allClients.read, searchCatalog, historyPageLimit]);
  const shortcutHandlers = useRef({
    view,
    shortcutsOpen,
    restoreDone: Boolean(restoreDone),
    mainKind: 'choose' as 'start' | 'stop' | 'choose',
    needsStructure: false,
    runMainAction: () => {},
    openStructure: () => {},
    showView: (_next: AppView) => {},
    focusPicker: () => {},
    openWidget: () => {},
  });
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (shortcutHandlers.current.view !== 'timer') shortcutHandlers.current.showView('timer');
        window.setTimeout(() => {
          historySearchInput.current?.focus();
          historySearchInput.current?.scrollIntoView({ block: 'nearest' });
        }, 0);
        return;
      }
      const handlers = shortcutHandlers.current;
      const modalOpen = (Boolean(document.querySelector('dialog[open], [role="alertdialog"]')) || handlers.restoreDone) && !handlers.shortcutsOpen;
      const action = resolveAppShortcut(event, {
        modalOpen,
        helpOpen: handlers.shortcutsOpen,
        canNavigate: !handlers.restoreDone,
      });
      if (!action) return;
      event.preventDefault();
      if (action === 'toggle-help') {
        setShortcutsOpen(open => !open);
      } else if (action === 'view-timer') {
        handlers.showView('timer');
      } else if (action === 'view-calendar') {
        handlers.showView('calendar');
      } else if (action === 'view-reports') {
        handlers.showView('reports');
      } else if (action === 'view-projects') {
        handlers.showView('projects');
      } else if (action === 'view-settings') {
        handlers.showView('settings');
      } else if (action === 'open-widget') {
        handlers.openWidget();
      } else if (action === 'focus-project-picker') {
        handlers.focusPicker();
      } else if (action === 'toggle-timer') {
        if (handlers.mainKind === 'choose' && handlers.view !== 'timer') {
          handlers.showView('timer');
          window.setTimeout(() => handlers.focusPicker(), 0);
        } else {
          handlers.runMainAction();
        }
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const historyGroups = useMemo(() => {
    if (!allClients.read) return null;
    try { return historyDays(entries, allClients.read.data, catalog, allClients.read.at); } catch { return null; }
  }, [entries, allClients.read, catalog]);
  const limitedHistory = useMemo(() => {
    if (!historyGroups) return null;
    let remaining = historyShownLimit;
    const groups: typeof historyGroups = [];
    let shownRows = 0;
    let totalRows = 0;
    for (const day of historyGroups) {
      totalRows += day.rows.length;
      if (remaining <= 0) continue;
      const rows = day.rows.slice(0, remaining);
      remaining -= rows.length;
      shownRows += rows.length;
      groups.push({ ...day, rows });
    }
    return { groups, shownRows, totalRows };
  }, [historyGroups, historyShownLimit]);
  const startDisabled = startBlocked({ busy, loaded, projectId, taskId, client: selectedClient, project: selectedProject, task: selectedTask, active: data.active });
  const main = mainAction({ busy, loaded, projectId, taskId, client: selectedClient, project: selectedProject, task: selectedTask, active: data.active });
  // Premium bar: the shortcut is in the tooltip of the main action, and still never offered for a timer under review.
  const shortcutTip = (!data.active || (loaded && !data.active.recovered && !data.active.uncertain)) && shortcut
    ? ` (${shortcutLabel(shortcut.shortcut || defaultShortcut)}${shortcut.registered ? '' : ', obecnie niedostępny poza aplikacją'})` : '';
  // Review of #117: a shortcut that could not be registered is said on the card, not only in a tooltip, because the user
  // may rely on it to stop the timer from another application.
  const shortcutDown = !!shortcutTip && !!shortcut && !shortcut.registered;
  // Review of #117: the pill shows the target of the next Start or Switch. While a timer runs on something else, it says
  // so visibly, so the selection is never mistaken for the running project.
  const pillSwitch = !!data.active && !!selectedProject && !(same(selectedProject.id, data.active.project_id)
    && (selectedTask ? same(selectedTask.id, data.active.task_id) : data.active.task_id === null));
  // Start and Stop are one button that changes meaning in place: after either, a second click is ignored for a moment.
  const mainSettle = useRef(createActionSettle()).current;
  const sleep = usePendingSleep(loaded, async () => {
    setReportRevision(version => version + 1);
    await refresh();
  });
  const attentionZone = allClients.read?.data.time_zone ?? 'Europe/Warsaw';
  const attention = useAttention(loaded, attentionZone, now, async () => {
    setReportRevision(version => version + 1);
    await refresh();
    await sleep.refresh();
  });
  // O2a: while an idle period is open the clock stops at its start. The snapshot (SQLite) is the
  // source of truth; the attention state covers the moment before the next snapshot read.
  const openIdleStartedMs = !data.active || data.active.recovered || data.active.uncertain ? null
    : data.active.open_idle_started_ms
      ?? (attention.state.openIdle && same(attention.state.openIdle.entryId, data.active.id) ? attention.state.openIdle.startedMs : null);
  const openIdleMs = openIdleStartedMs === null ? 0 : Math.max(0, now - openIdleStartedMs);
  // Nothing runs live while an idle period is open: the time since its start is pending (O2a).
  const totals = totalsBase && baseData ? liveTimerTotals(totalsBase, baseData, now, clockActive && { ...clockActive, idle: openIdleStartedMs !== null }, now - snapshotAt <= 5000) : null;
  const elapsed = data.active
    ? Math.max(0, (now - new Date(data.active.started_at).getTime() - (data.active.excluded_sleep_ms ?? 0) - openIdleMs) / 1000)
    : 0;
  const displayElapsed = Number.isFinite(elapsed) ? elapsed : 0;
  function startTimer() {
    return execute(async () => { await invoke('start_project_timer', { projectId: Number(projectId), taskId: taskId ? Number(taskId) : null, expectedActiveId: data.active ? Number(data.active.id) : null, description: timerDescription }); setTimerDescription(''); }, data.active ? 'Przełączono zadanie.' : 'Pomiar uruchomiony.');
  }
  function runMainAction() {
    if (main.disabled) return;
    if (main.kind === 'choose') {
      // Like the mini timer: Start without a project leads to the project search.
      if (needsStructure) openStructure();
      else openPicker();
      return;
    }
    // Double click in either direction: Stop → Start must not start a timer, Start → Stop must not end it.
    if (!mainSettle.allows(Date.now())) return;
    mainSettle.mark(Date.now());
    const settled = () => mainSettle.mark(Date.now());
    if (main.kind === 'stop') void execute(() => invoke('stop_timer', { expectedActiveId: Number(data.active!.id) }), 'Pomiar zatrzymany.').finally(settled);
    else void startTimer().finally(settled);
  }
  shortcutHandlers.current = {
    view,
    shortcutsOpen,
    restoreDone: Boolean(restoreDone),
    mainKind: main.kind,
    needsStructure,
    runMainAction,
    openStructure,
    showView,
    focusPicker: () => {
      if (view !== 'timer') showView('timer');
      window.setTimeout(() => {
        if (needsStructure) openStructure();
        else openPicker();
      }, 0);
    },
    openWidget: () => {
      void invoke('open_widget').catch(e => setError(`Nie udało się otworzyć widgetu: ${String(e)}`));
    },
  };
  function chooseTimerTarget(key: string) {
    const next = selectionFor(choices, key);
    if (!next) return;
    setClientId(next.clientId); setProjectId(next.projectId); setTaskId(next.taskId);
    setPickerOpen(false);
    timerDescriptionInput.current?.focus();
  }

  async function execute(action: () => Promise<unknown>, message: string): Promise<boolean> {
    if (!writes.beginWrite()) return false;
    setBusy(true); setError(''); setNotice('');
    try {
      try { await action(); }
      catch (e) {
        setError(`Nie udało się potwierdzić operacji: ${sentence(e)} Sprawdź aktualny stan przed ponowieniem.`);
        try { await refresh(); } catch { /* Odczyt można ponowić osobno. */ }
        return false;
      }
      setReportRevision(version => version + 1);
      try { await refresh(); setNotice(message); }
      catch (e) { setError(`${message} Nie udało się odświeżyć danych: ${sentence(e)} Ponów odczyt, nie operację.`); }
      return true;
    } finally { writes.endWrite(); setBusy(false); }
  }
  async function retryRefresh() {
    setBusy(true); setError(''); setNotice('');
    try { await refresh(); setReportRevision(version => version + 1); setNotice('Dane zostały odświeżone.'); }
    catch (e) { setError(`Nie udało się odczytać danych: ${String(e)}`); }
    finally { setBusy(false); }
  }
  async function showRevisions(entryId: Id, reveal = false) {
    const request = ++revisionsRequest.current;
    try {
      const args = { entryId: Number(entryId) };
      const [items, billing, descriptions, origin] = await Promise.all([
        invoke<Revision[]>('entry_revisions', args),
        invoke<BillingRevision[]>('billing_revisions', args),
        invoke<DescriptionRevision[]>('description_revisions', args),
        invoke<DraftOrigin | null>('get_entry_draft_origin', args),
      ]);
      if (request === revisionsRequest.current) setRevisions({ entryId, items, billing, descriptions, origin, reveal });
    } catch (e) { if (request === revisionsRequest.current) setError(`Nie udało się odczytać historii zmian: ${String(e)}`); }
  }
  async function loadDeleted() {
    try { setDeleted(await invoke<DeletedEntry[]>('deleted_entries')); }
    catch (e) { setDeleted(null); setError(`Nie udało się odczytać usuniętych wpisów: ${String(e)}`); }
  }
  async function prepareRestore() {
    setBusy(true); setError(''); setNotice('');
    try { setRestorePreview(await invoke<RestorePreview>('prepare_backup_restore', { path: restorePath })); setRestoreConfirmed(false); }
    catch (e) { setRestorePreview(null); setError(String(e)); }
    finally { setBusy(false); }
  }
  async function cancelRestore() {
    if (!restorePreview) return;
    try { await invoke('cancel_backup_restore', { token: restorePreview.token }); setRestorePreview(null); setRestoreConfirmed(false); }
    catch (e) { setError(`Nie udało się anulować: ${String(e)}`); }
  }
  async function applyRestore() {
    if (!restorePreview || !restoreConfirmed) return;
    if (hasUnsavedReportEdit()) {
      setError('Zapisz lub zachowaj szkic edycji przed przywróceniem kopii.');
      return;
    }
    setBusy(true); setError(''); setNotice('');
    try {
      const safetyPath = await invoke<string>('apply_backup_restore', { token: restorePreview.token, confirmed: true });
      setRestoreDone(safetyPath); setRestorePreview(null); setRestoreConfirmed(false);
    } catch (e) {
      const message = String(e);
      setRestoreConfirmed(false);
      if (message === 'Nie udało się przywrócić kopii. Sprawdź dane i kopie bezpieczeństwa przed ponowieniem.') {
        setError(message);
      } else {
        setRestorePreview(null);
        setError(`${message} Sprawdź kopię ponownie przed kolejną próbą.`);
      }
    }
    finally { setBusy(false); }
  }
  const create = (kind: 'client' | 'project' | 'task') => async (event: FormEvent) => {
    event.preventDefault();
    const name = names[kind].trim();
    if (!name) return;
    if (kind === 'project' && clientlessProject) {
      await execute(async () => {
        const created = await invoke<{ clientId: number; projectId: number }>('create_internal_project', { name, colour: newProjectColour });
        setClientId(String(created.clientId));
        setProjectId(String(created.projectId));
        setTaskId('');
        setClientlessProject(false);
        setNewProjectColour(null);
        setNames(old => ({ ...old, project: '' }));
      }, 'Projekt bez klienta dodany. Możesz teraz dodać zadanie lub rozpocząć pomiar.');
      return;
    }
    const command = `create_${kind}`;
    const args = kind === 'client' ? { name } : kind === 'project' ? { clientId: Number(clientId), name, colour: newProjectColour } : { projectId: Number(projectId), name };
    await execute(async () => {
      const id = String(await invoke<number>(command, args));
      if (kind === 'client') { setClientId(id); setProjectId(''); setTaskId(''); }
      if (kind === 'project') { setProjectId(id); setTaskId(''); setNewProjectColour(null); }
      if (kind === 'task') setTaskId(id);
      setNames(old => ({ ...old, [kind]: '' }));
    }, kind === 'client' ? 'Klient dodany. Możesz teraz dodać projekt.' : kind === 'project' ? 'Projekt dodany. Możesz teraz dodać zadanie.' : 'Zadanie dodane. Możesz rozpocząć pomiar.');
  };

  // UI hints only; recover_timer stays the source of truth (it also rejects an end before the start).
  const recoveryStart = data.active?.recovered ? Date.parse(data.active.started_at) : null;
  const recoveryLimits = localInputRange(recoveryStart, now);
  const recoveryProblem = localRangeProblem(recoveryEnd, recoveryStart, now);

  const clockUnknown = !loaded || !!data.active?.recovered || !!data.active?.uncertain;

  const highlightText = (text: string) => {
    if (!isSearchMode || !searchTermsList.length || !text) return text;
    return searchHighlightParts(text, searchTermsList).map((part, index) =>
      part.hit ? <mark key={index} className="search-hit">{part.text}</mark> : part.text);
  };
  const piecePartText = { whole: '', first: 'Ciąg dalszy następnego dnia', middle: 'Wpis trwa przez cały dzień', last: 'Początek poprzedniego dnia' } as const;
  // One History row; with a day piece (grouped view) it shows that day's clock range and report seconds.
  const historyEntryRow = (e: Entry, piece?: HistoryRow<Entry>, member?: { hidden: boolean }) => {
                    const t = data.tasks.find(x => same(x.id, e.task_id)); const p = data.projects.find(x => same(x.id, e.project_id)); const c = data.clients.find(x => same(x.id, p?.client_id));
          const isRunning = same(e.id, data.active?.id) && !data.active?.recovered && !data.active?.uncertain;
          const name = t?.name || 'zadanie'; const when = entryTimeRange(e.started_at, isRunning ? null : e.ended_at, now);
          const actions = !piece || piece.part === 'whole' || piece.part === 'first';
          const billingLabel = e.billable ? 'Oznacz jako nierozliczalny' : 'Oznacz jako rozliczalny';
          const pColour = p ? projectColour(p.id, p.colour) : null;
          const describeInline = actions && !isRunning;
          return <tr key={piece ? `${e.id}:${piece.date}` : e.id} data-entry-id={e.id} data-part={piece?.part} className={member ? 'history-group-member' : undefined} hidden={member?.hidden}><td><strong>{e.task_id === null ? 'Bez zadania' : highlightText(t?.name || 'Nieznane zadanie')}</strong>{describeInline
              ? <HistoryDescription description={e.description} label={name} disabled={busy || !loaded} highlight={highlightText}
                  onSave={(value, expected) => execute(() => invoke('set_entry_description', { entryId: Number(e.id), expected, description: value }), 'Opis został zapisany.')} />
              : e.description && <small className="entry-description">{highlightText(e.description)}</small>}</td>
            <td><span className="history-project-line">{pColour && <span className="project-swatch-inline" data-project-colour={pColour} aria-hidden="true" />}<span>{highlightText(c ? clientLabelById.get(String(c.id)) ?? c.name : '—')} / {highlightText(p?.name || '—')}</span></span><small className="entry-billing" data-billable={e.billable}>{e.billable ? 'Rozliczalny' : 'Nierozliczalny'}</small></td>
            <td className="entry-when">{piece
              ? <><time dateTime={e.started_at} title={formatPreciseDate(e.started_at)}>{piece.start}</time>–{isRunning ? 'w toku' : e.ended_at && <time dateTime={e.ended_at} title={formatPreciseDate(e.ended_at)}>{piece.end}</time>}{piece.part !== 'whole' && <small className="entry-part">{piecePartText[piece.part]}{piece.seconds !== null && ` · w tym dniu ${formatDuration(piece.seconds)}`}</small>}{piece.seconds === null && <small className="entry-part">Poza sumą raportu</small>}</>
              : <><time dateTime={e.started_at} title={formatPreciseDate(e.started_at)}>{when.start}</time>{' – '}{!isRunning && e.ended_at ? <time dateTime={e.ended_at} title={formatPreciseDate(e.ended_at)}>{when.end}</time> : when.end}</>}{e.manually_resolved && <small> (wskazane ręcznie)</small>}</td>
            <td className={!isRunning && e.duration_seconds == null ? 'duration pending' : 'duration'}>{isRunning ? (piece?.seconds !== null && piece?.seconds !== undefined ? formatDuration(piece.seconds) : 'W toku') : e.duration_seconds == null ? 'Do weryfikacji' : formatDuration(e.duration_seconds)}</td>
            <td className="entry-actions">{!actions ? <small className="entry-part">Operacje przy dniu rozpoczęcia</small> : isRunning ? <small className="entry-part">Trwa</small> : <div className="entry-actions-wrap"><button type="button" className="secondary" disabled={busy || !loaded || !!data.active?.recovered} aria-label={`Wznów: ${name}`} onClick={() => void execute(() => invoke('resume_entry', { sourceId: Number(e.id), expectedActiveId: data.active ? Number(data.active.id) : null }), 'Pomiar wznowiony.')}>Wznów</button>
              <EntryMenu label={`Więcej operacji: ${name}`} items={[
                { key: 'description', label: 'Zmień opis', ariaLabel: `Zmień opis: ${name}`, disabled: busy || !loaded, onSelect: () => entryEditor.current?.openEntry(Number(e.id), 'description') },
                { key: 'billing', label: billingLabel, ariaLabel: `${billingLabel}: ${name}`, disabled: busy || !loaded, onSelect: () => void execute(() => invoke('set_entry_billable', { entryId: Number(e.id), expected: e.billable, billable: !e.billable }), 'Zapisano rozliczalność wpisu.') },
                { key: 'correct', label: 'Popraw wpis', ariaLabel: `Popraw wpis: ${name}`, disabled: busy || !e.ended_at, onSelect: () => entryEditor.current?.openEntry(Number(e.id), 'start') },
                { key: 'history', label: 'Historia zmian', ariaLabel: `Historia zmian: ${name}`, onSelect: () => void showRevisions(e.id) },
                { key: 'delete', label: 'Usuń wpis', ariaLabel: `Usuń wpis: ${name}`, danger: true, disabled: busy || !e.ended_at, onSelect: () => setDeleting(e) },
              ]} /></div>}</td></tr>;
  };
  // Header of a group of identical neighbouring entries: count, shared task and project, overall range and the sum of
  // its rows. It only opens and closes the group and continues the newest entry; every change stays on the entry rows.
  const historyGroupRows = (date: string, group: HistoryGroup<Entry>) => {
    const id = `${date}:${group.key}`; const open = openGroups.has(id); const e = group.newest;
    const t = data.tasks.find(x => same(x.id, e.task_id)); const p = data.projects.find(x => same(x.id, e.project_id)); const c = data.clients.find(x => same(x.id, p?.client_id));
    const name = t?.name || 'zadanie'; const pColour = p ? projectColour(p.id, p.colour) : null;
    const count = group.rows.length;
    const toggle = () => setOpenGroups(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
    return [<tr key={`group:${id}`} className="history-group" data-group-size={count}>
      <td><button type="button" className="history-group-toggle" aria-expanded={open} aria-label={`${open ? 'Zwiń' : 'Rozwiń'} ${count} ${pluralForm(count, 'wpis', 'wpisy', 'wpisów')}: ${name}`} onClick={toggle}>
        <span className="history-group-count" aria-hidden="true">{count}</span>
        <span className="history-group-title"><strong>{e.task_id === null ? 'Bez zadania' : t?.name || 'Nieznane zadanie'}</strong>{e.description && <small className="entry-description">{e.description}</small>}</span>
        <Icon name={open ? 'up' : 'down'} className="history-group-caret" /></button></td>
      <td><span className="history-project-line">{pColour && <span className="project-swatch-inline" data-project-colour={pColour} aria-hidden="true" />}<span>{c ? clientLabelById.get(String(c.id)) ?? c.name : '—'} / {p?.name || '—'}</span></span><small className="entry-billing" data-billable={e.billable}>{e.billable ? 'Rozliczalny' : 'Nierozliczalny'}</small></td>
      <td className="entry-when">{group.start}–{group.end}</td>
      <td className="duration">{formatDuration(group.seconds)}</td>
      <td className="entry-actions"><div className="entry-actions-wrap"><button type="button" className="secondary" disabled={busy || !loaded || !!data.active?.recovered} aria-label={`Wznów: ${name}`} onClick={() => void execute(() => invoke('resume_entry', { sourceId: Number(e.id), expectedActiveId: data.active ? Number(data.active.id) : null }), 'Pomiar wznowiony.')}>Wznów</button></div></td></tr>,
      ...group.rows.map(row => historyEntryRow(row.entry, row, { hidden: !open }))];
  };
  if (restoreDone) return <div className="app-shell"><main><section className="card"><h1>Kopia została przywrócona</h1><p>Ze względów bezpieczeństwa zamknij aplikację i uruchom ją ponownie. Jeśli kopia zawierała otwarty pomiar, po uruchomieniu będzie on wymagał weryfikacji.</p><p>Kopia danych sprzed przywrócenia: <code>{restoreDone}</code>. Nie jest szyfrowana.</p>{error && <div role="alert" className="alert error">{error}</div>}<button className="primary" onClick={() => invoke('exit_after_restore').catch(e => setError(`Nie udało się zamknąć aplikacji: ${String(e)}`))}>Zamknij aplikację</button></section></main></div>;

  const navItems: { id: AppView; label: string; hint: string; icon: JSX.Element }[] = [
    { id: 'timer', label: 'Timer', hint: 'Timer (Alt+1)', icon: <Icon name="clock" size={20} /> },
    { id: 'calendar', label: 'Kalendarz', hint: 'Kalendarz (Alt+2)', icon: <Icon name="calendar" size={20} /> },
    { id: 'reports', label: 'Raporty', hint: 'Raporty (Alt+3)', icon: <Icon name="chart" size={20} /> },
    { id: 'projects', label: 'Projekty', hint: 'Klienci i projekty (Alt+4)', icon: <Icon name="folder" size={20} /> },
    { id: 'settings', label: 'Ustawienia', hint: 'Ustawienia i kopia (Alt+5)', icon: <Icon name="sliders" size={20} /> },
  ];

  return <div className="app-shell app-workspace" data-view={view}>
    <aside className="sidebar" aria-label="Nawigacja główna">
      <div className="sidebar-top">
        <div className="brand">
          <BrandMark />
          <div><strong>TrackerMaster</strong><small>Twój czas, pod kontrolą</small></div>
        </div>
        <span className="local-pill"><span /> Lokalnie</span>
      </div>
      <nav className="view-switch" role="group" aria-label="Widok">
        {navItems.map(item => (
          <button key={item.id} type="button" title={item.hint} aria-pressed={view === item.id} onClick={() => showView(item.id)}>
            {item.icon}<span className="nav-label">{item.label}</span>
          </button>
        ))}
      </nav>
      <div className="sidebar-footer">
        <div className="topbar-actions">
          <button type="button" className="widget-open" title="Otwórz mini timer (Alt+W)" onClick={() => invoke('open_widget').catch(e => setError(`Nie udało się otworzyć widgetu: ${String(e)}`))}><Icon name="widget" size={18} /><span className="nav-label">Otwórz widget</span></button>
          <button type="button" className="secondary shortcut-help-open" aria-label="Skróty klawiaturowe (?)" title="Skróty klawiaturowe (?)" onClick={() => setShortcutsOpen(true)}><Icon name="keyboard" size={18} /></button>
        </div>
        <footer>Lokalnie na tym komputerze</footer>
      </div>
    </aside>
    <main className="app-main">
      {import.meta.env.VITE_TRACKER_TEST_MODE === '1' && <div role="note" className="alert warning test-strip"><Icon name="alert" /><strong>Wersja testowa.</strong> Korzysta z osobnej bazy na tym komputerze. Wprowadzaj wyłącznie fikcyjne dane.</div>}
      {error && <div role="alert" className="alert error">{error}</div>}
      {!loaded && <div role="status" className="alert error">Dane nie są aktualne. Odczytaj je ponownie przed wykonaniem kolejnej operacji. <button type="button" disabled={busy} onClick={retryRefresh}>Ponów odczyt</button></div>}
      {/* One compact review banner (UIQ-01): title and one sentence, the end-time form, the sleep note with the
          only button to the list, and the full rule under "Dlaczego?". The timer card stays visible at 1280×720. */}
      {loaded && data.active?.uncertain && !data.active.recovered && <div role="alert" className="alert pending timer-review">
        <p className="timer-review-lead"><strong>Nie można wiarygodnie wyświetlić czasu pomiaru.</strong> {data.active.has_sleep ? 'Uzupełnij brakujące czasy wybudzenia, a potem zatrzymaj pomiar przyciskiem pod licznikiem.' : 'Zatrzymaj pomiar przyciskiem pod licznikiem, aby go rozliczyć.'}</p>
        <SleepNote sleep={sleep} />
        <details className="timer-review-why"><summary>Dlaczego?</summary><p>Przyczyną mogło być uśpienie komputera, pominięte zdarzenie zasilania lub zmiana zegara. {data.active.has_sleep ? 'Jeśli na liście okresów uśpienia brakuje czasu wybudzenia, najpierw go uzupełnij. ' : ''}Następnie zatrzymaj pomiar: jeśli czasu nie da się potwierdzić, aplikacja nie zapisze końca i poprosi o faktyczny czas zakończenia.</p></details></div>}
      {loaded && data.active?.recovered && <div role="alert" className="alert pending timer-review">
        <p className="timer-review-lead"><strong>Pomiar wymaga weryfikacji.</strong> Rozpoczęto {formatDate(data.active.started_at)} — podaj faktyczny czas zakończenia. {data.active.has_sleep ? 'Czas do tej godziny zostanie zaliczony jako praca, z wyjątkiem okresów uśpienia, o których zdecydujesz.' : 'Cały czas do tej godziny, także przerwy, zostanie zaliczony jako praca.'}</p>
        <form noValidate className="timer-review-form" onSubmit={e => { e.preventDefault(); const end = parseLocalDate(recoveryEnd); if (!end) { setError('Sprawdź datę i godzinę zakończenia. Godzina nie może być nieistniejąca ani występować dwukrotnie przy zmianie czasu.'); return; } execute(() => invoke('recover_timer', { endedAt: end.toISOString(), expectedActiveId: Number(data.active!.id) }), 'Przerwany pomiar zapisano z ręcznie wskazanym zakończeniem.'); }}>
          <label>Data i godzina zakończenia <input type="datetime-local" step="1" required min={recoveryLimits.min} max={recoveryLimits.max} aria-invalid={recoveryProblem !== null} aria-describedby={recoveryProblem ? 'recovery-end-problem' : undefined} value={recoveryEnd} onChange={e => setRecoveryEnd(e.target.value)} /></label>{' '}
          <button type="submit" className="primary" disabled={busy || !loaded || !recoveryEnd || recoveryProblem === 'after' || recoveryProblem === 'invalid'}>Zapisz zakończenie</button>
          {recoveryProblem && <p id="recovery-end-problem" className="field-problem" role="status">{recoveryHints[recoveryProblem]}</p>}
        </form>
        <SleepNote sleep={sleep} />
        <details className="timer-review-why"><summary>Dlaczego?</summary><p>{data.active.has_sleep ? 'Jeśli praca zakończyła się przed uśpieniem komputera, wpisz tę godzinę — późniejsze okresy uśpienia nie będą liczone. Okres uśpienia, który trwał w chwili zakończenia, zostanie przycięty do tej godziny i pozostanie do Twojej decyzji. Pozostały czas między początkiem a wskazanym końcem, także niezarejestrowane przerwy, zostanie zaliczony jako praca.' : 'Cały okres między początkiem a wskazanym końcem zostanie zaliczony jako praca, także ewentualne przerwy.'}</p></details></div>}
      {loaded && !data.active?.recovered && !data.active?.uncertain && sleep.items.length > 0 && <div role="status" className="alert timer-review"><SleepNote sleep={sleep} /></div>}
      <SleepReadError sleep={sleep} />
      <AttentionBanner attention={attention} reportZone={attentionZone} now={now} hasActiveTimer={Boolean(data.active)}
        onStartFocus={() => { if (needsStructure) openStructure(); else { if (view !== 'timer') showView('timer'); openPicker(); } }} />
      {notice && <div role="status" className="alert success">{notice}</div>}
      <EntryDraftEditor ref={entryEditor} clients={data.clients} projects={data.projects} tasks={data.tasks}
        enabled={loaded && !busy} closeReady={closeReady} closeRequest={closeState?.step === 'draft' ? closeState.request : null}
        onResolveClose={handleResolveClose} onOpenChange={handleDraftOpenChange}
        onCommitted={async entryId => {
          setNotice('Zmiany wpisu zostały zapisane.');
          setReportRevision(version => version + 1);
          try {
            await refresh();
            if (revisions && same(revisions.entryId, entryId)) await showRevisions(entryId);
          } catch { setError('Zmiany zostały zapisane. Odśwież historię, aby je zobaczyć.'); }
        }} />
      {/* The list of periods to resolve (#26 / D4): the target of every "Przejdź do listy" note, in any view. */}
      <SleepPendingList sleep={sleep} />
      {describe && <section ref={descriptionRef} className="card history" aria-label="Edycja opisu"><form onSubmit={e => { e.preventDefault(); void execute(async () => { await invoke('set_entry_description', { entryId: Number(describe.id), expected: describe.expected, description: describe.value }); const id = describe.id; setDescribe(null); if (revisions && same(revisions.entryId, id)) await showRevisions(id); }, 'Opis został zapisany.'); }}><h2>Opis wpisu #{describe.id}</h2><label>Opis (opcjonalnie)<textarea value={describe.value} maxLength={2000} rows={3} onChange={e => setDescribe({ ...describe, value: e.target.value })} /></label><div className="actions"><button className="secondary" type="submit" disabled={busy || !loaded}>Zapisz opis</button><button className="secondary" type="button" disabled={busy} onClick={() => setDescribe(null)}>Anuluj</button></div></form></section>}
      {deleting && <div className="alert error" role="alert"><strong>Usunąć wpis #{deleting.id}?</strong> {formatPreciseDate(deleting.started_at)} – {deleting.ended_at && formatPreciseDate(deleting.ended_at)}. Nie będzie uwzględniany w zestawieniach; informacja o usunięciu pozostanie w historii. <button type="button" className="danger" disabled={busy || !loaded} onClick={() => void execute(async () => { await invoke('delete_time_entry', { entryId: Number(deleting.id), expectedStart: deleting.started_at, expectedEnd: deleting.ended_at }); setDeleting(null); if (deleted) await loadDeleted(); }, 'Wpis został usunięty z zestawień.')}>Potwierdź usunięcie</button>{' '}<button type="button" disabled={busy} onClick={() => setDeleting(null)}>Anuluj</button></div>}
      {revisions && <section ref={revisionSection} className="card" aria-label="Historia korekt"><div className="section-top"><h3>Historia zmian wpisu #{revisions.entryId}</h3><button className="secondary" type="button" onClick={() => { revisionsRequest.current++; setRevisions(null); }}>Zamknij</button></div>{revisions.origin && <p>Wpis powstał z odzyskanego szkicu wpisu #{revisions.origin.sourceEntryId} · {formatPreciseDate(revisions.origin.createdAt)}</p>}{!revisions.origin && revisions.items.length === 0 && revisions.billing.length === 0 && revisions.descriptions.length === 0 && <p className="muted">Ten wpis nie ma zapisanych zmian.</p>}{revisions.items.length > 0 && <ul>{revisions.items.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {formatPreciseDate(revision.before_start)} – {formatPreciseDate(revision.before_end)} ({formatDuration(revision.before_seconds)}) → {formatPreciseDate(revision.after_start)} – {formatPreciseDate(revision.after_end)} ({formatDuration(revision.after_seconds)})</li>)}</ul>}{revisions.billing.length > 0 && <ul>{revisions.billing.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {revision.before_billable ? 'Rozliczalny' : 'Nierozliczalny'} → {revision.after_billable ? 'Rozliczalny' : 'Nierozliczalny'}</li>)}</ul>}{revisions.descriptions.length > 0 && <ul>{revisions.descriptions.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {revision.before_description || 'Bez opisu'} → {revision.after_description || 'Bez opisu'}</li>)}</ul>}</section>}

      {/* Review of #128: outside the sticky timer view, so the welcome scrolls away instead of covering the page. */}
      {needsStructure && view === 'timer' && <Welcome shortcut={shortcut?.registered ? shortcut.shortcut : undefined} onAddProject={openStructure} onRestore={openRestore} />}
      <div className="timer-view" hidden={view !== 'timer'}>
        <section className="timer card" aria-label="Pomiar czasu">
          <div className="timer-launcher">
            <div className="timer-launcher-fields">
              <div className="timer-bar">
                <label className="timer-description">
                  <span className="sr-only">Opis nowego pomiaru (opcjonalnie)</span>
                  <input ref={timerDescriptionInput} value={timerDescription} maxLength={2000} disabled={busy || !loaded} onChange={e => setTimerDescription(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !data.active) { e.preventDefault(); runMainAction(); } }} placeholder="Nad czym pracujesz?" />
                </label>
                {data.active && <div className="actions timer-start timer-switch"><button type="button" className="secondary" disabled={startDisabled} title={startDisabled && loaded && !busy && !data.active.recovered ? 'Wybierz inny projekt lub zadanie, aby przełączyć pomiar.' : undefined} onClick={() => void startTimer()}><Icon name="switch" /><span className="timer-switch-label">Przełącz zadanie</span></button></div>}
              </div>
            </div>
            {/* Project pill (D1): opens the existing quick-start picker in a panel under the bar; selection logic is unchanged. */}
            <details className="timer-project" open={pickerOpen} onToggle={e => setPickerOpen(e.currentTarget.open)}>
              <summary className="timer-pill" data-empty={!selectedProject} data-switch={pillSwitch || undefined} title={selectedProject ? `${selectedTask ? `${selectedTask.name} · ` : ''}${selectedClient ? clientLabelById.get(String(selectedClient.id)) ?? selectedClient.name : '—'} / ${selectedProject.name}` : 'Wybierz projekt lub zadanie'}>
                <span className="timer-target" aria-live="polite">{selectedProject ? <>{pillSwitch ? <span className="timer-pill-prefix">Przełącz na:</span> : <span className="sr-only">Wybrano: </span>}<span className="project-swatch-inline" data-project-colour={projectColour(selectedProject.id, selectedProject.colour)} aria-hidden="true" /><strong className="timer-pill-name">{selectedProject.name}</strong>{selectedTask && <span className="timer-pill-task">{selectedTask.name}</span>}<span className="timer-pill-client">{selectedClient ? clientLabelById.get(String(selectedClient.id)) ?? selectedClient.name : '—'}</span></> : <><Icon name="folder" /> Wybierz projekt</>}</span>
                <Icon name="down" className="timer-pill-caret" />
              </summary>
              <div className="timer-picker"><MiniTimerTaskPicker emptyHint="Najpierw dodaj klienta i projekt w zakładce „Projekty”." input={pickerInput} choices={choices} recent={recent} selected={selectionKey(projectId, taskId)}
                disabled={busy || !loaded || !!data.active?.recovered} onSelect={chooseTimerTarget} /></div>
            </details>
            <div className="timer-clock-cluster">
              <div className="timer-clock-meta">
                {clockUnknown
                  ? <div className="clock clock-unknown" role="img" aria-label={loaded ? 'Czas do weryfikacji' : 'Czas nieznany'} aria-live="off"><span>—</span><span className="clock-sep">:</span><span>—</span><span className="clock-sep">:</span><span>—</span></div>
                  : <div className="clock" aria-live="off">{formatDuration(displayElapsed)}</div>}
                <span className={`status ${loaded && data.active && !data.active.recovered && !data.active.uncertain ? 'running' : loaded && (data.active?.recovered || data.active?.uncertain) ? 'pending' : ''}`}><span />{!loaded ? 'Brak danych' : data.active?.recovered || data.active?.uncertain ? 'Do weryfikacji' : data.active ? 'W trakcie' : 'Zatrzymany'}</span>
              </div>
              {/* The main action: one place and size for Start (Deep Teal) and Stop (coral). */}
              <div className={`actions timer-main ${main.kind === 'stop' ? 'timer-stop' : 'timer-start'}`}>
                <button type="button" className="primary" disabled={main.disabled} aria-describedby={main.kind === 'choose' ? 'timer-main-hint' : undefined} onClick={runMainAction}
                  title={`${main.kind === 'stop' ? 'Zatrzymaj pomiar' : 'Rozpocznij pomiar'}${shortcutTip}`}>
                  <Icon name={main.kind === 'stop' ? 'stop' : 'play'} size={18} /><span className="sr-only">{main.kind === 'stop' ? 'Zatrzymaj pomiar' : 'Rozpocznij pomiar'}</span>
                </button>
              </div>
            </div>
          </div>
          {shortcutDown && <p className="helper shortcut-warning" role="status">Skrót {shortcutLabel(shortcut!.shortcut || defaultShortcut)} jest obecnie niedostępny poza aplikacją.</p>}
          {openIdleStartedMs !== null && <p className="idle-indicator" role="status">{openIdleLabel(openIdleStartedMs, now, attentionZone)}</p>}
          {main.kind === 'choose' && <p id="timer-main-hint" className="helper timer-main-hint">{needsStructure ? 'Najpierw dodaj klienta i projekt.' : 'Najpierw wybierz projekt lub zadanie.'}</p>}
          {loaded && data.active && <div className="active-info"><span className="active-info-label"><span className="active-info-dot" aria-hidden="true" />Trwa pomiar</span><strong>{data.active.task_id === null ? 'Bez zadania' : activeTask?.name || 'Nieznane zadanie'}</strong><small>{activeClient ? clientLabelById.get(String(activeClient.id)) ?? activeClient.name : '—'} / {activeProject && <span className="project-swatch-inline" data-project-colour={projectColour(activeProject.id, activeProject.colour)} aria-hidden="true" />}{activeProject?.name || '—'}</small><small>{data.active.description || 'Bez opisu'}</small><button className="secondary compact" type="button" disabled={busy} onClick={() => setDescribe({ id: data.active!.id, expected: data.active!.description, value: data.active!.description })}>Zmień opis</button></div>}
          <div className="timer-subbar">
            <div className="timer-sub-controls">
              <details className="timer-lists"><summary>Wybierz z list</summary>
                <div className="selectors">
                  <label>Klient<select title={selectedClient ? clientLabelById.get(String(selectedClient.id)) : undefined} value={clientId} disabled={busy || !loaded} onChange={e => { setClientId(e.target.value); setProjectId(''); setTaskId(''); }}><option value="">Wybierz klienta</option>{data.clients.filter(c => showArchived || !c.archived).map(c => <option key={c.id} value={c.id}>{clientLabelById.get(String(c.id))}{c.archived ? ' (archiwum)' : ''}</option>)}</select></label>
                  <label>Projekt<select title={selectedProject?.name} value={projectId} disabled={busy || !loaded || !clientId} onChange={e => { setProjectId(e.target.value); setTaskId(''); }}><option value="">Wybierz projekt</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.archived ? ' (archiwum)' : ''}</option>)}</select></label>
                  <label>Zadanie<select title={selectedTask?.name} value={taskId} disabled={busy || !loaded || !projectId} onChange={e => setTaskId(e.target.value)}><option value="">Bez zadania</option>{tasks.map(t => <option key={t.id} value={t.id}>{t.name}{t.archived ? ' (archiwum)' : ''}</option>)}</select></label>
                </div>
              </details>
              <details className="timer-settings"><summary>Archiwum i rozliczalność</summary>
                <div className="archive-controls"><label><input type="checkbox" checked={showArchived} onChange={e => { setShowArchived(e.target.checked); if (!e.target.checked && selectedClient?.archived) { setClientId(''); setProjectId(''); setTaskId(''); } else if (!e.target.checked && selectedProject?.archived) { setProjectId(''); setTaskId(''); } else if (!e.target.checked && selectedTask?.archived) setTaskId(''); }} /> Pokaż archiwum klientów, projektów i zadań</label>
                {selectedClient && <button className="secondary" disabled={busy || !loaded || (!selectedClient.archived && !!selectedClient.internal)} title={selectedClient.internal && !selectedClient.archived ? 'Wbudowanej kategorii nie można zarchiwizować.' : undefined} onClick={() => execute(async () => { await invoke('archive_client', { clientId: Number(clientId), archived: !selectedClient.archived }); if (!selectedClient.archived && !showArchived) { setClientId(''); setProjectId(''); setTaskId(''); } }, selectedClient.archived ? 'Klient przywrócony. Projekty pozostają w archiwum.' : 'Klient przeniesiony do archiwum; historia pozostaje dostępna.')}>{selectedClient.archived ? 'Przywróć klienta' : 'Archiwizuj klienta'}</button>}
                {selectedProject && <button className="secondary" disabled={busy || !loaded} onClick={() => execute(async () => { await invoke('archive_project', { projectId: Number(projectId), archived: !selectedProject.archived }); if (!selectedProject.archived && !showArchived) { setProjectId(''); setTaskId(''); } }, selectedProject.archived ? 'Projekt przywrócony.' : 'Projekt przeniesiony do archiwum; historia pozostaje dostępna.')}>{selectedProject.archived ? 'Przywróć projekt' : 'Archiwizuj projekt'}</button>}
                {selectedTask && <button className="secondary" disabled={busy || !loaded} onClick={() => execute(async () => { await invoke('archive_task', { taskId: Number(taskId), archived: !selectedTask.archived }); if (!selectedTask.archived && !showArchived) setTaskId(''); }, selectedTask.archived ? 'Zadanie przywrócone.' : 'Zadanie przeniesione do archiwum; historia pozostaje dostępna.')}>{selectedTask.archived ? 'Przywróć zadanie' : 'Archiwizuj zadanie'}</button>}</div>
                {selectedProject && <div className="archive-controls"><label><input type="checkbox" checked={selectedProject.billable} disabled={busy || !loaded} onChange={e => void execute(() => invoke('set_project_billable', { projectId: Number(selectedProject.id), expected: selectedProject.billable, billable: e.target.checked }), 'Zapisano domyślną rozliczalność projektu.')} /> Nowe pomiary projektu są domyślnie rozliczalne</label></div>}
                {selectedProject && <p className="helper">Nie zmienia wcześniejszych ani trwających pomiarów.</p>}
                {loaded && data.active && <div className="archive-controls"><label><input type="checkbox" checked={data.active.billable} disabled={busy} onChange={e => void execute(() => invoke('set_entry_billable', { entryId: Number(data.active!.id), expected: data.active!.billable, billable: e.target.checked }), 'Zapisano rozliczalność pomiaru.')} /> Ten pomiar jest rozliczalny</label></div>}
              </details>
            </div>
            <div className="timer-sub-stats">
              <p className="timer-totals" aria-label="Suma czasu, wszyscy klienci">{totals ? totals.text : 'Dziś — · Tydzień —'}{totals?.needsReview && <span className="timer-totals-note"> · raport zawiera uwagi</span>}</p>
            </div>
          </div>
        </section>
      </div>

      <Report
        clients={data.clients} projects={data.projects} tasks={data.tasks} loaded={loaded} revision={reportRevision} summary={allClients} hasUnsavedEdit={hasUnsavedReportEdit}
        hidden={view !== 'timer' && view !== 'reports'}
        open={view === 'reports'}
        onOpenChange={next => showView(next ? 'reports' : 'timer')}
        onEditEntry={entryId => entryEditor.current?.openEntry(entryId, 'start')}
        onShowHistory={entryId => { void showRevisions(entryId, true); }}
      />

      <section className="card history" hidden={view !== 'timer'}>
        <div className="section-top"><div><p className="section-kicker">TWOJA AKTYWNOŚĆ</p><h2>Historia pomiarów</h2></div>{loaded && <span className="count">{isSearchMode && searchResult ? `${searchResult.entries.length} ${pluralForm(searchResult.entries.length, 'wpis', 'wpisy', 'wpisów')}` : entries.length === 500 ? 'Ostatnie 500 wpisów' : `${entries.length} wpisów`}</span>}</div>
        <HistorySearchBar inputRef={historySearchInput} query={historyQuery}
          onQueryChange={next => { setHistoryQuery(next); setHistoryPageLimit(SEARCH_PAGE_ENTRIES); }}
          onFocusChange={setHistorySearchFocused}
          onClearAll={() => { setHistoryQuery(''); setHistoryRangeMode('all'); setHistoryPageLimit(SEARCH_PAGE_ENTRIES); historySearchInput.current?.focus(); }}
          rangeMode={historyRangeMode}
          onRangeModeChange={next => { setHistoryRangeMode(next); if (next === 'custom' && (!historyCustomRange.from || !historyCustomRange.through) && searchToday) setHistoryCustomRange({ from: searchToday, through: searchToday }); setHistoryPageLimit(SEARCH_PAGE_ENTRIES); }}
          customRange={historyCustomRange}
          onCustomRangeChange={next => { setHistoryCustomRange(next); setHistoryPageLimit(SEARCH_PAGE_ENTRIES); }}
          customInvalid={searchCustomInvalid}
          isSearchMode={isSearchMode} loaded={loaded} reportFailed={allClients.failed} reportReady={Boolean(allClients.read)}
          totalsPending={searchTotalsPending} summary={searchResult} baseReady={Boolean(searchBaseView) && !searchTotalsPending} />
        <details><summary>Dodaj czas ręcznie</summary><p className="muted">Projekt wybierz powyżej. Godziny w strefie komputera.</p>
          <form onSubmit={e => { e.preventDefault(); const start = parseLocalDate(manualStart); const end = parseLocalDate(manualEnd); if (!start || !end) { setError('Sprawdź daty i godziny. Godzina nie może być nieistniejąca ani występować dwukrotnie przy zmianie czasu.'); return; } void execute(async () => { await invoke('create_project_manual_entry', { projectId: Number(projectId), taskId: taskId ? Number(taskId) : null, startedAt: start.toISOString(), endedAt: end.toISOString(), description: manualDescription }); setManualStart(''); setManualEnd(''); setManualDescription(''); }, 'Wpis czasu został dodany.'); }}>
            <div className="selectors"><label>Rozpoczęcie<input type="datetime-local" step="1" required value={manualStart} onChange={e => setManualStart(e.target.value)} /></label><label>Zakończenie<input type="datetime-local" step="1" required value={manualEnd} onChange={e => setManualEnd(e.target.value)} /></label></div>
            <label>Opis (opcjonalnie)<input value={manualDescription} maxLength={2000} onChange={e => setManualDescription(e.target.value)} /></label>
            <button className="secondary" type="submit" disabled={busy || !loaded || !projectId || !!selectedClient?.archived || !!selectedProject?.archived || !!selectedTask?.archived || !manualStart || !manualEnd}>Dodaj wpis</button>
          </form>
        </details>
        {isSearchMode ? (
          loaded && allClients.read && !searchCustomInvalid && !searchTotalsPending && searchResult && searchPage && searchResult.entries.length > 0 && searchPage.days.length > 0 && <>
            <p className="helper history-zone">Strefa raportu: {allClients.read.data.time_zone}. Sumy dni dla dopasowanych wpisów.</p>
            <div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead>
              {searchPage.days.map(day => <tbody key={day.date} aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><tr className="history-day"><th scope="rowgroup" colSpan={5}><span>{day.label}</span><span className="history-day-total">{formatDuration(day.seconds)}</span></th></tr>{day.rows.map(row => {
                const entry = snapshotById.get(String(row.entry.id)) ?? (same(row.entry.id, data.active?.id) && data.active ? data.active : row.entry as Entry);
                return historyEntryRow(entry, { ...row, entry });
              })}</tbody>)}</table></div>
            {searchPage.shownEntries < searchPage.totalEntries && <div className="history-search-more">
              <span className="muted">Wyświetlono {searchPage.shownEntries} z {searchPage.totalEntries} wpisów; suma powyżej obejmuje wszystkie</span>
              <button type="button" className="secondary" onClick={() => setHistoryPageLimit(limit => limit + SEARCH_PAGE_ENTRIES)}>
                Pokaż kolejne ({Math.min(SEARCH_PAGE_ENTRIES, searchPage.totalEntries - searchPage.shownEntries)})
              </button>
            </div>}
          </>
        ) : !loaded ? <p className="muted">Historia jest niedostępna do czasu ponownego odczytu danych.</p> : entries.length === 0 ? <div className="empty"><div className="empty-icon"><Icon name="clock" size={20} /></div><strong>Tu pojawi się Twoja historia</strong><p>Rozpocznij pierwszy pomiar, aby zobaczyć zapisane wpisy.</p></div> : limitedHistory && limitedHistory.groups.length > 0
          ? <><p className="helper history-zone">Strefa raportu: {allClients.read?.data.time_zone}. Suma dnia: wszyscy klienci, z aktywnym pomiarem. Wpis przez północ jest w obu dniach, każdy z czasem tego dnia.</p><div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead>
            {limitedHistory.groups.map(day => <tbody key={day.date} aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><tr className="history-day"><th scope="rowgroup" colSpan={5}><span>{day.label}</span><span className="history-day-total">{formatDuration(day.seconds)}</span></th></tr>{groupHistoryRows(day.rows, data.active?.id).flatMap(item => item.kind === 'group' ? historyGroupRows(day.date, item) : [historyEntryRow(item.row.entry, item.row)])}</tbody>)}</table></div>
            {limitedHistory.shownRows < limitedHistory.totalRows && <div className="history-search-more">
              <span className="muted">Wyświetlono {limitedHistory.shownRows} z {limitedHistory.totalRows} wierszy historii</span>
              <button type="button" className="secondary" onClick={() => setHistoryShownLimit(limit => limit + 50)}>
                Pokaż starsze ({Math.min(50, limitedHistory.totalRows - limitedHistory.shownRows)})
              </button>
            </div>}</>
          : <div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead><tbody>{entries.slice(0, historyShownLimit).map(e => historyEntryRow(e))}</tbody></table></div>}
        <details onToggle={e => { if (e.currentTarget.open) void loadDeleted(); }}><summary>Usunięte wpisy</summary><p className="muted">Te wpisy nie są uwzględniane w aktywnej historii. Zachowano je wraz z historią zmian.</p><button type="button" className="secondary" onClick={() => void loadDeleted()}>Odśwież listę</button>{deleted === null ? <p className="muted">Odczytywanie lub brak dostępu do listy.</p> : deleted.length === 0 ? <p className="muted">Brak usuniętych wpisów.</p> : <ul>{deleted.map(entry => <li key={entry.id}><strong>{entry.task_id === null ? 'Bez zadania' : data.tasks.find(task => same(task.id, entry.task_id))?.name || 'Nieznane zadanie'}</strong> · {formatPreciseDate(entry.started_at)} – {formatPreciseDate(entry.ended_at)} · {formatDuration(entry.duration_seconds)} · usunięto {formatPreciseDate(entry.deleted_at)}{' '}<button type="button" className="secondary" onClick={() => void showRevisions(entry.id)}>Historia zmian</button></li>)}</ul>}{deleted?.length === 500 && <p className="muted">Wyświetlono ostatnie 500 usuniętych wpisów.</p>}</details>
      </section>

      <ProjectsView
        hidden={view !== 'projects'}
        clients={data.clients}
        projects={data.projects}
        tasks={data.tasks}
        clientLabelById={clientLabelById}
        clientId={clientId}
        projectId={projectId}
        taskId={taskId}
        selectedClient={selectedClient}
        selectedProject={selectedProject}
        selectedTask={selectedTask}
        names={names}
        clientlessProject={clientlessProject}
        newProjectColour={newProjectColour}
        rename={rename}
        showArchived={showArchived}
        busy={busy}
        loaded={loaded}
        onSelectTarget={(cId, pId, tId, openTimer) => {
          setClientId(cId);
          setProjectId(pId);
          setTaskId(tId);
          if (openTimer) showView('timer');
        }}
        onNamesChange={patch => setNames(old => ({ ...old, ...patch }))}
        onClientlessChange={setClientlessProject}
        onNewProjectColourChange={setNewProjectColour}
        onRenameChange={setRename}
        onShowArchivedChange={setShowArchived}
        onCreate={create}
        execute={execute}
      />

      <div className="settings-view" id="dane-i-ustawienia" aria-label="Ustawienia" hidden={view !== 'settings'}>
        <div className="admin-grid">
          <ShortcutSettings onChange={setShortcut} onOpenHelp={() => setShortcutsOpen(true)} />
          <AttentionSettingsPanel onChange={attention.setSettings} />
          <AutostartSettings />
          <ThemeSettings />
          <section className="card" aria-label="Bezpieczeństwo danych"><div className="section-top"><div><p className="section-kicker">TWOJE DANE</p><h2>Kopia zapasowa</h2></div></div><p className="muted">Utwórz lokalną kopię bazy danych, również podczas trwającego pomiaru.</p><div className="actions"><button className="secondary" type="button" disabled={!loaded || busy} onClick={() => void execute(async () => { setLastBackup(await invoke<string>('create_backup')); }, 'Kopia została utworzona i sprawdzona.')}>Utwórz kopię</button><button className="secondary" type="button" disabled={!loaded || busy} onClick={() => void execute(async () => { setDatabaseHealth(await invoke<DatabaseHealth>('diagnose_database')); }, 'Sprawdzono bazę danych.')}>Sprawdź bazę</button></div>{lastBackup && <p role="status">Kopia została zapisana: <code>{lastBackup}</code>. Zawiera dane klientów i nie jest szyfrowana.</p>}{databaseHealth && <p role="status">Baza poprawna · Klienci: {databaseHealth.clients} · Projekty: {databaseHealth.projects} · Zadania: {databaseHealth.tasks} · Zakończone wpisy: {databaseHealth.completed_entries} · Otwarte pomiary: {databaseHealth.open_entries}</p>}
            <details id="restore-backup"><summary>Przywróć kopię</summary><p className="muted">Podaj pełną ścieżkę do pliku kopii. Przed przywróceniem aplikacja sprawdzi plik i utworzy kopię obecnych danych. Zakończ aktywny pomiar.</p><label>Ścieżka do kopii <input type="text" value={restorePath} disabled={busy || !!restorePreview} onChange={e => setRestorePath(e.target.value)} placeholder="C:\\...\\kopia.sqlite3" /></label>{' '}{!restorePreview && <button className="secondary" type="button" disabled={busy || !restorePath.trim()} onClick={() => void prepareRestore()}>Sprawdź kopię</button>}
              {restorePreview && <div><p role="status">Kopia zawiera: klientów {restorePreview.health.clients}, projektów {restorePreview.health.projects}, zadań {restorePreview.health.tasks}, zakończonych wpisów {restorePreview.health.completed_entries}, otwartych pomiarów {restorePreview.health.open_entries}.</p><p>Uwaga: przywrócenie zastąpi CAŁĄ obecną bazę danych tego komputera. Wpisy, klienci i projekty z obu komputerów NIE ZOSTANĄ SCALONE. Przed zastąpieniem powstanie lokalna kopia bezpieczeństwa dotychczasowych danych; po przywróceniu konieczny będzie restart aplikacji.</p>{restorePreview.health.open_entries > 0 && <p>Otwarty pomiar z kopii będzie wymagał weryfikacji po ponownym uruchomieniu.</p>}<label><input type="checkbox" checked={restoreConfirmed} onChange={e => setRestoreConfirmed(e.target.checked)} /> Rozumiem, że dane tego komputera zostaną zastąpione, a historie obu komputerów nie będą łączone.</label><div className="actions"><button className="danger" type="button" disabled={busy || !loaded || !!data.active || !restoreConfirmed} onClick={() => void applyRestore()}>Przywróć kopię</button><button className="secondary" type="button" disabled={busy} onClick={() => void cancelRestore()}>Anuluj</button></div>{data.active && <p className="muted">Zakończ lub rozlicz aktywny pomiar przed przywróceniem.</p>}</div>}
            </details>
          </section>
        </div>
      </div>

      {view === 'calendar' && <CalendarShell report={allClients} catalog={catalog} loaded={loaded} now={now} snapshotFresh={now - snapshotAt <= 5000}
        snapshotActive={data.active ? { id: data.active.id, project_id: data.active.project_id, task_id: data.active.task_id, started_at: data.active.started_at, description: data.active.description, billable: data.active.billable, recovered: data.active.recovered, uncertain: data.active.uncertain, idle: openIdleStartedMs !== null } : null}
        editable={loaded && !busy} closeReady={closeReady} closeRequest={closeState?.step === 'calendar' ? closeState.request : null}
        onResolveClose={handleResolveClose} onEditorState={handleCalendarEditorState}
        onEntrySaved={async () => { setReportRevision(version => version + 1); await refresh(); }} />}
    </main>
    {shortcutsOpen && <KeyboardShortcutsDialog globalShortcut={shortcut?.shortcut ?? null} onClose={() => setShortcutsOpen(false)} />}
  </div>;
}
