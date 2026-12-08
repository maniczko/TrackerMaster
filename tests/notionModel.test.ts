import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNotionDatabaseId, notionTaskDescription, notionTaskSummary } from '../src/notionModel.ts';

test('DEV-19: extracts canonical UUID from Notion URL or raw ID', () => {
  assert.equal(
    normalizeNotionDatabaseId('https://app.notion.com/p/418e1de1f67a8194bb2ff322c35744fe?pvs=204'),
    '418e1de1-f67a-8194-bb2f-f322c35744fe',
  );
  assert.equal(
    normalizeNotionDatabaseId('418E1DE1-F67A-8194-BB2F-F322C35744FE'),
    '418e1de1-f67a-8194-bb2f-f322c35744fe',
  );
  assert.equal(normalizeNotionDatabaseId('not-a-uuid'), null);
});

test('DEV-20: counts active vs archived offline tasks and formats timer description', () => {
  const tasks = [
    { notionPageId: '1', title: 'DEV-19', status: 'W realizacji', notionUrl: '', projectId: 1, archived: false, lastSyncedAt: '2026-12-08T10:00:00Z' },
    { notionPageId: '2', title: 'DEV-18', status: null, notionUrl: '', projectId: 1, archived: true, lastSyncedAt: '2026-12-08T10:00:00Z' },
  ];
  assert.deepEqual(notionTaskSummary(tasks), { active: 1, archived: 1 });
  assert.equal(notionTaskDescription(tasks[0]), 'DEV-19 [W realizacji]');
  assert.equal(notionTaskDescription(tasks[1]), 'DEV-18');
});
