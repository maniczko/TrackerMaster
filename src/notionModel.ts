// V1.2 Notion read-only integration helpers (DEV-19, DEV-20).

export type NotionConfigView = {
  databaseId: string;
  titleProperty: string;
  statusProperty: string;
  defaultProjectId: number | null;
  tokenStored: boolean;
  tokenHint: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
};

export type NotionTaskRecord = {
  notionPageId: string;
  title: string;
  status: string | null;
  notionUrl: string;
  projectId: number | null;
  archived: boolean;
  lastSyncedAt: string;
};

export type NotionSyncResult = {
  imported: number;
  archived: number;
  retriesUsed: number;
  syncedAt: string;
  offlinePreserved: boolean;
  error: string | null;
  tasks: NotionTaskRecord[];
};

export function normalizeNotionDatabaseId(raw: string): string | null {
  const match = raw
    .trim()
    .match(/([0-9a-fA-F]{8})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{12})/);
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}-${match[4]}-${match[5]}`.toLowerCase();
}

export function notionTaskSummary(tasks: readonly NotionTaskRecord[]): { active: number; archived: number } {
  let active = 0;
  let archived = 0;
  for (const task of tasks) {
    if (task.archived) archived += 1;
    else active += 1;
  }
  return { active, archived };
}

export function notionTaskDescription(task: Pick<NotionTaskRecord, 'title' | 'status'>): string {
  return task.status ? `${task.title} [${task.status}]` : task.title;
}
