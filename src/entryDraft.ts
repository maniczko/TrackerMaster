import { Temporal } from '@js-temporal/polyfill';

export type DraftSource = {
  databaseId: string;
  entryId: number;
  clientId: number;
  projectId: number;
  taskId: number | null;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  description: string;
  billable: boolean;
  timeRevision: number;
  descriptionRevision: number;
  billingRevision: number;
  /** BL-02: the last recorded project/task change (0: never moved). Older drafts do not have it. */
  targetRevision?: number;
};

export type DraftTarget = {
  databaseId: string;
  clientId: number | null;
  projectId: number | null;
  taskId: number | null;
};
export type DraftFields = {
  start: string;
  end: string;
  description: string;
  inputTimeZone: string;
  target?: DraftTarget;
};
export type EditableField = 'start' | 'end' | 'description';

export type EntryDraft = {
  formatVersion: number;
  source: DraftSource;
  fields: DraftFields;
  revision: string;
  snapshotUpdatedAt: string;
};

export type DraftList = { drafts: EntryDraft[]; unreadable: number };
export type DraftSourceStatus =
  | { status: 'ready' | 'changed'; source: DraftSource }
  | { status: 'missing'; source: { databaseId: string } };

type DraftRange = { startedAt: string; endedAt: string };
export type DraftApplication =
  // billable: only the calendar form sends it (DEV-26); omitted, billing stays as it is.
  // target (BL-02): another project/task of the same client; omitted, the entry stays where it is.
  | { kind: 'correction'; base: DraftSource; range: DraftRange | null; description: string; billable?: boolean; target?: CorrectionTarget }
  | { kind: 'new_entry'; databaseId: string; clientId: number; projectId: number; taskId: number | null; range: DraftRange; description: string };

export type CorrectionTarget = { projectId: number; taskId: number | null };
type CatalogItem = { id: number | string; archived?: boolean };

/**
 * BL-02 (owner decision 06.12.2026): a completed entry can move to another project or task of its own client
 * only. Lists what the form offers: projects of the entry's client and tasks of the chosen project, nothing
 * archived, except the entry's current project and task, which stay listed so the form can show them. The
 * backend repeats every rule (same client, archives, task in project) in the correction's transaction.
 */
export function targetChoices<P extends CatalogItem & { client_id: number | string }, T extends CatalogItem & { project_id: number | string }>(
  source: DraftSource, projects: readonly P[], tasks: readonly T[], projectId: string,
): { projects: P[]; tasks: T[] } {
  const current = (item: CatalogItem, id: number | null) => id !== null && Number(item.id) === id;
  return {
    projects: projects.filter(item => String(item.client_id) === String(source.clientId) && (!item.archived || current(item, source.projectId))),
    tasks: tasks.filter(item => String(item.project_id) === projectId
      && (!item.archived || (Number(projectId) === source.projectId && current(item, source.taskId)))),
  };
}

/** The target to send with a correction, or null when the form still shows the entry's own project and task. */
export function targetChange(source: DraftSource, projectId: string, taskId: string): CorrectionTarget | null {
  const project = Number(projectId);
  const task = taskId ? Number(taskId) : null;
  if (!Number.isInteger(project) || project <= 0 || (task !== null && (!Number.isInteger(task) || task <= 0))) {
    throw new Error('Wybierz projekt wpisu.');
  }
  return project === source.projectId && task === source.taskId ? null : { projectId: project, taskId: task };
}

/** The chosen target kept in the local draft, so a failed save or a restart does not lose it. */
export function targetDraft(source: DraftSource, change: CorrectionTarget | null): DraftTarget | undefined {
  return change ? { databaseId: source.databaseId, clientId: source.clientId, projectId: change.projectId, taskId: change.taskId } : undefined;
}

/** A target kept in a draft of this entry (same database and client), or null. A new-entry choice is not one. */
export function draftTargetChange(source: DraftSource, fields: DraftFields): CorrectionTarget | null {
  const target = fields.target;
  if (!target || target.databaseId !== source.databaseId || target.clientId !== source.clientId || target.projectId === null) return null;
  return target.projectId === source.projectId && target.taskId === source.taskId ? null : { projectId: target.projectId, taskId: target.taskId };
}

export const editableFields: readonly EditableField[] = ['start', 'end', 'description'];

export function sourceFields(source: DraftSource, inputTimeZone: string): DraftFields {
  const localTimestamp = (iso: string) => Temporal.Instant.from(iso)
    .toZonedDateTimeISO(inputTimeZone)
    .toPlainDateTime()
    .toString({ smallestUnit: 'second' });
  return {
    start: localTimestamp(source.startedAt),
    end: localTimestamp(source.endedAt),
    description: source.description,
    inputTimeZone,
  };
}

export function matchesFields(a: DraftFields, b: DraftFields): boolean {
  return a.inputTimeZone === b.inputTimeZone
    && a.target?.databaseId === b.target?.databaseId
    && a.target?.clientId === b.target?.clientId
    && a.target?.projectId === b.target?.projectId
    && a.target?.taskId === b.target?.taskId
    && editableFields.every(field => a[field] === b[field]);
}

export function mergeDraftFields(current: DraftFields, recovered: DraftFields, selected: readonly EditableField[]): DraftFields {
  const result = { ...current };
  for (const field of selected) result[field] = recovered[field];
  return result;
}

export function draftRange(fields: DraftFields): DraftRange {
  const resolve = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) throw new Error();
    return Temporal.PlainDateTime.from(value)
      .toZonedDateTime(fields.inputTimeZone, { disambiguation: 'reject' })
      .toInstant()
      .toString({ smallestUnit: 'second' });
  };
  try {
    return { startedAt: resolve(fields.start), endedAt: resolve(fields.end) };
  } catch {
    throw new Error('Sprawdź daty i godziny. Wybierz jednoznaczną godzinę w strefie wskazanej w formularzu.');
  }
}
