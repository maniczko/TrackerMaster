// PREVIEW ONLY: in-memory stand-in for the Tauri backend. Fictional data; nothing is persisted.
type Id = number;
type Entry = { id: Id; task_id: Id | null; project_id: Id; started_at: string; ended_at: string | null; duration_seconds?: number | null;
  recovered?: boolean; uncertain?: boolean; has_sleep?: boolean; excluded_sleep_ms?: number; manually_resolved?: boolean; billable: boolean; description: string;
  sleep_periods?: { id: number; entryId: number; startedMs: number; endedMs: number | null; decision: 'pending' | 'included' | 'excluded' | 'auto_included' }[] };

const params = new URLSearchParams(location.search);
const scenario = params.get('scenario') ?? 'running';
// ?view=calendar|timer opens that view (preview convenience; the app remembers the last view in localStorage).
const previewView = params.get('view');
if (previewView === 'calendar' || previewView === 'timer') { try { localStorage.setItem('trackermaster.view.v1', previewView); localStorage.removeItem('trackermaster.calendar.v1'); } catch { /* ignore */ } }
// ?week=YYYY-MM-DD opens the calendar on the week of that day.
// ?calendar=month|week opens that calendar range; ?month=YYYY-MM a month (DEV-25, preview convenience).
const previewMode = params.get('calendar');
if (previewMode === 'month' || previewMode === 'week') { try { localStorage.setItem('trackermaster.calendar.mode.v1', previewMode); } catch { /* ignore */ } }
const previewMonth = params.get('month');
if (previewMonth && /^\d{4}-\d{2}$/.test(previewMonth)) { try { localStorage.setItem('trackermaster.calendar.v1', JSON.stringify({ month: previewMonth })); } catch { /* ignore */ } }
const previewWeek = params.get('week');
if (previewWeek && /^\d{4}-\d{2}-\d{2}$/.test(previewWeek)) { try { localStorage.setItem('trackermaster.calendar.v1', JSON.stringify({ week: previewWeek })); } catch { /* ignore */ } }
const now = () => Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000, M = 60_000;
const dayStart = (() => { const d = new Date(); d.setHours(8, 30, 0, 0); return d.getTime(); })();

const clients: { id: number; name: string; archived: boolean; internal?: boolean }[] = [
  { id: 1, name: 'Klient Alfa', archived: false },
  { id: 2, name: 'Fundacja Źródło Zieleni — oddział Łódź Północ', archived: false },
  { id: 3, name: 'Archiwalny Klient Beta', archived: true },
];
const projects: { id: number; client_id: number; name: string; archived: boolean; billable: boolean; colour?: number | null }[] = [
  { id: 11, client_id: 1, name: 'Strona internetowa', archived: false, billable: true },
  { id: 12, client_id: 1, name: 'Wsparcie techniczne', archived: false, billable: false },
  { id: 21, client_id: 2, name: 'Kampania zimowa 2026 — materiały dla wolontariuszy', archived: false, billable: true },
  { id: 31, client_id: 3, name: 'Stary projekt', archived: true, billable: false },
];
const tasks = [
  { id: 111, project_id: 11, name: 'Projekt graficzny', archived: false },
  { id: 112, project_id: 11, name: 'Wdrożenie', archived: false },
  { id: 211, project_id: 21, name: 'Przygotowanie ulotek', archived: false },
];
let nextId = 100;
const entries: Entry[] = [
  { id: 1, task_id: 111, project_id: 11, started_at: iso(dayStart), ended_at: iso(dayStart + 1.5 * H), duration_seconds: 5400, billable: true, description: 'Makiety strony głównej — żółć i kontrast przycisków',
    // D4 short sleep (v14): a 2-minute sleep observed by the app is work, without a question or a banner.
    sleep_periods: [{ id: 9, entryId: 1, startedMs: dayStart + 0.5 * H, endedMs: dayStart + 0.5 * H + 2 * M, decision: 'auto_included' }] },
  { id: 2, task_id: null, project_id: 12, started_at: iso(dayStart + 1.75 * H), ended_at: iso(dayStart + 2.25 * H), duration_seconds: 1800, billable: false, description: 'Odpowiedź na zgłoszenie' },
  { id: 3, task_id: 211, project_id: 21, started_at: iso(dayStart - 22 * H), ended_at: iso(dayStart - 19 * H), duration_seconds: 10800, billable: true, description: 'Teksty ulotek — Zażółć gęślą jaźń i sprawdź zawijanie w tabeli' },
];
// Crosses local midnight: History shows it in both days (TECH-09 day pieces).
const midnight = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();
entries.push({ id: 4, task_id: 112, project_id: 11, started_at: iso(midnight - 0.5 * H), ended_at: iso(midnight + 0.75 * H), duration_seconds: 4500, billable: true, description: 'Nocne wdrożenie poprawek' });
// Calendar (DEV-24): entries on each of the 7 days before today (a full week whatever the weekday), one with sleep still to decide.
const weekMonday = midnight - 7 * 24 * H + 2 * H; // a moment on the day a week ago (DST-safe); the loop starts at that day
let weekId = 60;
for (const day = new Date(weekMonday); day.setHours(0, 0, 0, 0), day.getTime() < midnight; day.setDate(day.getDate() + 1)) {
  const at = (hours: number) => { const d = new Date(day); d.setHours(Math.floor(hours), Math.round((hours % 1) * 60), 0, 0); return d.getTime(); };
  const id = weekId++;
  const sleep = id === 60 ? [{ id: 9, entryId: id, startedMs: at(14.5), endedMs: at(14.75), decision: 'pending' as const }] : undefined;
  entries.push({ id, task_id: 111, project_id: 11, started_at: iso(at(14)), ended_at: iso(at(15.5)), duration_seconds: sleep ? 4500 : 5400, billable: true,
    description: sleep ? 'Projekt graficzny — z uśpieniem do rozstrzygnięcia' : 'Projekt graficzny — iteracja', ...(sleep ? { sleep_periods: sleep } : {}) });
  entries.push({ id: weekId++, task_id: null, project_id: 12, started_at: iso(at(16)), ended_at: iso(at(16.75)), duration_seconds: 2700, billable: false, description: 'Wsparcie klienta' });
}
// Calendar month (DEV-25): mornings on the earlier days of this month and the previous one (outside the
// week data above), five short entries on one day ("+N"), and 23:50–00:10 across the start of this month.
let monthId = 200;
for (let back = 8; back <= 45; back++) {
  const day = new Date(midnight); day.setDate(day.getDate() - back); day.setHours(0, 0, 0, 0);
  const at = (hours: number) => { const d = new Date(day); d.setHours(Math.floor(hours), Math.round((hours % 1) * 60), 0, 0); return d.getTime(); };
  if (day.getDay() === 0) continue; // a free Sunday
  const many = day.getDate() === 12;
  const slots = many ? [8, 8.5, 9, 9.5, 10] : day.getDay() === 6 ? [9] : [8, 10.25];
  for (const [index, hours] of slots.entries()) {
    const length = many ? 0.4 : index === 0 ? 2 : 1.25;
    entries.push({ id: monthId++, task_id: index % 2 ? null : 111, project_id: index % 2 ? 12 : 11, started_at: iso(at(hours)), ended_at: iso(at(hours + length)),
      duration_seconds: Math.round(length * 3600), billable: index % 2 === 0, description: many ? `Krótki przegląd ${index + 1}` : index === 0 ? 'Projekt graficzny — szkice' : 'Wsparcie klienta — poprawki' });
  }
}
{
  const first = new Date(midnight); first.setDate(1);
  if (first.getTime() < midnight - 7 * 24 * H) {
    entries.push({ id: monthId++, task_id: 112, project_id: 11, started_at: iso(first.getTime() - 10 * M), ended_at: iso(first.getTime() + 10 * M), duration_seconds: 1200, billable: true, description: 'Przełom miesiąca 23:50–00:10' });
  }
}
// ?scenario=empty: first run without clients, projects or entries.
if (scenario === 'empty') { clients.length = 0; projects.length = 0; tasks.length = 0; entries.length = 0; }
let active: Entry | null = null;
type Pending = { id: number; entryId: number; startedMs: number; endedMs: number | null; client: string; project: string; task: string | null; manualResume: boolean; source?: 'sleep' | 'idle' };
let pending: Pending[] = [];
let attentionSettings = {
  idleEnabled: true, idleThresholdMinutes: 10, startReminderEnabled: true, workdays: [1, 2, 3, 4, 5],
  workStart: '09:00', workEnd: '17:00', firstReminderMinutes: 15, repeatReminderMinutes: 30,
  longTimerEnabled: true, longTimerHours: 4, notificationsEnabled: true,
};
let dismissedPrompt = false;
let mutedToday: string | null = null;
let mutedLongId: number | null = null;

if (scenario === 'running') active = { id: 50, task_id: 112, project_id: 11, started_at: iso(now() - 25 * M), ended_at: null, billable: true, description: 'Poprawki po przeglądzie' };
if (scenario === 'idle') {
  active = { id: 50, task_id: 112, project_id: 11, started_at: iso(now() - 45 * M), ended_at: null, billable: true, description: 'Pomiar z przerwą bezczynności' };
  pending = [
    { id: 3, entryId: 50, startedMs: now() - 25 * M, endedMs: now() - 10 * M, client: clients[0].name, project: projects[0].name, task: tasks[1].name, manualResume: false, source: 'idle' },
  ];
}
if (scenario === 'recovered' || scenario === 'sleep') {
  active = { id: 51, task_id: null, project_id: 21, started_at: iso(now() - 5 * H), ended_at: null, billable: true, description: 'Pomiar przerwany przez zakończenie procesu',
    recovered: scenario === 'recovered', uncertain: scenario === 'sleep', has_sleep: true };
  pending = [
    { id: 1, entryId: 51, startedMs: now() - 4 * H, endedMs: now() - 3.5 * H, client: clients[1].name, project: projects[2].name, task: null, manualResume: false, source: 'sleep' },
    { id: 2, entryId: 51, startedMs: now() - 2 * H, endedMs: null, client: clients[1].name, project: projects[2].name, task: null, manualResume: false, source: 'sleep' },
  ];
}

const snapshot = () => ({
  clients: clients.map(c => ({ ...c })),
  projects: projects.map(p => ({ ...p })),
  tasks: tasks.map(t => ({ ...t })),
  active: active && { ...active },
  entries: [...entries].reverse(),
});
const health = () => ({ schema_version: 16, clients: clients.length, projects: projects.length, tasks: tasks.length, completed_entries: entries.length, open_entries: active ? 1 : 0 });
const close = (end: number) => {
  if (!active) throw 'Brak aktywnego pomiaru.';
  const start = Date.parse(active.started_at);
  entries.push({ ...active, recovered: undefined, uncertain: undefined, ended_at: iso(end), duration_seconds: Math.max(0, Math.round((end - start) / 1000)) });
  active = null;
};
const start = (projectId: number, taskId: number | null, description = '') => {
  if (active) close(now());
  const project = projects.find(p => p.id === projectId);
  if (!project) throw 'Wybierz projekt.';
  active = { id: nextId++, task_id: taskId, project_id: projectId, started_at: iso(now()), ended_at: null, billable: project.billable, description };
};
const reportData = () => ({
  entries: entries.map(e => ({ ...e, project_id: Number(e.project_id) })),
  active: active && !active.recovered && !active.uncertain ? { ...active, ended_at: iso(now()), duration_seconds: Math.round((now() - Date.parse(active.started_at)) / 1000), unresolved: false } : null,
  time_zone: 'Europe/Warsaw',
});
const exportData = (scope: { clientId?: number | null; projectId?: number | null; taskId?: number | null }) => {
  const clientId = Number(scope?.clientId);
  const client = clients.find(c => c.id === clientId);
  if (!client) throw 'Wybierz klienta do eksportu.';
  const rows = entries.filter(e => projects.find(p => p.id === e.project_id)?.client_id === clientId)
    .filter(e => scope.projectId == null || e.project_id === scope.projectId).filter(e => scope.taskId == null || e.task_id === scope.taskId)
    .map(e => ({ id: e.id, client: client.name, project: projects.find(p => p.id === e.project_id)!.name, task: tasks.find(t => t.id === e.task_id)?.name ?? '',
      description: e.description, started_at: e.started_at, ended_at: e.ended_at!, duration_seconds: e.duration_seconds ?? 0, billable: e.billable }));
  return { client_id: clientId, client: client.name, time_zone: 'Europe/Warsaw', entries: rows };
};
const resize = (expanded: boolean) => { try { window.parent?.postMessage({ type: 'tm-preview-widget', expanded }, '*'); } catch { /* standalone */ } };

// DEV-26: add/edit from the calendar. The same rules and messages as the backend (range, future, overlap),
// drafts kept in memory, and ?failsave=1 to make the first save fail once (click-through of the save error and retry).
const DATABASE_ID = '0123456789abcdef0123456789abcdef';
let failSaves = Number(params.get('failsave') ?? 0) || 0;
type MockDraft = { formatVersion: 1; source: ReturnType<typeof editSource>; fields: { start: string; end: string; description: string; inputTimeZone: string }; revision: string; snapshotUpdatedAt: string };
const drafts = new Map<number, MockDraft>();
const deletedEntries: { entry: Entry; deleted_at: string }[] = [];
const restorations: { id: number; entryId: number; deleted_at: string; restored_at: string }[] = [];
const targetRevisions: { id: number; entryId: number; changed_at: string; before_project_id: number; before_task_id: number | null; after_project_id: number; after_task_id: number | null }[] = [];
let draftSequence = 0;
function editSource(entryId: number) {
  const entry = entries.find(item => item.id === entryId && item.ended_at);
  if (!entry) throw 'Nie znaleziono zakończonego wpisu.';
  const project = projects.find(item => item.id === entry.project_id)!;
  return { databaseId: DATABASE_ID, entryId, clientId: project.client_id, projectId: project.id, taskId: entry.task_id, startedAt: entry.started_at,
    endedAt: entry.ended_at!, durationSeconds: entry.duration_seconds ?? 0, description: entry.description, billable: entry.billable,
    timeRevision: 0, descriptionRevision: 0, billingRevision: 0,
    targetRevision: targetRevisions.filter(item => item.entryId === entryId).reduce((last, item) => Math.max(last, item.id), 0) };
}
// BL-02: the backend's rules for moving an entry (same client, nothing archived, task of the project, stale view refused).
function checkTarget(entry: Entry, base: { projectId: number; taskId: number | null }, target: { projectId: number; taskId: number | null }) {
  if (entry.project_id !== base.projectId || entry.task_id !== base.taskId) throw 'Projekt lub zadanie wpisu zmieniło się w innym oknie. Odśwież dane.';
  const from = projects.find(item => item.id === entry.project_id)!;
  const to = projects.find(item => item.id === target.projectId);
  if (!to || to.client_id !== from.client_id) throw 'Projekt wpisu można zmienić tylko na projekt tego samego klienta.';
  if (to.archived || clients.find(item => item.id === to.client_id)?.archived) throw 'Projekt lub jego klient jest w archiwum.';
  if (target.taskId !== null && !tasks.some(item => item.id === target.taskId && item.project_id === to.id && !item.archived)) throw 'Zadanie nie należy do projektu lub znajduje się w archiwum.';
}
function checkRange(startedAt: string, endedAt: string, exclude: number | null) {
  const start = Date.parse(startedAt), end = Date.parse(endedAt);
  if (!Number.isFinite(start)) throw 'Podaj poprawny czas rozpoczęcia.';
  if (!Number.isFinite(end)) throw 'Podaj poprawny czas zakończenia.';
  if (end <= start) throw 'Koniec musi być późniejszy od początku.';
  if (end > now()) throw 'Czas zakończenia nie może być w przyszłości.';
  const open = active ? [{ id: active.id, s: Date.parse(active.started_at), e: Infinity }] : [];
  const others = [...entries.map(item => ({ id: item.id, s: Date.parse(item.started_at), e: Date.parse(item.ended_at!) })), ...open];
  if (others.some(item => item.id !== exclude && item.e !== item.s && item.s < end && item.e > start)) throw 'Ten czas nakłada się na istniejący pomiar. Popraw godziny przed zapisaniem.';
  return { start, end };
}
function failOnce() { if (failSaves > 0) { failSaves--; throw 'Nie udało się zapisać lub odczytać danych lokalnych.'; } }
const entryHandlers: Record<string, (a: any) => unknown> = {
  get_entry_edit_source: a => editSource(a.entryId),
  get_entry_drafts: () => ({ drafts: [...drafts.values()], unreadable: 0 }),
  save_entry_draft: a => {
    const previous = drafts.get(a.source.entryId);
    if ((previous?.revision ?? null) !== (a.expectedRevision ?? null)) throw 'Szkic zmienił się w innym oknie. Otwórz go ponownie.';
    const draft: MockDraft = { formatVersion: 1, source: a.source, fields: a.fields, revision: `preview-${++draftSequence}`, snapshotUpdatedAt: new Date().toISOString() };
    drafts.set(a.source.entryId, draft);
    return draft;
  },
  discard_entry_draft: a => { if (drafts.get(a.entryId)?.revision === a.revision) drafts.delete(a.entryId); },
  check_entry_draft_source: a => {
    const entry = entries.find(item => item.id === a.entryId && item.ended_at);
    const draft = drafts.get(a.entryId);
    if (!draft || draft.revision !== a.revision) throw 'Szkic zmienił się w innym oknie. Otwórz go ponownie.';
    if (!entry) return { status: 'missing', source: draft.source };
    const current = editSource(a.entryId);
    const same = current.timeRevision === draft.source.timeRevision
      && current.descriptionRevision === draft.source.descriptionRevision
      && current.billingRevision === draft.source.billingRevision
      && current.targetRevision === (draft.source.targetRevision ?? 0)
      && current.startedAt === draft.source.startedAt
      && current.endedAt === draft.source.endedAt
      && current.description === draft.source.description
      && current.billable === draft.source.billable;
    return same ? { status: 'ready', source: current } : { status: 'changed', source: current };
  },
  get_entry_draft_origin: () => null,
  // BL-03: deletion and restore with the backend's rules (completed entries only, overlap refused, stale list refused).
  delete_time_entry: a => {
    const index = entries.findIndex(item => item.id === a.entryId && item.ended_at);
    if (index < 0) throw 'Nie znaleziono zakończonego wpisu lub wpis został już usunięty.';
    const [entry] = entries.splice(index, 1);
    deletedEntries.unshift({ entry, deleted_at: new Date().toISOString() });
    return snapshot();
  },
  deleted_entries: () => deletedEntries.map(({ entry, deleted_at }) => ({ id: entry.id, task_id: entry.task_id, project_id: entry.project_id, started_at: entry.started_at, ended_at: entry.ended_at, duration_seconds: entry.duration_seconds ?? 0, deleted_at })),
  restore_time_entry: a => {
    const index = deletedEntries.findIndex(item => item.entry.id === a.entryId);
    if (index < 0) throw 'Ten wpis nie jest już usunięty. Odśwież listę usuniętych wpisów.';
    const { entry, deleted_at } = deletedEntries[index];
    if (deleted_at !== a.expectedDeletedAt) throw 'Lista usuniętych wpisów zmieniła się w innym oknie. Odśwież ją przed przywróceniem.';
    const start = Date.parse(entry.started_at), end = Date.parse(entry.ended_at!);
    const open = active ? [{ s: Date.parse(active.started_at), e: Infinity }] : [];
    if ([...entries.map(item => ({ s: Date.parse(item.started_at), e: Date.parse(item.ended_at!) })), ...open].some(item => item.e !== item.s && item.s < end && item.e > start)) throw 'Ten czas nakłada się na istniejący pomiar. Popraw godziny przed zapisaniem.';
    deletedEntries.splice(index, 1);
    entries.push(entry); entries.sort((x, y) => x.id - y.id);
    restorations.push({ id: restorations.length + 1, entryId: entry.id, deleted_at, restored_at: new Date().toISOString() });
    return snapshot();
  },
  entry_target_revisions: a => targetRevisions.filter(item => item.entryId === a.entryId).reverse().map(({ entryId: _, ...item }) => item),
  entry_restorations: a => restorations.filter(item => item.entryId === a.entryId).reverse().map(({ id, deleted_at, restored_at }) => ({ id, deleted_at, restored_at })),
  apply_entry_draft: a => {
    const draft = drafts.get(a.entryId);
    if (!draft || draft.revision !== a.revision) throw 'Szkic zmienił się w innym oknie. Otwórz go ponownie.';
    const entry = entries.find(item => item.id === a.entryId)!;
    const range = a.application.range && checkRange(a.application.range.startedAt, a.application.range.endedAt, entry.id);
    if (range && entry.sleep_periods?.length) throw 'Wpis zawiera okresy uśpienia. Jego zmiana wymaga pełnej obsługi tych okresów.';
    const target = a.application.target as { projectId: number; taskId: number | null } | undefined;
    if (target) checkTarget(entry, a.application.base, target);
    failOnce();
    if (target && (target.projectId !== entry.project_id || target.taskId !== entry.task_id)) {
      targetRevisions.push({ id: targetRevisions.length + 1, entryId: entry.id, changed_at: new Date().toISOString(), before_project_id: entry.project_id,
        before_task_id: entry.task_id, after_project_id: target.projectId, after_task_id: target.taskId });
      entry.project_id = target.projectId; entry.task_id = target.taskId;
    }
    if (range) { entry.started_at = iso(range.start); entry.ended_at = iso(range.end); entry.duration_seconds = Math.floor((range.end - range.start) / 1000); }
    entry.description = a.application.description;
    if (typeof a.application.billable === 'boolean') entry.billable = a.application.billable;
    drafts.delete(a.entryId);
    return entry.id;
  },
  delete_time_entry: a => {
    const idx = entries.findIndex(item => item.id === Number(a.entryId));
    if (idx < 0) throw 'Nie znaleziono zakończonego wpisu lub wpis został już usunięty.';
    const entry = entries[idx];
    if (entry.sleep_periods?.length) throw 'Wpis zawiera okresy uśpienia. Jego zmiana wymaga pełnej obsługi tych okresów.';
    if (entry.started_at !== a.expectedStart || entry.ended_at !== a.expectedEnd) throw 'Wpis zmienił się w innym oknie. Odśwież dane przed usunięciem.';
    failOnce();
    entries.splice(idx, 1);
    return snapshot();
  },
  create_project_manual_entry: a => {
    const project = projects.find(item => item.id === a.projectId && !item.archived);
    if (!project) throw 'Wybierz projekt.';
    const { start, end } = checkRange(a.startedAt, a.endedAt, null);
    failOnce();
    entries.push({ id: nextId++, task_id: a.taskId ?? null, project_id: project.id, started_at: iso(start), ended_at: iso(end),
      duration_seconds: Math.floor((end - start) / 1000), billable: typeof a.billable === 'boolean' ? a.billable : project.billable, description: a.description ?? '' });
    return snapshot();
  },
};

const handlers: Record<string, (a: any) => unknown> = {
  get_snapshot: snapshot,
  get_report_data: reportData,
  get_client_export_data: a => exportData(a?.scope ?? {}),
  get_pending_sleep: () => pending.map(p => ({ ...p })),
  set_sleep_resume: a => { const p = pending.find(x => x.id === a.periodId); if (p) { p.endedMs = Date.parse(a.endedAt); p.manualResume = true; } },
  resolve_sleep_period: a => { pending = pending.filter(x => x.id !== a.periodId); if (active && !pending.length) active.has_sleep = false; },
  start_project_timer: a => { start(a.projectId, a.taskId ?? null, a.description ?? ''); return snapshot(); },
  resume_entry: a => {
    if (active && active.id !== a.expectedActiveId) throw 'Pomiar uległ zmianie. Sprawdź aktualny stan.';
    const source = entries.find(e => e.id === a.sourceId);
    if (!source) throw 'Wpis do wznowienia nie istnieje lub został usunięty.';
    start(source.project_id, source.task_id, source.description); return snapshot();
  },
  widget_project_start: a => { start(a.projectId, a.taskId ?? null, a.description ?? ''); return snapshot(); },
  stop_timer: () => { if (active?.recovered) throw 'Pomiar wymaga ręcznego zakończenia.'; close(now()); return snapshot(); },
  widget_stop: () => { if (active?.recovered || active?.uncertain) throw 'Pomiar wymaga weryfikacji w aplikacji.'; close(now()); return snapshot(); },
  // D4 rule from #50: the end may precede recorded sleep; later periods no longer belong
  // to the entry and an unfinished period is clipped to the end. Never adds time.
  recover_timer: a => {
    if (!active) throw 'Nie ma pomiaru do odzyskania.';
    const end = Date.parse(a.endedAt), start = Date.parse(active.started_at);
    if (!Number.isFinite(end)) throw 'Podaj poprawną datę zakończenia.';
    if (end > now()) throw 'Zakończenie nie może być w przyszłości.';
    if (end < start) throw 'Zakończenie nie może być przed rozpoczęciem pomiaru.';
    const id = active.id;
    pending = pending.filter(p => p.entryId !== id || p.startedMs < end)
      .map(p => p.entryId === id && (p.endedMs === null || p.endedMs > end) ? { ...p, endedMs: end } : p);
    close(end); return snapshot();
  },
  set_entry_description: a => { const e = entries.find(x => x.id === a.entryId) ?? (active?.id === a.entryId ? active : null); if (e) e.description = a.description; return snapshot(); },
  set_entry_billable: a => { const e = entries.find(x => x.id === a.entryId) ?? (active?.id === a.entryId ? active : null); if (e) e.billable = a.billable; return snapshot(); },
  create_client: a => { const id = nextId++; clients.push({ id, name: String(a.name ?? '').trim(), archived: false }); return id; },
  create_project: a => {
    const id = nextId++;
    const colour = typeof a.colour === 'number' && a.colour >= 1 && a.colour <= 8 ? a.colour : null;
    projects.push({ id, client_id: Number(a.clientId), name: String(a.name ?? '').trim(), archived: false, billable: false, colour });
    return id;
  },
  create_internal_project: a => {
    let internal = clients.find(c => c.internal);
    if (!internal) {
      internal = { id: nextId++, name: 'Wewnętrzne / Bez klienta', archived: false, internal: true };
      clients.push(internal);
    }
    const projectId = nextId++;
    const colour = typeof a.colour === 'number' && a.colour >= 1 && a.colour <= 8 ? a.colour : null;
    projects.push({ id: projectId, client_id: internal.id, name: String(a.name ?? '').trim(), archived: false, billable: false, colour });
    return { clientId: internal.id, projectId };
  },
  create_task: a => { const id = nextId++; tasks.push({ id, project_id: Number(a.projectId), name: String(a.name ?? '').trim(), archived: false }); return id; },
  set_project_colour: a => {
    const project = projects.find(p => p.id === Number(a.projectId));
    if (!project) throw 'Nie znaleziono projektu.';
    if ((project.colour ?? null) !== (a.expected ?? null)) throw 'Kolor projektu zmienił się w innym oknie. Odśwież dane i spróbuj ponownie.';
    project.colour = typeof a.colour === 'number' && a.colour >= 1 && a.colour <= 8 ? a.colour : null;
    return null;
  },
  set_project_billable: a => { const p = projects.find(x => x.id === Number(a.projectId)); if (p) p.billable = !!a.billable; return null; },
  archive_client: a => {
    const c = clients.find(x => x.id === Number(a.clientId));
    if (!c) throw 'Nie znaleziono klienta.';
    if (a.archived && c.internal) throw 'Wbudowanej kategorii „Wewnętrzne / Bez klienta” nie można zarchiwizować.';
    c.archived = !!a.archived;
    return null;
  },
  archive_project: a => { const p = projects.find(x => x.id === Number(a.projectId)); if (p) p.archived = !!a.archived; return null; },
  archive_task: a => { const t = tasks.find(x => x.id === Number(a.taskId)); if (t) t.archived = !!a.archived; return null; },
  rename_item: a => {
    const name = String(a.name ?? '').trim();
    if (a.kind === 'client') {
      const c = clients.find(x => x.id === Number(a.id));
      if (c?.internal) throw 'Wbudowanej nazwy „Wewnętrzne / Bez klienta” nie można zmienić.';
      if (c) c.name = name;
    } else if (a.kind === 'project') {
      const p = projects.find(x => x.id === Number(a.id));
      if (p) p.name = name;
    } else if (a.kind === 'task') {
      const t = tasks.find(x => x.id === Number(a.id));
      if (t) t.name = name;
    }
    return null;
  },
  shortcut_status: () => ({ registered: true, message: '', shortcut: 'Ctrl+Shift+Space' }),
  set_global_shortcut: a => ({ registered: true, message: '', shortcut: a.shortcut }),
  get_autostart: () => ({ enabled: false, state: 'disabled', can_change: true, mechanism: 'run_key', packaged_msix: false, registry_value: 'TrackerMaster', command: null, note: 'Podgląd interfejsu (brak rejestru Windows).' }),
  set_autostart: a => ({ enabled: !!a?.enabled, state: a?.enabled ? 'enabled' : 'disabled', can_change: true, mechanism: 'run_key', packaged_msix: false, registry_value: 'TrackerMaster', command: a?.enabled ? '"C:\\TrackerMaster\\tracker-master.exe" --autostart' : null, note: 'Podgląd interfejsu (brak rejestru Windows).' }),
  open_startup_settings: () => null,
  get_report_filter: () => null, get_report_scope: () => null, get_draft_sort: () => 'newest',
  restore_widget_on_top: () => false, set_widget_on_top: () => null,
  diagnose_database: health, create_backup: () => 'C:\\Users\\(podgląd)\\backups\\tracker-podglad.sqlite3',
  entry_revisions: () => [], billing_revisions: () => [], description_revisions: () => [],
  get_attention_settings: () => ({ settings: attentionSettings, warning: null }),
  save_attention_settings: a => { attentionSettings = { ...a.settings }; return { settings: attentionSettings, warning: null }; },
  get_attention_state: () => {
    const idleItem = pending.find(p => p.source === 'idle' && p.endedMs !== null);
    return {
      openIdle: null,
      completedIdle: !dismissedPrompt && idleItem ? { periodId: idleItem.id, entryId: idleItem.entryId, startedMs: idleItem.startedMs, endedMs: idleItem.endedMs } : null,
      noTimerReminder: null,
      longTimerReminder: active && Date.now() - Date.parse(active.started_at) >= attentionSettings.longTimerHours * H && mutedLongId !== active.id ? { entryId: active.id, startedMs: Date.parse(active.started_at), level: 1 } : null,
      mutedToday,
      settingsWarning: null,
    };
  },
  dismiss_idle_prompt: () => { dismissedPrompt = true; },
  mute_start_reminder_today: a => { mutedToday = a?.localDate ?? '2026-11-26'; return handlers.get_attention_state({}); },
  mute_long_timer: a => { mutedLongId = a.entryId; return handlers.get_attention_state({}); },
  sync_attention_work_window: () => null,
  get_attention_zone: () => 'Europe/Warsaw',
  stop_timer_at_idle_start: a => { const p = pending.find(x => x.id === a.periodId); if (active && p) close(p.startedMs); pending = pending.filter(x => x.entryId !== a.expectedActiveId); return handlers.get_attention_state({}); },
  widget_panel: a => resize(!!a?.expanded),
  ...entryHandlers,
};

// Harmless window and preference calls made while screens load. Everything else that
// the preview does not model is rejected, so the UI never shows a fake success.
const noOps = new Set(['set_entry_editor_guard', 'resolve_entry_editor_close', 'widget_shortcut_ready', 'set_shortcut_task',
  'set_report_scope', 'set_report_filter', 'set_draft_sort', 'widget_drag', 'close_widget', 'show_main', 'open_widget', 'set_tray_state']);
export const UNAVAILABLE = 'Ta akcja nie jest dostępna w podglądzie interfejsu (brak prawdziwego backendu).';

export async function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  await new Promise(r => setTimeout(r, 60));
  const handler = handlers[cmd];
  if (!handler) {
    if (noOps.has(cmd)) return null as T;
    console.info('[podgląd] akcja niedostępna:', cmd, args);
    return Promise.reject(UNAVAILABLE);
  }
  try { return handler(args ?? {}) as T; }
  catch (error) { return Promise.reject(typeof error === 'string' ? error : String(error)); }
}
export const isTauri = () => false;
