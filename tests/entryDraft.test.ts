import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftRange, draftTargetChange, mergeDraftFields, sourceFields, targetChange, targetChoices, targetDraft } from '../src/entryDraft.ts';
import type { DraftFields, DraftSource } from '../src/entryDraft.ts';
import { createDraftSort } from '../src/draftSort.ts';
import type { DraftSort, DraftSortState } from '../src/draftSort.ts';

const source: DraftSource = {
  databaseId: 'db', entryId: 10, clientId: 1, projectId: 2, taskId: null,
  startedAt: '2026-01-01T09:00:00.000Z', endedAt: '2026-01-01T10:00:00.000Z', durationSeconds: 3600,
  description: 'Current', billable: false, timeRevision: 2, descriptionRevision: 3, billingRevision: 4,
};

test('resolves edits using the time zone recorded in the draft', () => {
  const fields = sourceFields(source, 'Europe/Warsaw');
  assert.equal(fields.start, '2026-01-01T10:00:00');
  assert.deepEqual(draftRange({ ...fields, end: '2026-01-01T11:30' }), {
    startedAt: '2026-01-01T09:00:00Z', endedAt: '2026-01-01T10:30:00Z',
  });
  assert.throws(() => draftRange({ ...fields, end: '2026-03-29T02:30' }), /Sprawdź daty/);
  assert.throws(() => draftRange({ ...fields, end: '2026-10-25T02:30' }), /Sprawdź daty/);
  assert.throws(() => draftRange({ ...fields, end: '' }), /Sprawdź daty/);
});

test('copies only the selected fields from an older draft', () => {
  const current = sourceFields(source, 'Europe/Warsaw');
  const recovered: DraftFields = { ...current, end: '2026-01-01T11:30', description: 'Recovered' };
  assert.deepEqual(mergeDraftFields(current, recovered, ['description']), { ...current, description: 'Recovered' });
  assert.equal(current.description, 'Current');
  assert.equal(recovered.end, '2026-01-01T11:30');
});

test('coalesces sort changes while a previous preference is being written', async () => {
  const writes: DraftSort[] = [];
  const states: DraftSortState[] = [];
  const completions: (() => void)[] = [];
  const sort = createDraftSort(order => {
    writes.push(order);
    return new Promise<void>(resolve => completions.push(resolve));
  }, state => states.push(state));
  const first = sort.choose('oldest');
  await Promise.resolve();
  const last = sort.choose('newest');
  assert.deepEqual(writes, ['oldest']);
  assert.equal(states.at(-1)?.order, 'newest');
  completions.shift()?.();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(writes, ['oldest', 'newest']);
  completions.shift()?.();
  await Promise.all([first, last]);
  assert.deepEqual(states.at(-1), { order: 'newest', writing: false, failed: false });
});

test('manual sort retry does not postpone or trigger automatic retry', async () => {
  let time = 0;
  let attempts = 0;
  let writable = false;
  const states: DraftSortState[] = [];
  const sort = createDraftSort(async () => {
    attempts++;
    if (!writable) throw new Error('unavailable');
  }, state => states.push(state), () => time);

  await sort.choose('oldest');
  await sort.enterList();
  assert.equal(attempts, 2);
  time = 9 * 60_000;
  await sort.retry();
  await sort.enterList();
  assert.equal(attempts, 3);
  assert.deepEqual(states.at(-1), { order: 'oldest', writing: false, failed: true });
  writable = true;
  time = 10 * 60_000;
  await sort.enterList();
  await sort.enterList();
  assert.equal(attempts, 4);
  assert.deepEqual(states.at(-1), { order: 'oldest', writing: false, failed: false });
});

// BL-02 (owner decision 06.12.2026): project and task change only within the entry's client.
test('offers only projects of the entry client and tasks of the chosen project, keeping the current ones', () => {
  const projects = [
    { id: 2, client_id: 1, name: 'Current', archived: true },
    { id: 3, client_id: 1, name: 'Other', archived: false },
    { id: 4, client_id: 1, name: 'Archived', archived: true },
    { id: 5, client_id: 9, name: 'Other client', archived: false },
  ];
  const tasks = [
    { id: 30, project_id: 3, name: 'Open', archived: false },
    { id: 31, project_id: 3, name: 'Closed', archived: true },
    { id: 20, project_id: 2, name: 'Current task', archived: true },
  ];
  const withTask = { ...source, taskId: 20 };
  assert.deepEqual(targetChoices(withTask, projects, tasks, '3').projects.map(item => item.id), [2, 3]);
  assert.deepEqual(targetChoices(withTask, projects, tasks, '3').tasks.map(item => item.id), [30]);
  assert.deepEqual(targetChoices(withTask, projects, tasks, '2').tasks.map(item => item.id), [20]);
  assert.deepEqual(targetChoices(source, projects, tasks, '2').tasks.map(item => item.id), [], 'an archived task is not offered to an entry without it');
});

test('sends a target only when the project or task differs and keeps it in the draft', () => {
  assert.equal(targetChange(source, '2', ''), null);
  assert.deepEqual(targetChange(source, '3', '30'), { projectId: 3, taskId: 30 });
  assert.deepEqual(targetChange(source, '2', '20'), { projectId: 2, taskId: 20 });
  assert.throws(() => targetChange(source, '', ''), /Wybierz projekt/);
  const kept = targetDraft(source, { projectId: 3, taskId: null });
  assert.deepEqual(kept, { databaseId: 'db', clientId: 1, projectId: 3, taskId: null });
  assert.equal(targetDraft(source, null), undefined);
  const fields = { ...sourceFields(source, 'Europe/Warsaw'), target: kept };
  assert.deepEqual(draftTargetChange(source, fields), { projectId: 3, taskId: null });
  assert.equal(draftTargetChange({ ...source, projectId: 3 }, fields), null, 'already there: nothing to send');
  assert.equal(draftTargetChange({ ...source, databaseId: 'other' }, fields), null, 'another database: not this entry');
  assert.equal(draftTargetChange({ ...source, clientId: 7 }, fields), null, 'another client: never a correction target');
  assert.equal(draftTargetChange(source, { ...fields, target: { databaseId: 'db', clientId: 1, projectId: null, taskId: null } }), null);
});
