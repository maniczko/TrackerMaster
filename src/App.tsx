import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { base64ToBytes, bytesToBase64, isMobileUserAgent, triggerBrowserDownload } from './binaryTransfer';
import Report from './Report';
import ShortcutSettings from './ShortcutSettings';
import AttentionSettingsPanel from './AttentionSettings';
import AttentionBanner from './AttentionBanner';
import { openIdleLabel } from './attentionSchedule';
import { useAttention } from './useAttention';
import AutostartSettings from './AutostartSettings';
import { SleepNote, SleepPendingList, SleepReadError, usePendingSleep } from './SleepPending';
import EntryDraftEditor from './EntryDraftEditor';
import type { EntryDraftEditorHandle } from './EntryDraftEditor';
import { localInputRange, localRangeProblem, parseLocalDate } from './localDateTime';
import type { LocalRangeProblem } from './localDateTime';
import { sentence } from './messageText';
import { clientLabels } from './clientLabels';
import EntryMenu from './EntryMenu';
import HistorySearchBar from './HistorySearchBar';
import type { HistoryRangeMode } from './HistorySearchBar';
import { buildSearchIndex, dataDateBounds, matchEntries, SEARCH_PAGE_ENTRIES, searchBase, searchHighlightParts, searchHistoryPage, searchSummary, searchTerms } from './historySearch';
import { pluralForm } from './plural';
import { reportPresetRange } from './reportPresets';
import { validReportFilter } from './reportFilterStorage';
import { entryTimeRange } from './historyFormat';
import { defaultShortcut, shortcutLabel } from './shortcut';
import { MiniTimerTaskPicker } from './MiniTimerPanel';
import { barContext, choicesFor, createActionSettle, createRequestGate, favoriteChoices, projectColour, projectPath, recentChoices, taskName } from './miniTimerModel';
import type { Choice, ResolvedFavorite } from './miniTimerModel';
import ThemeSettings from './ThemeSettings';
import MobileEntrySheet from './MobileEntrySheet';
import type { MobileSheetMode } from './MobileEntrySheet';
import { CloseIcon, HistoryClockIcon, PlayIcon, StarIcon, StopIcon } from './MobileIcons';
import { classifyHorizontalSwipe, isMobileShellLayout, mobileTimeRangeLabel, syncTabForView, triggerHapticFeedback } from './mobileUx';
import type { MobileTab } from './mobileUx';
import { mainAction, selectionFor, selectionKey, startBlocked } from './timerChoice';
import { historyDays, liveTimerTotals, timerTotals, totalsBaseData } from './reportDayModel';
import { dateInZone } from './reportTime';
import type { HistoryRow } from './reportDayModel';
import { snapshotSignature, useAllClientsReport } from './useAllClientsReport';
import CalendarShell from './CalendarShell';
import './miniTimer.css';

type Id = number | string;
type Client = { id: Id; name: string; archived: boolean };
type Project = { id: Id; client_id: Id; name: string; archived: boolean; billable: boolean };
type Task = { id: Id; project_id: Id; name: string; archived: boolean };
type Entry = { id: Id; task_id: Id | null; project_id: Id; started_at: string; ended_at: string | null; duration_seconds?: number | null; recovered?: boolean; uncertain?: boolean; has_sleep?: boolean; excluded_sleep_ms?: number; open_idle_started_ms?: number | null; elapsed_seconds?: number | null; manually_resolved?: boolean; billable: boolean; description: string;
  // Only for the snapshot signature (review of #101, N1): decisions of completed entries' periods and of the running timer's periods.
  sleep_periods?: { id: number; startedMs: number; endedMs: number | null; decision: string; source?: string; manualResume?: boolean }[]; period_states?: { id: number; ended_ms: number | null; decision: string }[] };
type DeletedEntry = { id: Id; task_id: Id | null; project_id: Id; started_at: string; ended_at: string; duration_seconds: number; deleted_at: string };
type Revision = { id: Id; changed_at: string; before_start: string; before_end: string; before_seconds: number; after_start: string; after_end: string; after_seconds: number };
type BillingRevision = { id: Id; changed_at: string; before_billable: boolean; after_billable: boolean };
type DescriptionRevision = { id: Id; changed_at: string; before_description: string; after_description: string };
type DraftOrigin = { sourceEntryId: Id; createdAt: string };
type DatabaseHealth = { schema_version: number; clients: number; projects: number; tasks: number; completed_entries: number; open_entries: number };
type RestorePreview = { token: string; health: DatabaseHealth };
type EncryptedBackupResult = { path: string; filename: string; exportedLocation?: string | null; base64?: string | null };
type ShortcutStatus = { registered: boolean; message: string; shortcut: string };
export type EditorCloseRequest = { id: number; action: 'hide' | 'quit' };
type EditorCloseState = { request: EditorCloseRequest; step: 'calendar' | 'draft' } | null;
export type FavoriteEntry = { id: Id; project_id: Id; task_id: Id | null; description: string; billable: boolean };
export type Snapshot = { clients: Client[]; projects: Project[]; tasks: Task[]; active: Entry | null; entries: Entry[]; favorites?: FavoriteEntry[] };
const EMPTY: Snapshot = { clients: [], projects: [], tasks: [], active: null, entries: [], favorites: [] };
export const same = (a: Id | undefined | null, b: Id | undefined | null) => a != null && b != null && String(a) === String(b);
const isMobileDevice = isMobileUserAgent();
export const formatDuration = (value: number) => {
  const seconds = Math.max(0, Math.floor(value));
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
};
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
  const [pendingUndoDelete, setPendingUndoDelete] = useState<{ entry: Entry; timerId: number } | null>(null);
  const pendingUndoRef = useRef<{ entry: Entry; timerId: number } | null>(null);
  pendingUndoRef.current = pendingUndoDelete;
  const [deleted, setDeleted] = useState<DeletedEntry[] | null>(null);
  const [lastBackup, setLastBackup] = useState('');
  const [encryptedBackupInfo, setEncryptedBackupInfo] = useState('');
  const [backupPassword, setBackupPassword] = useState('');
  const [backupPasswordConfirm, setBackupPasswordConfirm] = useState('');
  const [databaseHealth, setDatabaseHealth] = useState<DatabaseHealth | null>(null);
  const [restorePath, setRestorePath] = useState('');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const restoreFileInput = useRef<HTMLInputElement>(null);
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
  const [snapshotPerfAt, setSnapshotPerfAt] = useState(0);
  const [perfNow, setPerfNow] = useState(() => (typeof performance !== 'undefined' ? performance.now() : 0));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || isMobileDevice) return;
    let timer = 0;
    const sync = () => {
      if (timer) window.clearTimeout(timer);
      const next = window.innerWidth;
      if (next <= 0) return;
      if (next > 640) {
        setViewportWidth(next);
        return;
      }
      // Require a brief settle before collapsing desktop tables into mobile cards so transient
      // WebView metrics resets (e.g. screenshot emulation clears) never unmount open menus.
      timer = window.setTimeout(() => {
        if (window.innerWidth > 0) setViewportWidth(window.innerWidth);
      }, 80);
    };
    sync();
    window.addEventListener('resize', sync);
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)') : null;
    mq?.addEventListener('change', sync);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('resize', sync);
      mq?.removeEventListener('change', sync);
    };
  }, []);
  const isMobileShell = isMobileShellLayout(isMobileDevice, viewportWidth);
  const [mobileTab, setMobileTab] = useState<MobileTab>('timer');
  const [mobileSetupOpen, setMobileSetupOpen] = useState(false);
  const [mobileSheet, setMobileSheet] = useState<MobileSheetMode | null>(null);
  const [pendingLaunchSheet, setPendingLaunchSheet] = useState<MobileSheetMode | null>(null);
  const [shortcut, setShortcut] = useState<ShortcutStatus | null>(null);
  const readShortcut = useCallback(() => {
    if (isMobileDevice) return;
    invoke<ShortcutStatus>('shortcut_status').then(setShortcut, () => setShortcut(null));
  }, []);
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
  // A first run needs the structure forms; keep the section open once it was shown.
  useEffect(() => { if (needsStructure) setSettingsOpen(true); }, [needsStructure]);
  const openStructure = () => {
    setSettingsOpen(true);
    if (isMobileShell) setMobileTab('settings');
    window.setTimeout(() => document.getElementById('new-client')?.focus(), 0);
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
      setSnapshotPerfAt(performance.now());
      setPerfNow(performance.now());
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
    let disposed = false;
    let unlistenCompanion: (() => void) | null = null;
    let unlistenSheet: (() => void) | null = null;
    void listen('tracker-state-changed', () => {
      if (disposed) return;
      setNow(Date.now());
      setPerfNow(performance.now());
      setReportRevision(version => version + 1);
      void readSnapshot(true).catch(() => {});
    }).then(fn => {
      if (disposed) fn();
      else unlistenCompanion = fn;
    }).catch(() => {});
    if (isMobileDevice) {
      const acceptSheet = (mode: unknown) => {
        if (mode === 'new' || mode === 'pick' || mode === 'active') {
          setPendingLaunchSheet(mode);
        }
      };
      void invoke<string | null>('take_pending_mobile_sheet').then(mode => {
        if (!disposed) acceptSheet(mode);
      }).catch(() => {});
      void listen<string>('tracker-open-sheet', event => {
        if (disposed) return;
        acceptSheet(event.payload);
        void invoke('take_pending_mobile_sheet').catch(() => {});
      }).then(fn => {
        if (disposed) fn();
        else unlistenSheet = fn;
      }).catch(() => {});
    }
    const syncForeground = () => {
      if (document.visibilityState === 'hidden') return;
      setNow(Date.now());
      setPerfNow(performance.now());
      void readSnapshot(true).catch(() => {});
    };
    const timer = window.setInterval(() => { setNow(Date.now()); setPerfNow(performance.now()); }, 1000);
    const sync = window.setInterval(() => readSnapshot(true).catch(e => setError(`Nie udało się odczytać danych: ${String(e)}`)), 2500);
    document.addEventListener('visibilitychange', syncForeground);
    window.addEventListener('focus', syncForeground);
    return () => {
      disposed = true;
      unlistenCompanion?.();
      unlistenSheet?.();
      window.clearInterval(timer);
      window.clearInterval(sync);
      document.removeEventListener('visibilitychange', syncForeground);
      window.removeEventListener('focus', syncForeground);
    };
  }, [refresh, readSnapshot]);

  useEffect(() => {
    if (!isMobileDevice || !loaded || !pendingLaunchSheet) return;
    const mode = pendingLaunchSheet;
    setPendingLaunchSheet(null);
    if (needsStructure) {
      openStructure();
      return;
    }
    setView('timer');
    try { window.localStorage.setItem('trackermaster.view.v1', 'timer'); } catch { /* convenience only */ }
    setMobileTab(mode === 'new' ? 'history' : 'timer');
    setError('');
    setMobileSheet(mode);
  }, [loaded, needsStructure, pendingLaunchSheet]);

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
  const choices = useMemo(() => choicesFor(data), [data]);
  const recent = useMemo(() => recentChoices(choices, data.entries), [choices, data.entries]);
  const favorites = useMemo(() => favoriteChoices(choices, data.favorites), [choices, data.favorites]);
  const swipeOrigin = useRef<{ key: string; x: number; y: number } | null>(null);
  const [swipeCard, setSwipeCard] = useState<{ key: string; dx: number } | null>(null);
  const findFavoriteFor = useCallback(
    (pId: Id, tId: Id | null, description = '') => (data.favorites ?? []).find(
      fav => same(fav.project_id, pId) && (tId == null ? fav.task_id === null : same(fav.task_id, tId)) && fav.description === description,
    ),
    [data.favorites],
  );
  const catalog = useMemo(() => ({ clients: data.clients, projects: data.projects, tasks: data.tasks }), [data.clients, data.projects, data.tasks]);
  // Day/week totals and History day groups come from the report's own calculation (all clients).
  // Read again after every confirmed change (reportRevision) and whenever the snapshot shows other data,
  // e.g. a start or stop from the mini timer; the open report itself still follows reportRevision only.
  const shownData = useMemo(() => snapshotSignature(data.entries, data.active), [data.entries, data.active]);
  const allClients = useAllClientsReport(loaded, `${reportRevision}|${shownData}`);
  // Timer or calendar (DEV-24). Only what is shown changes: the timer, its state and any open edit stay mounted.
  const [view, setView] = useState<'timer' | 'calendar'>(() => { try { return window.localStorage.getItem('trackermaster.view.v1') === 'calendar' ? 'calendar' : 'timer'; } catch { return 'timer'; } });
  const showView = (next: 'timer' | 'calendar') => {
    setView(next);
    if (isMobileShell) setMobileTab(prev => syncTabForView(prev, next));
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
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        if (view !== 'timer') showView('timer');
        window.setTimeout(() => {
          historySearchInput.current?.focus();
          historySearchInput.current?.scrollIntoView({ block: 'nearest' });
        }, 0);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);
  const historyGroups = useMemo(() => {
    if (!allClients.read) return null;
    try { return historyDays(entries, allClients.read.data, catalog, allClients.read.at); } catch { return null; }
  }, [entries, allClients.read, catalog]);
  const startDisabled = startBlocked({ busy, loaded, projectId, taskId, client: selectedClient, project: selectedProject, task: selectedTask, active: data.active });
  const main = mainAction({ busy, loaded, projectId, taskId, client: selectedClient, project: selectedProject, task: selectedTask, active: data.active });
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
  const wallElapsed = data.active
    ? (now - new Date(data.active.started_at).getTime() - (data.active.excluded_sleep_ms ?? 0) - openIdleMs) / 1000
    : 0;
  const backendElapsed = data.active?.elapsed_seconds;
  const useBackendMonotonic =
    Boolean(data.active) &&
    !data.active?.recovered &&
    !data.active?.uncertain &&
    backendElapsed != null &&
    snapshotPerfAt > 0 &&
    (isMobileDevice || Math.abs(wallElapsed - backendElapsed) > 2);
  const elapsed = data.active
    ? useBackendMonotonic
      ? Math.max(0, backendElapsed! + Math.max(0, (perfNow - snapshotPerfAt) / 1000))
      : Math.max(0, wallElapsed)
    : 0;
  const displayElapsed = Number.isFinite(elapsed) ? elapsed : 0;
  const notificationPromptedRef = useRef(false);
  const ensureMobileNotificationPermission = useCallback(() => {
    if (!isMobileDevice || notificationPromptedRef.current) return;
    notificationPromptedRef.current = true;
    void invoke<string>('get_notification_permission')
      .then(state => {
        if (state === 'prompt') {
          return invoke<string>('request_notification_permission');
        }
        return state;
      })
      .catch(() => {});
  }, []);

  function startTimer() {
    ensureMobileNotificationPermission();
    return execute(async () => { await invoke('start_project_timer', { projectId: Number(projectId), taskId: taskId ? Number(taskId) : null, expectedActiveId: data.active ? Number(data.active.id) : null, description: timerDescription }); setTimerDescription(''); }, data.active ? 'Przełączono zadanie.' : 'Pomiar uruchomiony.');
  }
  function runMainAction() {
    if (main.disabled) return;
    if (main.kind === 'choose') {
      // Like the mini timer: Start without a project leads to the project search.
      if (needsStructure) openStructure();
      else { pickerInput.current?.focus(); pickerInput.current?.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    // Double click in either direction: Stop → Start must not start a timer, Start → Stop must not end it.
    if (!mainSettle.allows(Date.now())) return;
    mainSettle.mark(Date.now());
    triggerHapticFeedback();
    const settled = () => mainSettle.mark(Date.now());
    if (main.kind === 'stop') void execute(() => invoke('stop_timer', { expectedActiveId: Number(data.active!.id) }), 'Pomiar zatrzymany.').finally(settled);
    else void startTimer().finally(settled);
  }
  function triggerQuickStart(choice: Choice) {
    if (busy || !loaded || !!data.active?.recovered) return;
    if (!mainSettle.allows(Date.now())) return;
    mainSettle.mark(Date.now());
    triggerHapticFeedback();
    ensureMobileNotificationPermission();
    setClientId(String(choice.client.id));
    setProjectId(String(choice.project.id));
    setTaskId(choice.task ? String(choice.task.id) : '');
    const settled = () => mainSettle.mark(Date.now());
    void execute(
      async () => {
        await invoke('start_project_timer', {
          projectId: Number(choice.project.id),
          taskId: choice.task ? Number(choice.task.id) : null,
          expectedActiveId: data.active ? Number(data.active.id) : null,
          description: '',
        });
      },
      data.active ? 'Przełączono zadanie.' : 'Pomiar uruchomiony.',
    ).finally(settled);
  }
  function toggleFavoritePreset(targetProjectId: Id, targetTaskId: Id | null, description: string, billable: boolean) {
    if (busy || !loaded) return;
    const pinned = Boolean(findFavoriteFor(targetProjectId, targetTaskId, description));
    triggerHapticFeedback(8);
    void execute(
      () => invoke('toggle_favorite_preset', {
        projectId: Number(targetProjectId),
        taskId: targetTaskId === null ? null : Number(targetTaskId),
        description,
        billable,
      }),
      pinned ? 'Usunięto z Ulubionych.' : 'Przypięto do Ulubionych ★',
    );
  }
  function triggerFavoriteStart(fav: ResolvedFavorite) {
    if (busy || !loaded || !!data.active?.recovered) return;
    if (!mainSettle.allows(Date.now())) return;
    mainSettle.mark(Date.now());
    triggerHapticFeedback();
    ensureMobileNotificationPermission();
    setClientId(String(fav.choice.client.id));
    setProjectId(String(fav.choice.project.id));
    setTaskId(fav.choice.task ? String(fav.choice.task.id) : '');
    const settled = () => mainSettle.mark(Date.now());
    void execute(
      () => invoke('start_favorite_timer', {
        favoriteId: Number(fav.favorite.id),
        expectedActiveId: data.active ? Number(data.active.id) : null,
      }),
      data.active ? 'Przełączono na Ulubione ★' : 'Uruchomiono Ulubione ★',
    ).finally(settled);
  }
  function chooseTimerTarget(key: string) {
    const next = selectionFor(choices, key);
    if (!next) return;
    setClientId(next.clientId); setProjectId(next.projectId); setTaskId(next.taskId);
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
      try { await refresh(); setNotice(message); return true; }
      catch (e) {
        setError(`${message} Nie udało się odświeżyć danych: ${sentence(e)} Ponów odczyt, nie operację.`);
        return false;
      }
    } finally { writes.endWrite(); setBusy(false); }
  }
  async function commitPendingUndoDelete(target?: { entry: Entry; timerId: number } | null) {
    const pending = target ?? pendingUndoRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timerId);
    if (pendingUndoRef.current?.entry.id === pending.entry.id) {
      pendingUndoRef.current = null;
      setPendingUndoDelete(null);
    }
    await execute(async () => {
      await invoke('delete_time_entry', {
        entryId: Number(pending.entry.id),
        expectedStart: pending.entry.started_at,
        expectedEnd: pending.entry.ended_at,
      });
    }, 'Wpis został usunięty z zestawień.');
  }
  function scheduleSwipeDelete(entry: Entry) {
    if (!entry.ended_at) return;
    if (pendingUndoRef.current) {
      void commitPendingUndoDelete(pendingUndoRef.current);
    }
    const timerId = window.setTimeout(() => {
      if (pendingUndoRef.current?.entry.id === entry.id) {
        void commitPendingUndoDelete(pendingUndoRef.current);
      }
    }, 4500);
    const next = { entry, timerId };
    pendingUndoRef.current = next;
    setPendingUndoDelete(next);
  }
  function undoSwipeDelete() {
    const current = pendingUndoRef.current;
    if (!current) return;
    window.clearTimeout(current.timerId);
    pendingUndoRef.current = null;
    setPendingUndoDelete(null);
    triggerHapticFeedback();
    setNotice('Przywrócono wpis.');
  }
  useEffect(() => () => {
    if (pendingUndoRef.current) window.clearTimeout(pendingUndoRef.current.timerId);
  }, []);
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
  async function createEncryptedBackup(event: FormEvent) {
    event.preventDefault();
    setError(''); setNotice(''); setEncryptedBackupInfo('');
    if (backupPassword.trim().length < 8) {
      setError('Podaj hasło kopii (co najmniej 8 znaków).');
      return;
    }
    if (backupPassword !== backupPasswordConfirm) {
      setError('Powtórzone hasło kopii nie zgadza się z pierwszym.');
      return;
    }
    setBusy(true);
    try {
      const result = await invoke<EncryptedBackupResult>('create_encrypted_backup', { password: backupPassword });
      if (result.base64) {
        triggerBrowserDownload(base64ToBytes(result.base64), 'application/octet-stream', result.filename);
      }
      setBackupPassword('');
      setBackupPasswordConfirm('');
      const locationText = result.exportedLocation ?? result.path;
      setEncryptedBackupInfo(locationText);
      setNotice('Zaszyfrowana kopia (.tmbak) została utworzona i zweryfikowana.');
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function prepareRestore() {
    setBusy(true); setError(''); setNotice('');
    try {
      const password = restorePassword ? restorePassword : null;
      if (restoreFile) {
        if (restoreFile.size > 64 * 1024 * 1024) {
          throw new Error('Wybrany plik kopii przekracza dopuszczalny rozmiar (64 MB).');
        }
        const raw = new Uint8Array(await restoreFile.arrayBuffer());
        setRestorePreview(await invoke<RestorePreview>('prepare_backup_restore_bytes', {
          bytesBase64: bytesToBase64(raw),
          password,
        }));
      } else {
        setRestorePreview(await invoke<RestorePreview>('prepare_backup_restore', {
          path: restorePath,
          password,
        }));
      }
      setRestoreConfirmed(false);
    }
    catch (e) { setRestorePreview(null); setError(String(e)); }
    finally { setBusy(false); }
  }
  async function cancelRestore() {
    if (!restorePreview) return;
    try {
      await invoke('cancel_backup_restore', { token: restorePreview.token });
      setRestorePreview(null);
      setRestoreConfirmed(false);
      setRestorePassword('');
    }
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
      setRestorePassword(''); setRestoreFile(null);
      if (restoreFileInput.current) restoreFileInput.current.value = '';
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
    const command = `create_${kind}`;
    const args = kind === 'client' ? { name } : kind === 'project' ? { clientId: Number(clientId), name } : { projectId: Number(projectId), name };
    await execute(async () => {
      const id = String(await invoke<number>(command, args));
      if (kind === 'client') { setClientId(id); setProjectId(''); setTaskId(''); }
      if (kind === 'project') { setProjectId(id); setTaskId(''); }
      if (kind === 'task') setTaskId(id);
      setNames(old => ({ ...old, [kind]: '' }));
    }, kind === 'client' ? 'Klient dodany. Możesz teraz dodać projekt.' : kind === 'project' ? 'Projekt dodany. Możesz teraz dodać zadanie.' : 'Zadanie dodane. Możesz rozpocząć pomiar.');
  };

  // UI hints only; recover_timer stays the source of truth (it also rejects an end before the start).
  const recoveryStart = data.active?.recovered ? Date.parse(data.active.started_at) : null;
  const recoveryLimits = localInputRange(recoveryStart, now);
  const recoveryProblem = localRangeProblem(recoveryEnd, recoveryStart, now);

  const clockUnknown = !loaded || !!data.active?.recovered || !!data.active?.uncertain;
  const shortcutHint = !isMobileDevice && shortcut && <p className="shortcut-hint">{data.active ? 'Zatrzymaj skrótem' : 'Skrót uruchamia pomiar z mini timera:'}{' '}
    {shortcutLabel(shortcut.shortcut || defaultShortcut).split(' + ').map((key, index) => <span key={key}>{index > 0 && ' + '}<kbd>{key}</kbd></span>)}
    {!shortcut.registered && <span> · obecnie niedostępny poza aplikacją</span>}</p>;

  const highlightText = (text: string) => {
    if (!isSearchMode || !searchTermsList.length || !text) return text;
    return searchHighlightParts(text, searchTermsList).map((part, index) =>
      part.hit ? <mark key={index} className="search-hit">{part.text}</mark> : part.text);
  };
  const piecePartText = { whole: '', first: 'Ciąg dalszy następnego dnia', middle: 'Wpis trwa przez cały dzień', last: 'Początek poprzedniego dnia' } as const;
  // One History item context reused across desktop table rows and mobile touch cards.
  const buildHistoryItem = (e: Entry, piece?: HistoryRow<Entry>) => {
    const t = data.tasks.find(x => same(x.id, e.task_id));
    const p = data.projects.find(x => same(x.id, e.project_id));
    const c = data.clients.find(x => same(x.id, p?.client_id));
    const isRunning = same(e.id, data.active?.id) && !data.active?.recovered && !data.active?.uncertain;
    const name = t?.name || 'zadanie';
    const when = entryTimeRange(e.started_at, isRunning ? null : e.ended_at, now);
    const actions = !piece || piece.part === 'whole' || piece.part === 'first';
    const billingLabel = e.billable ? 'Oznacz jako nierozliczalny' : 'Oznacz jako rozliczalny';
    const isFav = Boolean(findFavoriteFor(e.project_id, e.task_id, e.description));
    const canPinFav = Boolean(p && !p.archived && c && !c.archived && (!e.task_id || (t && !t.archived)));
    const favLabel = isFav ? 'Odepnij z Ulubionych ★' : 'Przypnij do Ulubionych ★';
    const menuItems = [
      { key: 'favorite', label: favLabel, ariaLabel: `${favLabel}: ${name}`, disabled: busy || !loaded || (!isFav && !canPinFav), onSelect: () => toggleFavoritePreset(e.project_id, e.task_id, e.description, e.billable) },
      { key: 'description', label: 'Zmień opis', ariaLabel: `Zmień opis: ${name}`, disabled: busy || !loaded, onSelect: () => { if (isMobileShell) setMobileTab('history'); entryEditor.current?.openEntry(Number(e.id), 'description'); } },
      { key: 'billing', label: billingLabel, ariaLabel: `${billingLabel}: ${name}`, disabled: busy || !loaded, onSelect: () => void execute(() => invoke('set_entry_billable', { entryId: Number(e.id), expected: e.billable, billable: !e.billable }), 'Zapisano rozliczalność wpisu.') },
      { key: 'correct', label: 'Popraw wpis', ariaLabel: `Popraw wpis: ${name}`, disabled: busy || !e.ended_at, onSelect: () => { if (isMobileShell) setMobileTab('history'); entryEditor.current?.openEntry(Number(e.id), 'start'); } },
      { key: 'history', label: 'Historia zmian', ariaLabel: `Historia zmian: ${name}`, onSelect: () => void showRevisions(e.id) },
      { key: 'delete', label: 'Usuń wpis', ariaLabel: `Usuń wpis: ${name}`, danger: true, disabled: busy || !e.ended_at, onSelect: () => setDeleting(e) },
    ];
    return { t, p, c, isRunning, name, when, actions, menuItems };
  };
  const historyEntryRow = (e: Entry, piece?: HistoryRow<Entry>) => {
    const { t, p, c, isRunning, name, when, actions, menuItems } = buildHistoryItem(e, piece);
    return <tr key={piece ? `${e.id}:${piece.date}` : e.id} data-entry-id={e.id} data-part={piece?.part}><td><strong>{e.task_id === null ? 'Bez zadania' : highlightText(t?.name || 'Nieznane zadanie')}</strong>{e.description && <small className="entry-description">{highlightText(e.description)}</small>}</td>
      <td>{highlightText(c ? clientLabelById.get(String(c.id)) ?? c.name : '—')} / {highlightText(p?.name || '—')}<small className="entry-billing" data-billable={e.billable}>{e.billable ? 'Rozliczalny' : 'Nierozliczalny'}</small></td>
      <td className="entry-when">{piece
        ? <><time dateTime={e.started_at} title={formatPreciseDate(e.started_at)}>{piece.start}</time>–{isRunning ? 'w toku' : e.ended_at && <time dateTime={e.ended_at} title={formatPreciseDate(e.ended_at)}>{piece.end}</time>}{piece.part !== 'whole' && <small className="entry-part">{piecePartText[piece.part]}{piece.seconds !== null && ` · w tym dniu ${formatDuration(piece.seconds)}`}</small>}{piece.seconds === null && <small className="entry-part">Poza sumą raportu</small>}</>
        : <><time dateTime={e.started_at} title={formatPreciseDate(e.started_at)}>{when.start}</time>{' – '}{!isRunning && e.ended_at ? <time dateTime={e.ended_at} title={formatPreciseDate(e.ended_at)}>{when.end}</time> : when.end}</>}{e.manually_resolved && <small> (wskazane ręcznie)</small>}</td>
      <td className={!isRunning && e.duration_seconds == null ? 'duration pending' : 'duration'}>{isRunning ? (piece?.seconds !== null && piece?.seconds !== undefined ? formatDuration(piece.seconds) : 'W toku') : e.duration_seconds == null ? 'Do weryfikacji' : formatDuration(e.duration_seconds)}</td>
      <td className="entry-actions">{!actions ? <small className="entry-part">Operacje przy dniu rozpoczęcia</small> : isRunning ? <small className="entry-part">Trwa</small> : <><button type="button" className="secondary" disabled={busy || !loaded || !!data.active?.recovered} aria-label={`Wznów: ${name}`} onClick={() => void execute(() => invoke('resume_entry', { sourceId: Number(e.id), expectedActiveId: data.active ? Number(data.active.id) : null }), 'Pomiar wznowiony.')}>Wznów</button>
        <EntryMenu label={`Więcej operacji: ${name}`} items={menuItems} /></>}</td></tr>;
  };
  const historyEntryCard = (e: Entry, piece?: HistoryRow<Entry>) => {
    if (pendingUndoDelete && same(pendingUndoDelete.entry.id, e.id)) return null;
    const { t, p, c, isRunning, name, when, actions, menuItems } = buildHistoryItem(e, piece);
    const pending = !isRunning && e.duration_seconds == null;
    const durationText = isRunning
      ? (piece?.seconds !== null && piece?.seconds !== undefined ? formatDuration(piece.seconds) : 'W toku')
      : pending ? 'Do weryfikacji' : formatDuration(e.duration_seconds!);
    const intervalText = piece
      ? `${piece.start} – ${isRunning ? 'w toku' : piece.end}`
      : mobileTimeRangeLabel(when.start, when.end || null, isRunning);
    const cardKey = piece ? `${e.id}:${piece.date}` : String(e.id);
    const swipeAllowed = actions && !isRunning && !busy && loaded;
    const isSwiping = swipeAllowed && swipeCard?.key === cardKey;
    const swipeDx = isSwiping ? swipeCard.dx : 0;
    const swipeIntent = isSwiping && Math.abs(swipeDx) >= 18 ? (swipeDx > 0 ? 'resume' : 'delete') : undefined;
    const endSwipe = () => {
      if (swipeOrigin.current?.key === cardKey) swipeOrigin.current = null;
      setSwipeCard(cur => (cur?.key === cardKey ? null : cur));
    };
    const onCardPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
      if (!swipeAllowed || event.button > 0) return;
      if ((event.target as Element | null)?.closest('button, a, input, [role="menu"], [role="menuitem"], summary')) return;
      swipeOrigin.current = { key: cardKey, x: event.clientX, y: event.clientY };
    };
    const onCardPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
      const origin = swipeOrigin.current;
      if (!origin || origin.key !== cardKey) return;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      if (Math.abs(dy) > 28 && Math.abs(dy) > Math.abs(dx)) {
        endSwipe();
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) >= Math.abs(dy)) {
        setSwipeCard({ key: cardKey, dx: Math.max(-96, Math.min(96, dx)) });
      }
    };
    const onCardPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
      const origin = swipeOrigin.current;
      if (!origin || origin.key !== cardKey) return;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      const intent = classifyHorizontalSwipe(dx, dy);
      endSwipe();
      if (intent === 'resume' && !data.active?.recovered) {
        triggerHapticFeedback();
        void execute(() => invoke('resume_entry', { sourceId: Number(e.id), expectedActiveId: data.active ? Number(data.active.id) : null }), 'Pomiar wznowiony.');
      } else if (intent === 'delete' && e.ended_at) {
        triggerHapticFeedback();
        scheduleSwipeDelete(e);
      }
    };
    return <div key={cardKey} className="mobile-entry-swipe-wrap">
      {swipeIntent && <div className="mobile-entry-swipe-bg" data-intent={swipeIntent} aria-hidden="true"><span>{swipeIntent === 'resume' ? <><PlayIcon size={14} /> Wznów</> : 'Usuń'}</span></div>}
      <article className="mobile-entry-card"
        data-entry-id={e.id} data-part={piece?.part}
        data-project-colour={p ? projectColour(p.id) : undefined}
        data-running={isRunning || undefined}
        data-pending={pending || undefined}
        data-swiping={isSwiping && Math.abs(swipeDx) > 10 ? 'true' : undefined}
        style={isSwiping && Math.abs(swipeDx) > 10 ? { transform: `translateX(${swipeDx}px)` } : undefined}
        onPointerDown={onCardPointerDown}
        onPointerMove={onCardPointerMove}
        onPointerUp={onCardPointerUp}
        onPointerCancel={endSwipe}>
        <div className="mobile-entry-top">
          <div className="mobile-entry-title">
            <strong>{e.task_id === null ? 'Bez zadania' : highlightText(t?.name || 'Nieznane zadanie')}</strong>
            {e.description && <small className="entry-description">{highlightText(e.description)}</small>}
            <small>{highlightText(c ? clientLabelById.get(String(c.id)) ?? c.name : '—')} / {highlightText(p?.name || '—')}</small>
          </div>
          <span className={pending ? 'duration pending' : 'duration'}>{durationText}</span>
        </div>
        <div className="mobile-entry-bottom">
          <div className="mobile-entry-when">
            <span>{intervalText}{e.manually_resolved ? ' (wskazane ręcznie)' : ''}</span>
            <span className="entry-billing" data-billable={e.billable}>{e.billable ? 'Rozliczalny' : 'Nierozliczalny'}</span>
            {piece && piece.part !== 'whole' && <span className="entry-part">{piecePartText[piece.part]}{piece.seconds !== null && ` · w tym dniu ${formatDuration(piece.seconds)}`}</span>}
            {piece && piece.seconds === null && <span className="entry-part">Poza sumą raportu</span>}
          </div>
          <div className="mobile-entry-actions">
            {!actions ? <small className="entry-part">Operacje przy dniu rozpoczęcia</small> : isRunning ? <small className="entry-part">Trwa</small> : <>
              <button type="button" className="secondary mobile-entry-play" disabled={busy || !loaded || !!data.active?.recovered} aria-label={`Wznów: ${name}`} onClick={() => { triggerHapticFeedback(); void execute(() => invoke('resume_entry', { sourceId: Number(e.id), expectedActiveId: data.active ? Number(data.active.id) : null }), 'Pomiar wznowiony.'); }}><PlayIcon size={15} /></button>
              <EntryMenu label={`Więcej operacji: ${name}`} items={menuItems} />
            </>}
          </div>
        </div>
      </article>
    </div>;
  };
  const selectedChoice = selectedProject && selectedClient
    ? choices.find(choice => same(choice.project.id, selectedProject.id) && same(choice.task?.id ?? null, selectedTask?.id ?? null))
    : undefined;
  const stickyFallbackChoice = selectedChoice ?? recent[0];
  const stickyContext = barContext(data, data.active, stickyFallbackChoice);
  const stickyActive = Boolean(data.active && !data.active.recovered && !data.active.uncertain);
  const stickyPending = Boolean(data.active && (data.active.recovered || data.active.uncertain));
  const runStickyAction = () => {
    if (!loaded || busy) return;
    if (stickyPending) {
      showView('timer');
      setMobileTab('timer');
      return;
    }
    if (data.active) {
      runMainAction();
      return;
    }
    if (selectedProject && !startDisabled) {
      runMainAction();
      return;
    }
    if (stickyFallbackChoice) {
      triggerQuickStart(stickyFallbackChoice);
      return;
    }
    if (needsStructure) openStructure();
    else { showView('timer'); setMobileTab('timer'); }
  };
  if (restoreDone) return <div className="app-shell"><main><section className="card"><h1>Kopia została przywrócona</h1><p>{isMobileDevice ? 'Zamknij aplikację i otwórz TrackerMaster ponownie z ekranu głównego telefonu. Jeśli kopia zawierała otwarty pomiar, po uruchomieniu będzie on wymagał weryfikacji.' : 'Ze względów bezpieczeństwa zamknij aplikację i uruchom ją ponownie. Jeśli kopia zawierała otwarty pomiar, po uruchomieniu będzie on wymagał weryfikacji.'}</p><p>Kopia bezpieczeństwa danych sprzed przywrócenia: <code>{restoreDone}</code>. Jest to lokalna kopia robocza bez hasła.</p>{error && <div role="alert" className="alert error">{error}</div>}<button className="primary" onClick={() => invoke('exit_after_restore').catch(e => setError(`Nie udało się zamknąć aplikacji: ${String(e)}`))}>Zamknij aplikację</button></section></main></div>;

  return <div className="app-shell" data-mobile-shell={isMobileShell ? 'true' : undefined} data-mobile-setup-open={isMobileShell && (mobileSetupOpen || needsStructure) ? 'true' : undefined}>
    <header className="topbar"><div className="brand"><span className="brand-mark" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 48 48" aria-hidden="true"><path d="M24 11.5A12.5 12.5 0 1 1 11.5 24" fill="none" stroke="currentColor" strokeWidth="5.5" strokeLinecap="round" /><circle cx="15.161" cy="15.161" r="4" className="brand-dot" /></svg></span><div><strong>TrackerMaster</strong><small>Twój czas, pod kontrolą</small></div></div>
      <div className="view-switch" hidden={isMobileShell} role="group" aria-label="Widok"><button type="button" aria-pressed={view === 'timer'} onClick={() => showView('timer')}>Timer</button><button type="button" aria-pressed={view === 'calendar'} onClick={() => showView('calendar')}>Kalendarz</button></div>
      <div className="topbar-actions">{!isMobileDevice && <button className="widget-open" onClick={() => invoke('open_widget').catch(e => setError(`Nie udało się otworzyć widgetu: ${String(e)}`))}>Otwórz widget</button>}<span className="local-pill"><span aria-hidden="true" /> {isMobileDevice ? 'Lokalnie w telefonie' : 'Lokalnie na tym komputerze'}</span></div></header>
    <main>
      {import.meta.env.VITE_TRACKER_TEST_MODE === '1' && <div role="note" className="alert warning"><strong>Wersja testowa.</strong> Korzysta z osobnej bazy na tym komputerze. Wprowadzaj wyłącznie fikcyjne dane.</div>}
      <div className="heading" hidden={isMobileShell || view !== 'timer'}><div><h1>Rejestracja czasu</h1><p className="subtitle">Wybierz projekt i skup się na pracy. Resztą zajmie się licznik.</p></div><div className="date">{new Intl.DateTimeFormat('pl-PL', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}</div></div>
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
        onStartFocus={() => { if (needsStructure) openStructure(); else { pickerInput.current?.focus(); pickerInput.current?.scrollIntoView({ block: 'nearest' }); } }} />
      {notice && <div role="status" className="alert success">{notice}</div>}
      {isMobileShell && mobileTab === 'history' && <div className="mobile-history-subtabs" role="group" aria-label="Widok historii">
        <button type="button" aria-pressed={view === 'timer'} onClick={() => showView('timer')}>Lista wpisów</button>
        <button type="button" aria-pressed={view === 'calendar'} onClick={() => showView('calendar')}>Kalendarz</button>
      </div>}
      <div className="timer-view" hidden={isMobileShell ? (view === 'calendar' && mobileTab === 'history') : view !== 'timer'}>
      <section className="timer card" aria-label="Pomiar czasu" hidden={isMobileShell && mobileTab !== 'timer'}>
        <div className="timer-layout">
          <div className="timer-now">
          <div className="section-top"><div><p className="section-kicker">AKTUALNY POMIAR</p><h2>Timer</h2></div><span className={`status ${loaded && data.active && !data.active.recovered && !data.active.uncertain ? 'running' : loaded && (data.active?.recovered || data.active?.uncertain) ? 'pending' : ''}`}><span />{!loaded ? 'Brak danych' : data.active?.recovered || data.active?.uncertain ? 'Do weryfikacji' : data.active ? 'W trakcie' : 'Zatrzymany'}</span></div>
          {clockUnknown
            ? <div className="clock clock-unknown" role="img" aria-label={loaded ? 'Czas do weryfikacji' : 'Czas nieznany'} aria-live="off"><span>—</span><span className="clock-sep">:</span><span>—</span><span className="clock-sep">:</span><span>—</span></div>
            : <div className="clock" aria-live="off">{formatDuration(displayElapsed)}</div>}<p className="clock-caption">{!loaded ? 'Nie można ustalić stanu pomiaru' : data.active?.recovered || data.active?.uncertain ? 'Pomiar wymaga weryfikacji' : data.active ? (openIdleStartedMs !== null ? 'Czas zatrzymany do decyzji o bezczynności' : 'Czas zapisze się przy zatrzymaniu') : 'Wybierz projekt lub zadanie, aby rozpocząć'}</p>
          {openIdleStartedMs !== null && <p className="idle-indicator" role="status">{openIdleLabel(openIdleStartedMs, now, attentionZone)}</p>}
          <p className="timer-totals" aria-label="Suma czasu, wszyscy klienci">{totals ? totals.text : 'Dziś — · Tydzień —'}{totals?.needsReview && <span className="timer-totals-note"> · raport zawiera uwagi</span>}</p>
          {isMobileShell && !data.active && <div className="mobile-quick-desc"><input aria-label="Opis nowego pomiaru (opcjonalnie)" value={timerDescription} maxLength={2000} disabled={busy || !loaded} onChange={e => setTimerDescription(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); runMainAction(); } }} placeholder="Nad czym pracujesz?" /></div>}
          {/* The main action: one place and size for Start (Deep Teal) and Stop (coral). */}
          <div className={`actions timer-main ${main.kind === 'stop' ? 'timer-stop' : 'timer-start'}`}>
            <button type="button" className="primary" disabled={main.disabled} aria-describedby={main.kind === 'choose' ? 'timer-main-hint' : undefined} onClick={runMainAction}>
              {main.kind === 'stop' ? <StopIcon size={15} /> : <PlayIcon size={15} />} {main.kind === 'stop' ? 'Zatrzymaj' : 'Rozpocznij'}
            </button>
          </div>
          {main.kind === 'choose' && <p id="timer-main-hint" className="helper timer-main-hint">{needsStructure ? 'Najpierw dodaj klienta i projekt.' : 'Najpierw wybierz projekt lub zadanie.'}</p>}
          {(!data.active || (loaded && !data.active.recovered && !data.active.uncertain)) && shortcutHint}
          {loaded && data.active && <div className="active-info"><span>AKTYWNY POMIAR</span><strong>{data.active.task_id === null ? 'Bez zadania' : activeTask?.name || 'Nieznane zadanie'}</strong><small>{activeClient ? clientLabelById.get(String(activeClient.id)) : '—'} / {activeProject?.name || '—'}</small><small>{data.active.description || 'Bez opisu'}</small><button className="secondary" type="button" disabled={busy} onClick={() => { if (isMobileShell && !data.active?.recovered && !data.active?.uncertain) setMobileSheet('active'); else setDescribe({ id: data.active!.id, expected: data.active!.description, value: data.active!.description }); }}>{isMobileShell ? 'Opis i rozliczalność' : 'Zmień opis'}</button></div>}
          </div>
          <div className="timer-setup">
          {needsStructure && <p className="alert">Aby rozpocząć pomiar, dodaj najpierw klienta i projekt. <button type="button" className="secondary" onClick={openStructure}>Dodaj klienta i projekt</button></p>}
          {/* Toggl-like bar: description and Start/Switch stay at the top, above the picker results (UIQ-01: visible without scrolling). */}
          <div className="timer-bar">
            <label className="timer-description">Opis nowego pomiaru (opcjonalnie)<input ref={timerDescriptionInput} value={timerDescription} maxLength={2000} disabled={busy || !loaded} onChange={e => setTimerDescription(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !data.active) { e.preventDefault(); runMainAction(); } }} placeholder="Nad czym pracujesz?" /></label>
            {data.active && <div className="actions timer-start timer-switch"><button type="button" className="secondary" disabled={startDisabled} title={startDisabled && loaded && !busy && !data.active.recovered ? 'Wybierz inny projekt lub zadanie, aby przełączyć pomiar.' : undefined} onClick={() => void startTimer()}><span aria-hidden="true">⇄</span> Przełącz zadanie</button></div>}
          </div>
          <p className="timer-target" aria-live="polite">{selectedProject ? <>Wybrano: <strong>{selectedTask ? selectedTask.name : 'Bez zadania'}</strong> · {selectedClient ? clientLabelById.get(String(selectedClient.id)) : '—'} / {selectedProject.name}</> : 'Wybierz projekt lub zadanie poniżej.'}</p>
          <div className="timer-picker"><MiniTimerTaskPicker emptyHint="Najpierw dodaj klienta i projekt w sekcji „Dane i ustawienia” poniżej, w tym oknie." input={pickerInput} choices={choices} recent={recent} favorites={favorites} selected={selectionKey(projectId, taskId)}
            disabled={busy || !loaded || !!data.active?.recovered} onSelect={chooseTimerTarget} /></div>
          <details className="timer-lists"><summary>Wybierz z list: klient, projekt, zadanie</summary>
          <div className="selectors">
            <label>Klient<select title={selectedClient ? clientLabelById.get(String(selectedClient.id)) : undefined} value={clientId} disabled={busy || !loaded} onChange={e => { setClientId(e.target.value); setProjectId(''); setTaskId(''); }}><option value="">Wybierz klienta</option>{data.clients.filter(c => showArchived || !c.archived).map(c => <option key={c.id} value={c.id}>{clientLabelById.get(String(c.id))}{c.archived ? ' (archiwum)' : ''}</option>)}</select></label>
            <label>Projekt<select title={selectedProject?.name} value={projectId} disabled={busy || !loaded || !clientId} onChange={e => { setProjectId(e.target.value); setTaskId(''); }}><option value="">Wybierz projekt</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.archived ? ' (archiwum)' : ''}</option>)}</select></label>
            <label>Zadanie<select title={selectedTask?.name} value={taskId} disabled={busy || !loaded || !projectId} onChange={e => setTaskId(e.target.value)}><option value="">Bez zadania</option>{tasks.map(t => <option key={t.id} value={t.id}>{t.name}{t.archived ? ' (archiwum)' : ''}</option>)}</select></label>
          </div>
          </details>
          <p className="helper">Jednocześnie może trwać jeden pomiar. Zadanie jest opcjonalne.</p>
          <details className="timer-settings"><summary>Archiwum i rozliczalność</summary>
          <div className="archive-controls"><label><input type="checkbox" checked={showArchived} onChange={e => { setShowArchived(e.target.checked); if (!e.target.checked && selectedClient?.archived) { setClientId(''); setProjectId(''); setTaskId(''); } else if (!e.target.checked && selectedProject?.archived) { setProjectId(''); setTaskId(''); } else if (!e.target.checked && selectedTask?.archived) setTaskId(''); }} /> Pokaż archiwum klientów, projektów i zadań</label>
          {selectedClient && <button className="secondary" disabled={busy || !loaded} onClick={() => execute(async () => { await invoke('archive_client', { clientId: Number(clientId), archived: !selectedClient.archived }); if (!selectedClient.archived && !showArchived) { setClientId(''); setProjectId(''); setTaskId(''); } }, selectedClient.archived ? 'Klient przywrócony. Projekty pozostają w archiwum.' : 'Klient przeniesiony do archiwum; historia pozostaje dostępna.')}>{selectedClient.archived ? 'Przywróć klienta' : 'Archiwizuj klienta'}</button>}
          {selectedProject && <button className="secondary" disabled={busy || !loaded} onClick={() => execute(async () => { await invoke('archive_project', { projectId: Number(projectId), archived: !selectedProject.archived }); if (!selectedProject.archived && !showArchived) { setProjectId(''); setTaskId(''); } }, selectedProject.archived ? 'Projekt przywrócony.' : 'Projekt przeniesiony do archiwum; historia pozostaje dostępna.')}>{selectedProject.archived ? 'Przywróć projekt' : 'Archiwizuj projekt'}</button>}
          {selectedTask && <button className="secondary" disabled={busy || !loaded} onClick={() => execute(async () => { await invoke('archive_task', { taskId: Number(taskId), archived: !selectedTask.archived }); if (!selectedTask.archived && !showArchived) setTaskId(''); }, selectedTask.archived ? 'Zadanie przywrócone.' : 'Zadanie przeniesione do archiwum; historia pozostaje dostępna.')}>{selectedTask.archived ? 'Przywróć zadanie' : 'Archiwizuj zadanie'}</button>}</div>
          {selectedProject && <div className="archive-controls"><label><input type="checkbox" checked={selectedProject.billable} disabled={busy || !loaded} onChange={e => void execute(() => invoke('set_project_billable', { projectId: Number(selectedProject.id), expected: selectedProject.billable, billable: e.target.checked }), 'Zapisano domyślną rozliczalność projektu.')} /> Nowe pomiary projektu są domyślnie rozliczalne</label></div>}
          {selectedProject && <p className="helper">Zmiana ustawienia projektu nie zmienia wcześniejszych ani trwających pomiarów.</p>}
          {loaded && data.active && <div className="archive-controls"><label><input type="checkbox" checked={data.active.billable} disabled={busy} onChange={e => void execute(() => invoke('set_entry_billable', { entryId: Number(data.active!.id), expected: data.active!.billable, billable: e.target.checked }), 'Zapisano rozliczalność pomiaru.')} /> Ten pomiar jest rozliczalny</label></div>}
          </details>
          </div>
        </div>
      </section>
      {isMobileShell && mobileTab === 'timer' && (favorites.length > 0 || recent.length > 0) && (
        <section className="card mobile-recent-card" aria-label="Szybki start">
          {favorites.length > 0 && <>
            <div className="section-top">
              <div><p className="section-kicker">PRZYPIĘTE SKRÓTY</p><h2>Ulubione</h2></div>
              <span className="count">{favorites.length}</span>
            </div>
            <ul className="mobile-recent-list mobile-fav-list">
              {favorites.map(fav => (
                <li key={`fav-${fav.favorite.id}`} className="mobile-recent-row mobile-fav-row">
                  <div className="mobile-recent-meta">
                    <span className="tm-project-dot" data-project-colour={projectColour(fav.choice.project.id)} aria-hidden="true" />
                    <div className="mobile-recent-text">
                      <strong>{taskName(fav.choice)}{fav.favorite.description ? ` · ${fav.favorite.description}` : ''}</strong>
                      <small>{projectPath(fav.choice)} · {fav.favorite.billable ? 'Rozliczalny' : 'Nierozliczalny'}</small>
                    </div>
                  </div>
                  <div className="mobile-quick-actions">
                    <button
                      type="button"
                      className="secondary mobile-pin-btn"
                      data-pinned="true"
                      disabled={busy || !loaded}
                      aria-label={`Odepnij z Ulubionych: ${taskName(fav.choice)}`}
                      onClick={() => toggleFavoritePreset(fav.favorite.project_id, fav.favorite.task_id, fav.favorite.description, fav.favorite.billable)}
                    ><StarIcon filled size={15} /></button>
                    <button
                      type="button"
                      className="primary mobile-recent-play"
                      disabled={busy || !loaded || !!data.active?.recovered}
                      aria-label={`Uruchom Ulubione: ${taskName(fav.choice)} — ${projectPath(fav.choice)}`}
                      onClick={() => triggerFavoriteStart(fav)}
                    >
                      <PlayIcon size={15} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </>}
          {recent.length > 0 && <>
            <div className={`section-top ${favorites.length > 0 ? 'mobile-recent-subhead' : ''}`}>
              <div><p className="section-kicker">SZYBKI START</p><h2>Ostatnie</h2></div>
              <span className="count">{recent.length}</span>
            </div>
            <ul className="mobile-recent-list">
              {recent.map(choice => {
                const pinned = Boolean(findFavoriteFor(choice.project.id, choice.task?.id ?? null, ''));
                return (
                  <li key={choice.key} className="mobile-recent-row">
                    <div className="mobile-recent-meta">
                      <span className="tm-project-dot" data-project-colour={projectColour(choice.project.id)} aria-hidden="true" />
                      <div className="mobile-recent-text">
                        <strong>{taskName(choice)}</strong>
                        <small>{projectPath(choice)}</small>
                      </div>
                    </div>
                    <div className="mobile-quick-actions">
                      <button
                        type="button"
                        className="secondary mobile-pin-btn"
                        data-pinned={pinned || undefined}
                        disabled={busy || !loaded}
                        aria-label={`${pinned ? 'Odepnij z Ulubionych' : 'Przypnij do Ulubionych'}: ${taskName(choice)}`}
                        onClick={() => toggleFavoritePreset(choice.project.id, choice.task?.id ?? null, '', choice.project.billable)}
                      ><StarIcon filled={pinned} size={15} /></button>
                      <button
                        type="button"
                        className="primary mobile-recent-play"
                        disabled={busy || !loaded || !!data.active?.recovered}
                        aria-label={`Uruchom: ${taskName(choice)} — ${projectPath(choice)}`}
                        onClick={() => triggerQuickStart(choice)}
                      >
                        <PlayIcon size={15} />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>}
        </section>
      )}
      {isMobileShell && mobileTab === 'timer' && !needsStructure && (
        <div className="mobile-advanced-setup">
          <button type="button" className="secondary mobile-advanced-toggle" aria-expanded={mobileSetupOpen} onClick={() => setMobileSetupOpen(value => !value)}>
            {mobileSetupOpen ? 'Ukryj pełną listę zadań i ustawienia' : 'Wybierz inne zadanie lub ustawienia'}
          </button>
        </div>
      )}
      <div hidden={isMobileShell && mobileTab !== 'timer' && mobileTab !== 'history'}>
        <SleepPendingList sleep={sleep} />
      </div>
      {describe && (!isMobileShell || mobileTab === 'history') && <section ref={descriptionRef} className="card history" aria-label="Edycja opisu"><form onSubmit={e => { e.preventDefault(); void execute(async () => { await invoke('set_entry_description', { entryId: Number(describe.id), expected: describe.expected, description: describe.value }); const id = describe.id; setDescribe(null); if (revisions && same(revisions.entryId, id)) await showRevisions(id); }, 'Opis został zapisany.'); }}><h2>Opis wpisu #{describe.id}</h2><label>Opis (opcjonalnie)<textarea value={describe.value} maxLength={2000} rows={3} onChange={e => setDescribe({ ...describe, value: e.target.value })} /></label><div className="actions"><button className="secondary" type="submit" disabled={busy || !loaded}>Zapisz opis</button><button className="secondary" type="button" disabled={busy} onClick={() => setDescribe(null)}>Anuluj</button></div></form></section>}
      <div hidden={isMobileShell && mobileTab !== 'report'}>
        <Report clients={data.clients} projects={data.projects} tasks={data.tasks} loaded={loaded} revision={reportRevision} summary={allClients} mobileOpen={isMobileShell && mobileTab === 'report'} hasUnsavedEdit={hasUnsavedReportEdit}
          onEditEntry={entryId => { if (isMobileShell) { showView('timer'); setMobileTab('history'); } entryEditor.current?.openEntry(entryId, 'start'); }}
          onShowHistory={entryId => { if (isMobileShell) { showView('timer'); setMobileTab('history'); } void showRevisions(entryId, true); }} />
      </div>
      <section className="card history" hidden={isMobileShell && mobileTab !== 'history'}><div className="section-top"><div><p className="section-kicker">TWOJA AKTYWNOŚĆ</p><h2>Historia pomiarów</h2></div><div className="mobile-history-header-actions">{isMobileShell && <button type="button" className="secondary" disabled={busy || !loaded || needsStructure} onClick={() => { if (needsStructure) openStructure(); else { setError(''); setMobileSheet('new'); } }}>+ Wpis</button>}{loaded && <span className="count">{isSearchMode && searchResult ? `${searchResult.entries.length} ${pluralForm(searchResult.entries.length, 'wpis', 'wpisy', 'wpisów')}` : entries.length === 500 ? 'Ostatnie 500 wpisów' : `${entries.length} wpisów`}</span>}</div></div>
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
          totalsPending={searchTotalsPending} summary={searchResult} baseReady={Boolean(searchBaseView) && !searchTotalsPending} mobile={isMobileShell} />
        <p className="muted">Pomiary zapisane przed dodaniem rozliczalności mają domyślnie status nierozliczalny. Możesz go zmienić dla każdego wpisu.</p>
        {!isMobileShell && <details><summary>Dodaj czas ręcznie</summary><p className="muted">Wybierz klienta i projekt powyżej; zadanie jest opcjonalne. Podaj czas rozpoczęcia i zakończenia w strefie czasowej komputera.</p>
          <form onSubmit={e => { e.preventDefault(); const start = parseLocalDate(manualStart); const end = parseLocalDate(manualEnd); if (!start || !end) { setError('Sprawdź daty i godziny. Godzina nie może być nieistniejąca ani występować dwukrotnie przy zmianie czasu.'); return; } void execute(async () => { await invoke('create_project_manual_entry', { projectId: Number(projectId), taskId: taskId ? Number(taskId) : null, startedAt: start.toISOString(), endedAt: end.toISOString(), description: manualDescription }); setManualStart(''); setManualEnd(''); setManualDescription(''); }, 'Wpis czasu został dodany.'); }}>
            <div className="selectors"><label>Rozpoczęcie<input type="datetime-local" step="1" required value={manualStart} onChange={e => setManualStart(e.target.value)} /></label><label>Zakończenie<input type="datetime-local" step="1" required value={manualEnd} onChange={e => setManualEnd(e.target.value)} /></label></div>
            <label>Opis (opcjonalnie)<input value={manualDescription} maxLength={2000} onChange={e => setManualDescription(e.target.value)} /></label>
            <button className="secondary" type="submit" disabled={busy || !loaded || !projectId || !!selectedClient?.archived || !!selectedProject?.archived || !!selectedTask?.archived || !manualStart || !manualEnd}>Dodaj wpis</button>
          </form>
        </details>}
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
        {deleting && <div className="alert error" role="alert"><strong>Usunąć wpis #{deleting.id}?</strong> {formatPreciseDate(deleting.started_at)} – {deleting.ended_at && formatPreciseDate(deleting.ended_at)}. Nie będzie uwzględniany w zestawieniach; informacja o usunięciu pozostanie w historii. <button type="button" className="danger" disabled={busy || !loaded} onClick={() => void execute(async () => { await invoke('delete_time_entry', { entryId: Number(deleting.id), expectedStart: deleting.started_at, expectedEnd: deleting.ended_at }); setDeleting(null); if (deleted) await loadDeleted(); }, 'Wpis został usunięty z zestawień.')}>Potwierdź usunięcie</button>{' '}<button type="button" disabled={busy} onClick={() => setDeleting(null)}>Anuluj</button></div>}
        {isSearchMode ? (
          loaded && allClients.read && !searchCustomInvalid && !searchTotalsPending && searchResult && searchPage && searchResult.entries.length > 0 && searchPage.days.length > 0 && <>
            <p className="helper history-zone">Dni w strefie raportu ({allClients.read.data.time_zone}). Suma dnia dotyczy dopasowanych wpisów w wybranym zakresie.</p>
            {isMobileShell
              ? <div className="mobile-history-list">{searchPage.days.map(day => <section key={day.date} className="mobile-day-group" aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><div className="mobile-day-header"><h3>{day.label}</h3><span className="mobile-day-total">{formatDuration(day.seconds)}</span></div>{day.rows.map(row => {
                const entry = snapshotById.get(String(row.entry.id)) ?? (same(row.entry.id, data.active?.id) && data.active ? data.active : row.entry as Entry);
                return historyEntryCard(entry, { ...row, entry });
              })}</section>)}</div>
              : <div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead>
                {searchPage.days.map(day => <tbody key={day.date} aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><tr className="history-day"><th scope="rowgroup" colSpan={5}><span>{day.label}</span><span className="history-day-total">{formatDuration(day.seconds)}</span></th></tr>{day.rows.map(row => {
                  const entry = snapshotById.get(String(row.entry.id)) ?? (same(row.entry.id, data.active?.id) && data.active ? data.active : row.entry as Entry);
                  return historyEntryRow(entry, { ...row, entry });
                })}</tbody>)}</table></div>}
            {searchPage.shownEntries < searchPage.totalEntries && <div className="history-search-more">
              <span className="muted">Wyświetlono {searchPage.shownEntries} z {searchPage.totalEntries} wpisów; suma powyżej obejmuje wszystkie</span>
              <button type="button" className="secondary" onClick={() => setHistoryPageLimit(limit => limit + SEARCH_PAGE_ENTRIES)}>
                Pokaż kolejne ({Math.min(SEARCH_PAGE_ENTRIES, searchPage.totalEntries - searchPage.shownEntries)})
              </button>
            </div>}
          </>
        ) : !loaded ? <p className="muted">Historia jest niedostępna do czasu ponownego odczytu danych.</p> : entries.length === 0 ? <div className="empty"><div className="empty-icon" aria-hidden="true"><HistoryClockIcon size={24} /></div><strong>Tu pojawi się Twoja historia</strong><p>Rozpocznij pierwszy pomiar, aby zobaczyć zapisane wpisy.</p></div> : historyGroups && historyGroups.length > 0
          ? <><p className="helper history-zone">Dni w strefie raportu ({allClients.read?.data.time_zone}). Suma dnia jak w raporcie: wszyscy klienci, z aktywnym pomiarem; wpis przez północ jest w obu dniach.</p>{isMobileShell
            ? <div className="mobile-history-list">{historyGroups.map(day => <section key={day.date} className="mobile-day-group" aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><div className="mobile-day-header"><h3>{day.label}</h3><span className="mobile-day-total">{formatDuration(day.seconds)}</span></div>{day.rows.map(row => historyEntryCard(row.entry, row))}</section>)}</div>
            : <div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead>
              {historyGroups.map(day => <tbody key={day.date} aria-label={`${day.label}: ${formatDuration(day.seconds)}`}><tr className="history-day"><th scope="rowgroup" colSpan={5}><span>{day.label}</span><span className="history-day-total">{formatDuration(day.seconds)}</span></th></tr>{day.rows.map(row => historyEntryRow(row.entry, row))}</tbody>)}</table></div>}</>
          : isMobileShell
            ? <div className="mobile-history-list">{entries.map(e => historyEntryCard(e))}</div>
            : <div className="table-wrap history-table"><table><thead><tr><th scope="col">Zadanie</th><th scope="col">Klient / projekt</th><th scope="col">Kiedy</th><th scope="col">Czas</th><th scope="col">Operacje</th></tr></thead><tbody>{entries.map(e => historyEntryRow(e))}</tbody></table></div>}
        <details onToggle={e => { if (e.currentTarget.open) void loadDeleted(); }}><summary>Usunięte wpisy</summary><p className="muted">Te wpisy nie są uwzględniane w aktywnej historii. Zachowano je wraz z historią zmian.</p><button type="button" className="secondary" onClick={() => void loadDeleted()}>Odśwież listę</button>{deleted === null ? <p className="muted">Odczytywanie lub brak dostępu do listy.</p> : deleted.length === 0 ? <p className="muted">Brak usuniętych wpisów.</p> : <ul>{deleted.map(entry => <li key={entry.id}><strong>{entry.task_id === null ? 'Bez zadania' : data.tasks.find(task => same(task.id, entry.task_id))?.name || 'Nieznane zadanie'}</strong> · {formatPreciseDate(entry.started_at)} – {formatPreciseDate(entry.ended_at)} · {formatDuration(entry.duration_seconds)} · usunięto {formatPreciseDate(entry.deleted_at)}{' '}<button type="button" className="secondary" onClick={() => void showRevisions(entry.id)}>Historia zmian</button></li>)}</ul>}{deleted?.length === 500 && <p className="muted">Wyświetlono ostatnie 500 usuniętych wpisów.</p>}</details>
        {revisions && <section ref={revisionSection} aria-label="Historia korekt"><div className="section-top"><h3>Historia zmian wpisu #{revisions.entryId}</h3><button className="secondary" type="button" onClick={() => { revisionsRequest.current++; setRevisions(null); }}>Zamknij</button></div>{revisions.origin && <p>Wpis powstał z odzyskanego szkicu wpisu #{revisions.origin.sourceEntryId} · {formatPreciseDate(revisions.origin.createdAt)}</p>}{!revisions.origin && revisions.items.length === 0 && revisions.billing.length === 0 && revisions.descriptions.length === 0 && <p className="muted">Ten wpis nie ma zapisanych zmian.</p>}{revisions.items.length > 0 && <ul>{revisions.items.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {formatPreciseDate(revision.before_start)} – {formatPreciseDate(revision.before_end)} ({formatDuration(revision.before_seconds)}) → {formatPreciseDate(revision.after_start)} – {formatPreciseDate(revision.after_end)} ({formatDuration(revision.after_seconds)})</li>)}</ul>}{revisions.billing.length > 0 && <ul>{revisions.billing.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {revision.before_billable ? 'Rozliczalny' : 'Nierozliczalny'} → {revision.after_billable ? 'Rozliczalny' : 'Nierozliczalny'}</li>)}</ul>}{revisions.descriptions.length > 0 && <ul>{revisions.descriptions.map(revision => <li key={revision.id}><strong>{formatPreciseDate(revision.changed_at)}</strong>: {revision.before_description || 'Bez opisu'} → {revision.after_description || 'Bez opisu'}</li>)}</ul>}</section>}
      </section>
      <details className="admin-panel" id="dane-i-ustawienia" open={isMobileShell ? mobileTab === 'settings' : (settingsOpen || needsStructure)} hidden={isMobileShell && mobileTab !== 'settings'} onToggle={e => { const open = e.currentTarget.open; if (!needsStructure && !isMobileShell) setSettingsOpen(open); }}>
        <summary><span><strong>Dane i ustawienia</strong><small>{isMobileDevice ? 'Klienci i projekty, wygląd, przypomnienia, kopia zapasowa i diagnostyka' : 'Klienci i projekty, wygląd, skrót klawiaturowy, kopia zapasowa i diagnostyka'}</small></span></summary>
        <div className="admin-grid">
        <aside className="card setup"><div className="section-top"><div><p className="section-kicker">UPORZĄDKUJ PRACĘ</p><h2>Twoja struktura</h2></div><span className="outline-icon" aria-hidden="true">＋</span></div><p className="muted">Dodaj klienta i projekt. Zadania możesz utworzyć później.</p>
          {(['client', 'project', 'task'] as const).map((kind, index) => { const namesPL = { client: 'Klient', project: 'Projekt', task: 'Zadanie' }; const disabled = busy || !loaded || (kind === 'project' && (!clientId || selectedClient?.archived)) || (kind === 'task' && (!projectId || selectedProject?.archived || selectedClient?.archived)); return <form key={kind} className="create-form" onSubmit={create(kind)}><div className="form-label"><span className="step">0{index + 1}</span><label htmlFor={`new-${kind}`}>{namesPL[kind]}</label></div><div className="input-row"><input id={`new-${kind}`} value={names[kind]} disabled={disabled} onChange={e => setNames(old => ({ ...old, [kind]: e.target.value }))} placeholder={`Nazwa: ${namesPL[kind].toLowerCase()}`} maxLength={200} /><button disabled={disabled || !names[kind].trim()} aria-label={`Dodaj ${namesPL[kind].toLowerCase()}`}>＋</button></div>{kind === 'project' && !clientId && <small>Najpierw wybierz klienta</small>}{kind === 'task' && !projectId && <small>Najpierw wybierz projekt</small>}</form>; })}
          <details><summary>Zmień nazwę</summary><p className="muted">Wybierz klienta, projekt lub zadanie w timerze, a następnie popraw jego nazwę. Historia pomiarów zostanie zachowana.</p><div className="actions">{([{ kind: 'client', item: selectedClient, label: 'Klient' }, { kind: 'project', item: selectedProject, label: 'Projekt' }, { kind: 'task', item: selectedTask, label: 'Zadanie' }] as const).map(({ kind, item, label }) => <button type="button" className="secondary" key={kind} disabled={busy || !loaded || !item} onClick={() => item && setRename({ kind, id: item.id, expected: item.name, name: item.name })}>{label}</button>)}</div>
            {rename && <form className="create-form" onSubmit={e => { e.preventDefault(); void execute(async () => { await invoke('rename_item', { kind: rename.kind, id: Number(rename.id), expectedName: rename.expected, name: rename.name }); setRename(null); }, 'Nazwa została zmieniona.'); }}><label htmlFor="rename-item">Nowa nazwa dla: {rename.expected}</label><input id="rename-item" value={rename.name} maxLength={200} onChange={e => setRename({ ...rename, name: e.target.value })} /><div className="actions"><button className="secondary" type="submit" disabled={busy || !loaded || !rename.name.trim()}>Zapisz nazwę</button><button className="secondary" type="button" disabled={busy} onClick={() => setRename(null)}>Anuluj</button></div></form>}
          </details>
        </aside>
      <ThemeSettings mobile={isMobileDevice} />
      {!isMobileDevice && <ShortcutSettings onChange={setShortcut} />}
      <AttentionSettingsPanel mobile={isMobileDevice} onChange={attention.setSettings} />
      {!isMobileDevice && <AutostartSettings />}
      <section className="card" aria-label="Bezpieczeństwo danych"><div className="section-top"><div><p className="section-kicker">TWOJE DANE</p><h2>Kopia zapasowa</h2></div></div>
        <p className="muted">Do przeniesienia danych między telefonami lub odtworzenia na czystej instalacji utwórz zaszyfrowaną kopię <code>.tmbak</code> z hasłem (AES-256).</p>
        <form className="create-form" onSubmit={e => void createEncryptedBackup(e)}>
          <div className="selectors">
            <label>Hasło kopii (min. 8 znaków)<input type="password" value={backupPassword} disabled={!loaded || busy} minLength={8} autoComplete="new-password" onChange={e => setBackupPassword(e.target.value)} placeholder="Ustaw silne hasło kopii" /></label>
            <label>Powtórz hasło kopii<input type="password" value={backupPasswordConfirm} disabled={!loaded || busy} minLength={8} autoComplete="new-password" onChange={e => setBackupPasswordConfirm(e.target.value)} placeholder="Powtórz hasło" /></label>
          </div>
          <div className="actions">
            <button className="primary" type="submit" disabled={!loaded || busy || backupPassword.trim().length < 8 || backupPassword !== backupPasswordConfirm}>Utwórz zaszyfrowaną kopię</button>
            <button className="secondary" type="button" disabled={!loaded || busy} onClick={() => void execute(async () => { setDatabaseHealth(await invoke<DatabaseHealth>('diagnose_database')); }, 'Sprawdzono bazę danych.')}>Sprawdź bazę</button>
            {!isMobileDevice && <button className="secondary" type="button" disabled={!loaded || busy} onClick={() => void execute(async () => { setLastBackup(await invoke<string>('create_backup')); }, 'Kopia została utworzona i sprawdzona.')}>Utwórz kopię</button>}
          </div>
        </form>
        {encryptedBackupInfo && <p role="status">Zaszyfrowana kopia została zapisana i sprawdzona: <code>{encryptedBackupInfo}</code>. Do odtworzenia wymagane jest podane hasło.</p>}
        {lastBackup && <p role="status">Kopia została zapisana: <code>{lastBackup}</code>. Zawiera dane klientów i nie jest szyfrowana.</p>}
        {databaseHealth && <p role="status">Baza poprawna · Klienci: {databaseHealth.clients} · Projekty: {databaseHealth.projects} · Zadania: {databaseHealth.tasks} · Zakończone wpisy: {databaseHealth.completed_entries} · Otwarte pomiary: {databaseHealth.open_entries}</p>}
        <details><summary>Przywróć kopię</summary>
          <p className="muted">Wybierz plik kopii <code>.tmbak</code> (lub <code>.sqlite3</code>{!isMobileDevice ? ' albo podaj jego pełną ścieżkę' : ''}). Przed zastąpieniem danych aplikacja sprawdzi hasło, integralność pliku i wykona lokalną kopię bezpieczeństwa. Zakończ aktywny pomiar.</p>
          <label>Wybierz plik kopii<input ref={restoreFileInput} type="file" accept={isMobileDevice ? undefined : '.tmbak,.sqlite3'} disabled={busy || !!restorePreview} onChange={e => { const file = e.target.files?.[0] ?? null; setRestoreFile(file); if (file) setRestorePath(''); }} /></label>
          {restoreFile && <p className="helper">Wybrano plik: <strong>{restoreFile.name}</strong>{' '}<button type="button" className="compact secondary" disabled={busy || !!restorePreview} onClick={() => { setRestoreFile(null); if (restoreFileInput.current) restoreFileInput.current.value = ''; }}>Wyczyść wybór</button></p>}
          {!isMobileDevice && <label>Ścieżka do kopii <input type="text" value={restorePath} disabled={busy || !!restorePreview || !!restoreFile} onChange={e => setRestorePath(e.target.value)} placeholder="C:\\...\\kopia.sqlite3" /></label>}
          <label>Hasło kopii (wymagane dla pliku .tmbak)<input type="password" value={restorePassword} disabled={busy || !!restorePreview} autoComplete="current-password" onChange={e => setRestorePassword(e.target.value)} placeholder="Wpisz hasło zaszyfrowanej kopii" /></label>
          {!restorePreview && <div className="actions"><button className="secondary" type="button" disabled={busy || (!restoreFile && !restorePath.trim())} onClick={() => void prepareRestore()}>Sprawdź kopię</button></div>}
          {restorePreview && <div><p role="status">Kopia zawiera: klientów {restorePreview.health.clients}, projektów {restorePreview.health.projects}, zadań {restorePreview.health.tasks}, zakończonych wpisów {restorePreview.health.completed_entries}, otwartych pomiarów {restorePreview.health.open_entries}.</p><p>Uwaga: przywrócenie zastąpi CAŁĄ obecną bazę danych {isMobileDevice ? 'tego urządzenia' : 'tego komputera'}. Wpisy, klienci i projekty z obu {isMobileDevice ? 'urządzeń' : 'komputerów'} NIE ZOSTANĄ SCALONE. Przed zastąpieniem powstanie lokalna kopia bezpieczeństwa dotychczasowych danych; po przywróceniu konieczny będzie restart aplikacji.</p>{restorePreview.health.open_entries > 0 && <p>Otwarty pomiar z kopii będzie wymagał weryfikacji po ponownym uruchomieniu.</p>}<label><input type="checkbox" checked={restoreConfirmed} onChange={e => setRestoreConfirmed(e.target.checked)} /> Rozumiem, że dane {isMobileDevice ? 'tego urządzenia' : 'tego komputera'} zostaną zastąpione, a historie obu {isMobileDevice ? 'urządzeń' : 'komputerów'} nie będą łączone.</label><div className="actions"><button className="danger" type="button" disabled={busy || !loaded || !!data.active || !restoreConfirmed} onClick={() => void applyRestore()}>Przywróć kopię</button><button className="secondary" type="button" disabled={busy} onClick={() => void cancelRestore()}>Anuluj</button></div>{data.active && <p className="muted">Zakończ lub rozlicz aktywny pomiar przed przywróceniem.</p>}</div>}
        </details>
      </section>
        </div>
      </details>
      </div>
      {view === 'calendar' && (!isMobileShell || mobileTab === 'history') && <CalendarShell report={allClients} catalog={catalog} loaded={loaded} now={now} defaultSpan={isMobileShell ? 'day' : 'week'} snapshotFresh={now - snapshotAt <= 5000}
        snapshotActive={data.active ? { id: data.active.id, project_id: data.active.project_id, task_id: data.active.task_id, started_at: data.active.started_at, description: data.active.description, billable: data.active.billable, recovered: data.active.recovered, uncertain: data.active.uncertain, idle: openIdleStartedMs !== null } : null}
        editable={loaded && !busy} closeReady={closeReady} closeRequest={closeState?.step === 'calendar' ? closeState.request : null}
        onResolveClose={handleResolveClose} onEditorState={handleCalendarEditorState}
        onEntrySaved={async () => { setReportRevision(version => version + 1); await refresh(); }} />}
      <footer>Wersja rozwojowa · Dane przechowywane lokalnie</footer>
    </main>
    {isMobileShell && (
      <div className="mobile-bottom-chrome">
        {pendingUndoDelete && (
          <div className="mobile-undo-toast" role="status" aria-live="polite">
            <span>Usunięto wpis #{pendingUndoDelete.entry.id}</span>
            <div className="mobile-undo-actions">
              <button type="button" className="secondary mobile-undo-btn" onClick={undoSwipeDelete}>
                Cofnij
              </button>
              <button type="button" className="secondary mobile-undo-close" aria-label="Potwierdź usunięcie" onClick={() => void commitPendingUndoDelete()}>
                <CloseIcon size={15} />
              </button>
            </div>
          </div>
        )}
        <div className="mobile-sticky-bar" data-state={stickyPending ? 'pending' : stickyActive ? 'running' : 'idle'}>
          <button
            type="button"
            className="mobile-sticky-info"
            onClick={() => {
              if (stickyPending) { showView('timer'); setMobileTab('timer'); }
              else if (data.active) { setError(''); setMobileSheet('active'); }
              else if (needsStructure) openStructure();
              else { setError(''); setMobileSheet('pick'); }
            }}
          >
            <span className="tm-project-dot" data-project-colour={stickyContext.colour ?? undefined} aria-hidden="true" />
            <span className="mobile-sticky-text">
              <strong>{stickyPending ? 'Pomiar wymaga weryfikacji' : stickyContext.title}</strong>
              <small>{stickyContext.subtitle}</small>
            </span>
          </button>
          <span className="mobile-sticky-clock" data-state={stickyPending ? 'pending' : stickyActive ? 'running' : 'idle'}>
            {stickyPending ? '—:—:—' : stickyActive ? formatDuration(displayElapsed) : '00:00:00'}
          </span>
          <button
            type="button"
            className="secondary mobile-sticky-add"
            disabled={busy || !loaded || needsStructure}
            aria-label="Dodaj wpis czasu"
            onClick={() => { if (needsStructure) openStructure(); else { setError(''); setMobileSheet('new'); } }}
          >
            + Wpis
          </button>
          <button
            type="button"
            className="mobile-sticky-toggle"
            data-stop={stickyActive || undefined}
            data-pending={stickyPending || undefined}
            disabled={busy || !loaded || (!data.active && !stickyFallbackChoice && !needsStructure)}
            aria-label={stickyPending ? 'Przejdź do weryfikacji pomiaru' : stickyActive ? 'Zatrzymaj pomiar' : 'Rozpocznij pomiar'}
            onClick={runStickyAction}
          >
            {stickyPending ? <span aria-hidden="true">!</span> : stickyActive ? <StopIcon size={15} /> : <PlayIcon size={15} />}
          </button>
        </div>
        <nav className="mobile-bottom-nav" aria-label="Nawigacja mobilna">
          <button type="button" className="mobile-nav-item" aria-current={mobileTab === 'timer' ? 'page' : undefined} onClick={() => { showView('timer'); setMobileTab('timer'); }}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2M9.5 2h5" /></svg>
            <span>Timer</span>
          </button>
          <button type="button" className="mobile-nav-item" aria-current={mobileTab === 'history' ? 'page' : undefined} onClick={() => setMobileTab('history')}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h10" /></svg>
            <span>Historia</span>
          </button>
          <button type="button" className="mobile-nav-item" aria-current={mobileTab === 'report' ? 'page' : undefined} onClick={() => { showView('timer'); setMobileTab('report'); }}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></svg>
            <span>Raport</span>
          </button>
          <button type="button" className="mobile-nav-item" aria-current={mobileTab === 'settings' ? 'page' : undefined} onClick={() => { showView('timer'); setMobileTab('settings'); }}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .69.4 1.31 1.02 1.59.22.1.46.16.71.16H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
            <span>Więcej</span>
          </button>
        </nav>
      </div>
    )}
    {isMobileShell && mobileSheet && (
      <MobileEntrySheet
        mode={mobileSheet}
        busy={busy}
        loaded={loaded}
        now={now}
        externalError={error}
        entries={entries}
        choices={choices}
        recent={recent}
        favorites={favorites}
        selectedKey={selectionKey(projectId, taskId) ?? ''}
        active={data.active ? {
          id: data.active.id,
          taskName: data.active.task_id === null ? 'Bez zadania' : activeTask?.name || 'Nieznane zadanie',
          projectPath: `${activeClient ? clientLabelById.get(String(activeClient.id)) ?? activeClient.name : '—'} / ${activeProject?.name || '—'}`,
          projectColour: activeProject ? projectColour(activeProject.id) : null,
          description: data.active.description,
          billable: data.active.billable,
          elapsedText: stickyPending ? '—:—:—' : formatDuration(displayElapsed),
        } : null}
        hasActiveTimer={Boolean(data.active)}
        onModeChange={setMobileSheet}
        onClose={() => setMobileSheet(null)}
        onCreateManual={({ projectId: nextProjectId, taskId: nextTaskId, startedAt, endedAt, description, billable }) => {
          triggerHapticFeedback();
          return execute(
            () => invoke('create_project_manual_entry', { projectId: nextProjectId, taskId: nextTaskId, startedAt, endedAt, description, billable }),
            'Wpis czasu został dodany.',
          );
        }}
        onStartTimer={(choice, description, billable) => {
          triggerHapticFeedback();
          ensureMobileNotificationPermission();
          setClientId(String(choice.client.id));
          setProjectId(String(choice.project.id));
          setTaskId(choice.task ? String(choice.task.id) : '');
          return execute(
            () => invoke('start_project_timer', {
              projectId: Number(choice.project.id),
              taskId: choice.task ? Number(choice.task.id) : null,
              expectedActiveId: data.active ? Number(data.active.id) : null,
              description,
              billable,
            }),
            data.active ? 'Przełączono zadanie.' : 'Pomiar uruchomiony.',
          );
        }}
        onStopTimer={() => {
          triggerHapticFeedback();
          return execute(() => invoke('stop_timer', { expectedActiveId: Number(data.active!.id) }), 'Pomiar zatrzymany.');
        }}
        onSaveDescription={nextDescription =>
          execute(
            () => invoke('set_entry_description', { entryId: Number(data.active!.id), expected: data.active!.description, description: nextDescription }),
            'Opis został zapisany.',
          )}
        onToggleBillable={nextBillable =>
          execute(
            () => invoke('set_entry_billable', { entryId: Number(data.active!.id), expected: data.active!.billable, billable: nextBillable }),
            'Zapisano rozliczalność pomiaru.',
          )}
      />
    )}
  </div>;
}
