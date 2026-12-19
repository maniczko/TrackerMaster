import type { Snapshot } from './App';
import { clientLabels } from './clientLabels.ts';
import { shortDuration } from './reportDayModel.ts';

type Entry = NonNullable<Snapshot['active']>;
export type Choice = {
  key: string;
  project: Snapshot['projects'][number];
  client: Snapshot['clients'][number];
  clientLabel: string;
  task: Snapshot['tasks'][number] | null;
};

const keyOf = (entry: Entry) => entry.task_id === null ? `project:${entry.project_id}` : `task:${entry.task_id}`;
export const taskName = (choice: Choice) => choice.task?.name ?? 'Bez zadania';
export const projectPath = (choice: Choice) => `${choice.clientLabel} / ${choice.project.name}`;

export function choicesFor(snapshot: Snapshot | null): Choice[] {
  if (!snapshot) return [];
  const labels = clientLabels(snapshot.clients);
  const clients = new Map(snapshot.clients.filter(client => !client.archived).map(client => [String(client.id), client]));
  const tasks = new Map<string, Snapshot['tasks']>();
  for (const task of snapshot.tasks) {
    if (task.archived) continue;
    const id = String(task.project_id);
    if (!tasks.has(id)) tasks.set(id, []);
    tasks.get(id)!.push(task);
  }
  return snapshot.projects.flatMap((project): Choice[] => {
    const client = clients.get(String(project.client_id));
    if (project.archived || !client) return [];
    const clientLabel = labels.get(String(client.id)) ?? client.name;
    return [{ key: `project:${project.id}`, project, client, clientLabel, task: null }, ...(tasks.get(String(project.id)) ?? []).map(task => ({ key: `task:${task.id}`, project, client, clientLabel, task }))];
  });
}

export function recentChoices(choices: Choice[], entries: Entry[], limit = 4): Choice[] {
  const byKey = new Map(choices.map(choice => [choice.key, choice]));
  const recent: Choice[] = [];
  for (const entry of entries) {
    if (recent.length >= limit) break;
    const key = keyOf(entry);
    const choice = byKey.get(key);
    if (choice && String(choice.project.id) === String(entry.project_id)) {
      recent.push(choice);
      byKey.delete(key);
    }
  }
  return recent;
}

const fold = (text: string) => text.toLocaleLowerCase('pl').normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');
export function pickerGroups(choices: Choice[], recent: Choice[], query: string, showAll: boolean) {
  const words = fold(query).trim().split(/\s+/).filter(Boolean);
  if (!words.length && recent.length && !showAll) return [{ id: 'recent', label: 'Ostatnio używane', colour: null as number | null, items: recent }];
  const groups = new Map<string, { id: string; label: string; colour: number | null; items: Choice[] }>();
  for (const choice of choices) {
    const text = fold(`${taskName(choice)} ${projectPath(choice)}`);
    if (!words.every(word => text.includes(word))) continue;
    const id = String(choice.project.id);
    if (!groups.has(id)) {
      groups.set(id, { id, label: projectPath(choice), colour: projectColour(choice.project.id, choice.project.colour), items: [] });
    }
    groups.get(id)!.items.push(choice);
  }
  return [...groups.values()];
}

export function pickerKey(keys: string[], current: string | null, key: string) {
  const index = current === null ? -1 : keys.indexOf(current);
  if (!keys.length) return null;
  if (key === 'ArrowDown') return { highlight: keys[Math.min(index + 1, keys.length - 1)] };
  if (key === 'ArrowUp') return { highlight: keys[index < 0 ? keys.length - 1 : Math.max(0, index - 1)] };
  if (key === 'Enter') return { select: keys[index < 0 ? 0 : index] };
  return null;
}

export function activeContext(snapshot: Snapshot, entry: Entry) {
  const project = snapshot.projects.find(item => String(item.id) === String(entry.project_id));
  const client = snapshot.clients.find(item => project && String(item.id) === String(project.client_id));
  const task = snapshot.tasks.find(item => entry.task_id !== null && String(item.id) === String(entry.task_id));
  const label = client ? clientLabels(snapshot.clients).get(String(client.id)) : undefined;
  return { title: entry.task_id === null ? 'Bez zadania' : task?.name ?? 'Nieznane zadanie', path: `${label ?? 'Nieznany klient'} / ${project?.name ?? 'Nieznany projekt'}` };
}

/** Number of decorative project colours (--project-1 … --project-8 in app.css). */
export const PROJECT_COLOURS = 8;
/** Human-readable Polish names for the eight palette slots (matches `--project-1`..`--project-8`). */
export const PROJECT_COLOUR_NAMES = ['Morski', 'Mech', 'Oliwkowy', 'Ochra', 'Śliwkowy', 'Indygo', 'Oceaniczny', 'Łupkowy'] as const;
/** Chosen colour slot 1…8 when set, otherwise deterministic slot for the project ID. The project name is always shown as text too. */
export function projectColour(projectId: string | number, colour?: number | null): number {
  if (typeof colour === 'number' && Number.isInteger(colour) && colour >= 1 && colour <= PROJECT_COLOURS) {
    return colour;
  }
  const text = String(projectId).trim();
  if (/^\d+$/.test(text)) return Number(BigInt(text) % BigInt(PROJECT_COLOURS)) + 1;
  let hash = 2166136261;
  for (const character of text) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619) >>> 0;
  return (hash % PROJECT_COLOURS) + 1;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** `lead` is the start of `subtitle` shown in the project colour (the project name), or null. */
export type BarContext = { title: string; subtitle: string; lead: string | null; full: string; colour: number | null };
/**
 * Presentation-only text for the compact bar: title is the description, otherwise the task, otherwise the project;
 * the second line is "project · client" (project first, in its colour) without repeating the title. `full` keeps every
 * name for title/aria-label.
 */
export function barContext(snapshot: Snapshot | null, entry: Entry | null, choice: Choice | undefined): BarContext {
  if (snapshot && entry) {
    const project = snapshot.projects.find(item => String(item.id) === String(entry.project_id));
    const clientRecord = snapshot.clients.find(item => project && String(item.id) === String(project.client_id));
    const client = clientRecord ? clientLabels(snapshot.clients).get(String(clientRecord.id)) ?? clientRecord.name : 'Nieznany klient';
    const context = activeContext(snapshot, entry);
    const task = entry.task_id === null ? null : context.title;
    const projectName = project?.name ?? 'Nieznany projekt';
    const description = oneLine(entry.description ?? '');
    const title = description || task || projectName;
    const projectInTitle = title === projectName && !description && !task;
    const subtitle = projectInTitle ? client : `${projectName} · ${client}`;
    return { title, subtitle, lead: projectInTitle ? null : projectName, full: [description, `${context.title} — ${context.path}`].filter(Boolean).join(' — '), colour: project ? projectColour(project.id, project.colour) : null };
  }
  if (choice) {
    return {
      title: choice.task?.name ?? choice.project.name,
      subtitle: choice.task ? `${choice.project.name} · ${choice.clientLabel}` : choice.clientLabel,
      lead: choice.task ? choice.project.name : null,
      full: `${taskName(choice)} — ${projectPath(choice)}`,
      colour: projectColour(choice.project.id, choice.project.colour),
    };
  }
  // A state, not a command: the status line already offers the "Wybierz projekt" action, so the two
  // never read (or answer voice control) the same. Short enough to fit the bar; the accessible name
  // starts with the visible text (WCAG 2.5.3).
  const title = 'Nie wybrano projektu';
  const subtitle = snapshot ? 'Gotowy do nowego pomiaru' : 'Mini timer';
  return { title, subtitle, lead: null, full: `${title} — ${subtitle}`, colour: null };
}

/** Screen time (owner decision 3): H:MM:SS without a leading zero in hours, e.g. 0:25:02. CSV/XLSX keep their format. */
export function durationText(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(value / 3600)}:${pad(Math.floor(value / 60) % 60)}:${pad(value % 60)}`;
}

/** Start of the running entry in the reporting zone: "9:12", or "4 gru 23:10" when it started on another day. */
export function startLabel(startedAt: string, now: number, zone: string): string | null {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  try {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const time = new Intl.DateTimeFormat('pl-PL', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(start);
    if (day.format(start) === day.format(now)) return time;
    return `${new Intl.DateTimeFormat('pl-PL', { timeZone: zone, day: 'numeric', month: 'short' }).format(start)} ${time}`;
  } catch {
    return null;
  }
}

export type TodayTotal = { seconds: number; needsReview: boolean };

/**
 * The quiet line at the top of the expanded panel (premium P1): "Od 9:12 · Dziś 3 h 10 min".
 * The day total is computed as in the main window (the same report calculation for all clients, see useTodayTotal, from
 * the widget's own read); before that read it shows "Dziś —", never an estimate. `zone` is the reporting zone of that
 * read (Europe/Warsaw until then), so "Od …" and "Dziś …" use the same day. Display only: nothing is saved from this text.
 */
export function panelMeta(active: Entry | null, today: TodayTotal | null, now: number, zone: string): string {
  const start = active ? startLabel(active.started_at, now, zone) : null;
  const day = today ? `Dziś ${shortDuration(today.seconds)}${today.needsReview ? ' · raport zawiera uwagi' : ''}` : 'Dziś —';
  return start ? `Od ${start} · ${day}` : day;
}

export function clockState(snapshot: Snapshot | null, now: number, openIdleStartedMs?: number | null) {
  if (!snapshot) return { mode: 'unavailable', text: '––:––:––' } as const;
  const active = snapshot.active;
  if (!active) return { mode: 'idle', text: '0:00:00' } as const;
  if (active.recovered || active.uncertain) return { mode: 'recovered', text: '––:––:––' } as const;
  const start = Date.parse(active.started_at);
  if (!Number.isFinite(start)) return { mode: 'unavailable', text: '––:––:––' } as const;
  // O2a: the clock stops at the start of an open idle period (the snapshot's, or the attention state's).
  const idleStart = openIdleStartedMs ?? active.open_idle_started_ms ?? null;
  const idleMs = idleStart != null && Number.isFinite(idleStart) ? Math.max(0, now - idleStart) : 0;
  const elapsed = now - start - (active.excluded_sleep_ms ?? 0) - idleMs;
  if (!Number.isFinite(elapsed)) return { mode: 'unavailable', text: '––:––:––' } as const;
  return { mode: 'running', text: durationText(elapsed / 1000) } as const;
}

export function toggleCommand(mode: ReturnType<typeof clockState>['mode'], active: Entry | null, choice: Choice | undefined, draft: string) {
  if (mode === 'running' && active) return { name: 'widget_stop', args: { entryId: Number(active.id) } };
  if (mode === 'idle' && choice) return { name: 'widget_project_start', args: { projectId: Number(choice.project.id), taskId: choice.task ? Number(choice.task.id) : null, description: draft } };
  return null;
}

export type DescriptionDraft = { entryId: string; expected: string; value: string };
export function descriptionCommand(active: Entry | null, draft: DescriptionDraft | null) {
  if (!active || active.recovered || active.uncertain || !draft || draft.entryId !== String(active.id) || draft.expected !== active.description || draft.value === draft.expected) return null;
  return { name: 'set_entry_description', args: { entryId: Number(active.id), expected: draft.expected, description: draft.value } };
}

/** Recently used targets other than the running one: quick switching in the expanded mini timer. */
export function switchChoices(recent: Choice[], active: Entry | null, limit = 3): Choice[] {
  if (!active) return [];
  const current = keyOf(active);
  return recent.filter(choice => choice.key !== current).slice(0, limit);
}

/**
 * D3, the same command as "Przełącz zadanie" in the main window: one atomic switch that names the running
 * entry, so a timer changed elsewhere is not ended. Only a running, resolved timer can be switched.
 */
export function switchCommand(mode: ReturnType<typeof clockState>['mode'], active: Entry | null, choice: Choice | undefined) {
  if (mode !== 'running' || !active || active.recovered || active.uncertain || !choice || choice.key === keyOf(active)) return null;
  return { name: 'start_project_timer', args: { projectId: Number(choice.project.id), taskId: choice.task ? Number(choice.task.id) : null, expectedActiveId: Number(active.id), description: '' } };
}

export function createRequestGate() {
  let writing = false;
  let read = 0;
  return {
    get writing() { return writing; },
    beginWrite() { if (writing) return false; writing = true; read++; return true; },
    endWrite() { writing = false; },
    beginRead() { return ++read; },
    isCurrent(ticket: number) { return ticket === read; },
  };
}

/**
 * Quiet period for a control that changes meaning in place: Start ↔ Stop on one button, the mini timer's
 * round toggle (also the shortcut) and quick switching. It is marked at the click and again when the write
 * ends, so the second click of a double click does nothing in either direction: a Stop does not start a new
 * timer, a Start does not stop it, a switch does not switch back.
 */
export const ACTION_SETTLE_MS = 700;
export function createActionSettle(settleMs = ACTION_SETTLE_MS) {
  let last = Number.NEGATIVE_INFINITY;
  return {
    mark(now: number) { last = Math.max(last, now); },
    allows(now: number) { return now - last >= settleMs; },
  };
}

export function readLegacyPin(storage?: Pick<Storage, 'getItem'>): boolean | null {
  try {
    const saved = (storage ?? localStorage).getItem('widget-on-top');
    if (saved === 'true' || saved === 'false') return saved === 'true';
  } catch {
    // The native preference can still be restored if the old WebView profile is unavailable.
  }
  return null;
}
