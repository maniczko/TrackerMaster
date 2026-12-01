import assert from 'node:assert/strict';
import { test } from 'node:test';
import { snapshotSignature } from '../src/useAllClientsReport.ts';

// Review of #101 (N1): the main window reads the all-clients report again when its snapshot signature changes.
// A period decision made outside it (mini timer, another process) must change the signature once, and an
// unchanged snapshot (a new read every 2.5 s, new arrays) must not, or every snapshot would start a report read.

const completed = (decision: string, extra: Record<string, unknown> = {}) => ({
  id: 7, project_id: 1, task_id: null, started_at: '2026-05-05T08:00:00.000Z', ended_at: '2026-05-05T09:00:00.000Z',
  duration_seconds: 2700, billable: false, description: 'N1', manually_resolved: false,
  sleep_periods: [{ id: 3, entryId: 7, startedMs: Date.parse('2026-05-05T08:10:00.000Z'), endedMs: Date.parse('2026-05-05T08:25:00.000Z'), manualResume: false, decision, source: 'idle' }],
  ...extra,
});
const running = (states: { id: number; ended_ms: number | null; decision: string }[]) => ({
  id: 8, project_id: 1, task_id: null, started_at: '2026-05-06T10:00:00.000Z', ended_at: null, recovered: false, uncertain: false,
  has_sleep: states.some(state => state.decision !== 'auto_included'), excluded_sleep_ms: 1000, open_idle_started_ms: null,
  billable: false, description: 'N1 aktywny', period_states: states,
});

test('rejecting a completed entry period changes the signature, though its time stays the same', () => {
  assert.notEqual(snapshotSignature([completed('excluded')], null), snapshotSignature([completed('pending')], null));
  assert.notEqual(snapshotSignature([completed('included', { duration_seconds: 3600 })], null), snapshotSignature([completed('pending')], null));
});

test('a decision on the running timer changes the signature, though has_sleep and excluded_sleep_ms stay the same', () => {
  const pending = running([{ id: 4, ended_ms: 1000, decision: 'pending' }]);
  const rejected = running([{ id: 4, ended_ms: 1000, decision: 'excluded' }]);
  assert.equal(pending.has_sleep, rejected.has_sleep);
  assert.notEqual(snapshotSignature([], rejected), snapshotSignature([], pending));
  // An open idle period that closes, and a new period, change it as well.
  assert.notEqual(snapshotSignature([], running([{ id: 4, ended_ms: null, decision: 'pending' }])), snapshotSignature([], pending));
  assert.notEqual(snapshotSignature([], running([{ id: 4, ended_ms: 1000, decision: 'pending' }, { id: 5, ended_ms: 2000, decision: 'pending' }])), snapshotSignature([], pending));
});

test('a manual resolution changes the signature', () => {
  assert.notEqual(snapshotSignature([completed('pending', { manually_resolved: true })], null), snapshotSignature([completed('pending')], null));
});

test('the same data read again gives the same signature (no report read on every snapshot)', () => {
  const first = snapshotSignature([completed('pending')], running([{ id: 4, ended_ms: 1000, decision: 'pending' }]));
  const again = snapshotSignature([structuredClone(completed('pending'))], structuredClone(running([{ id: 4, ended_ms: 1000, decision: 'pending' }])));
  assert.equal(again, first);
  // Fields the signature does not follow on purpose: excluded_sleep_ms and the live clock values are derived per read.
  assert.equal(snapshotSignature([completed('pending')], { ...running([{ id: 4, ended_ms: 1000, decision: 'pending' }]), excluded_sleep_ms: 5000 }), first);
  // Entries without periods (older builds, no sleep) keep their earlier signature shape.
  const plain = { id: 9, project_id: 1, task_id: null, started_at: 'a', ended_at: 'b', duration_seconds: 1, billable: false, description: '' };
  assert.equal(snapshotSignature([plain], null), snapshotSignature([{ ...plain, sleep_periods: undefined, manually_resolved: false }], null));
});
