import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Review of #101 (N1), proof moved from the E2E of #102 (see the PR): the real useAllClientsReport hook and the real
// snapshotSignature, keyed the way App keys them, read the all-clients report exactly once per changed snapshot, never
// for a snapshot read again without a change (every 2.5 s), and an older read never replaces a newer one.
// React is replaced for this file only by a deterministic useState/useEffect (tests/support/fakeReactHooks.mjs);
// the wiring test below checks that App and the hook are connected the way this test drives them.
const fakeReact = new URL('./support/fakeReactHooks.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react' && context.parentURL?.endsWith('/src/useAllClientsReport.ts')) return { url: fakeReact, shortCircuit: true };
    return next(specifier, context);
  },
});

const calls = [];
const timers = new Map();
const listeners = new Map();
let nextTimer = 1;
globalThis.window = {
  __TAURI_INTERNALS__: {
    invoke(cmd, args) {
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      calls.push({ cmd, args, resolve });
      return promise;
    },
  },
  setTimeout(handler, ms) { const id = nextTimer++; timers.set(id, { handler, ms }); return id; },
  clearTimeout(id) { timers.delete(id); },
  addEventListener(type, handler) { listeners.set(type, [...(listeners.get(type) ?? []), handler]); },
  removeEventListener(type, handler) { listeners.set(type, (listeners.get(type) ?? []).filter(item => item !== handler)); },
};
const { render, unmount } = await import(fakeReact);
const { useAllClientsReport, snapshotSignature, ALL_CLIENTS_REPORT_INTERVAL_MS } = await import('../src/useAllClientsReport.ts');

const settle = () => new Promise(done => setImmediate(done));
const reads = () => calls.filter(call => call.cmd === 'get_report_data');
const reportData = label => ({ entries: [], active: null, time_zone: 'Europe/Warsaw', label });
// Snapshot as get_snapshot returns it: a completed entry with a pending idle period and the running timer with one.
const snapshot = ({ completed = 'pending', running = 'pending' } = {}) => ({
  entries: [{ id: 7, project_id: 1, task_id: null, started_at: '2026-05-05T08:00:00.000Z', ended_at: '2026-05-05T09:00:00.000Z', duration_seconds: 2700,
    manually_resolved: false, billable: false, description: 'N1',
    sleep_periods: [{ id: 3, entryId: 7, startedMs: 1, endedMs: 2, manualResume: false, decision: completed, source: 'idle' }] }],
  active: { id: 8, project_id: 1, task_id: null, started_at: '2026-05-06T10:00:00.000Z', ended_at: null, recovered: false, uncertain: false, has_sleep: true,
    excluded_sleep_ms: 1000, open_idle_started_ms: null, billable: false, description: 'N1 aktywny', period_states: [{ id: 4, ended_ms: 1000, decision: running }] },
});
// App: shownData = snapshotSignature(data.entries, data.active); useAllClientsReport(loaded, `${reportRevision}|${shownData}`).
const show = (data, reportRevision = 0) => render(() => useAllClientsReport(true, `${reportRevision}|${snapshotSignature(data.entries, data.active)}`));

test('one report read per changed snapshot, none for the same data read again, and an older read never wins', async () => {
  let shown = show(snapshot());
  assert.equal(reads().length, 1, 'first render reads once');
  assert.deepEqual(reads()[0].args, { scope: { clientId: null, projectId: null, taskId: null } });
  reads()[0].resolve(reportData('start'));
  await settle();
  shown = show(snapshot());
  assert.equal(shown.read.data.label, 'start');

  // The 2.5 s snapshot refresh returns new arrays with the same data: no read (no storm).
  for (let poll = 0; poll < 5; poll++) show(structuredClone(snapshot()));
  assert.equal(reads().length, 1, 'no read without a change');
  assert.equal([...timers.values()].filter(timer => timer.ms === ALL_CLIENTS_REPORT_INTERVAL_MS).length, 1, 'one background interval');

  // A decision made outside the main window: the completed entry's period is rejected (its time stays 2700 s).
  show(snapshot({ completed: 'excluded' }));
  assert.equal(reads().length, 2, 'exactly one read for the decision');
  for (let poll = 0; poll < 5; poll++) show(structuredClone(snapshot({ completed: 'excluded' })));
  assert.equal(reads().length, 2, 'still one read after more snapshots of the same data');
  reads()[1].resolve(reportData('completed rejected'));
  await settle();
  assert.equal(show(snapshot({ completed: 'excluded' })).read.data.label, 'completed rejected');

  // The running timer's period rejected (mini timer case): has_sleep and the time stay the same; one read again.
  show(snapshot({ completed: 'excluded', running: 'excluded' }));
  assert.equal(reads().length, 3, 'exactly one read for the running timer decision');

  // Another change before that read returns: the newer read is applied, the older one is ignored when it comes later.
  show(snapshot({ completed: 'included', running: 'excluded' }));
  assert.equal(reads().length, 4);
  reads()[3].resolve(reportData('newer'));
  await settle();
  reads()[2].resolve(reportData('older'));
  await settle();
  assert.equal(show(snapshot({ completed: 'included', running: 'excluded' })).read.data.label, 'newer', 'an older read never replaces a newer one');
  assert.equal(reads().length, 4, 'the late older read starts nothing');
  assert.equal(listeners.get('focus')?.length, 1, 'one focus listener at a time');
  unmount();
  assert.equal(listeners.get('focus')?.length, 0);
});

test('the main window builds the read key this way (wiring for the test above)', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/useAllClientsReport.ts', import.meta.url), 'utf8');
  assert.match(app, /const shownData = useMemo\(\(\) => snapshotSignature\(data\.entries, data\.active\), \[data\.entries, data\.active\]\);/);
  assert.match(app, /const allClients = useAllClientsReport\(loaded, `\$\{reportRevision\}\|\$\{shownData\}`\);/);
  assert.match(hook, /import \{ useEffect, useState \} from 'react';/, 'the hook uses only the two React hooks replaced above');
  assert.match(hook, /\}, \[loaded, revision\]\);/);
});
