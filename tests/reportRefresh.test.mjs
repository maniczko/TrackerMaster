import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const report = readFileSync(new URL('../src/Report.tsx', import.meta.url), 'utf8');
const editor = readFileSync(new URL('../src/EntryDraftEditor.tsx', import.meta.url), 'utf8');

// Source-wiring regression: React E2E on a signed Windows 11 build is a separate QA gate.
test('a confirmed draft commit invalidates the report, even if snapshot refresh fails', () => {
  assert.match(editor, /const entryId = await invoke<number>\('apply_entry_draft',[\s\S]*?await onCommitted\(entryId\)/);
  const handler = app.match(/onCommitted=\{async entryId => \{([\s\S]*?)\}\} \/>/);
  assert.ok(handler, 'EntryDraftEditor must have an onCommitted handler');
  assert.match(handler[1], /setReportRevision\(version => version \+ 1\)/);
  assert.ok(handler[1].indexOf('setReportRevision(') < handler[1].indexOf('await refresh()'),
    'Report invalidation must not wait for potentially failing snapshot/history reads');
  assert.match(app, /<Report\b[^>]*\brevision=\{reportRevision\}/);
});

// PR #8 structure (sync after #37/#34): the report request key carries the revision, and the
// CSV preview exists only for the current view and is re-checked against its rows.
const exporter = readFileSync(new URL('../src/ReportExport.tsx', import.meta.url), 'utf8');

test('report refresh depends on revision and invalidates stale CSV previews', () => {
  assert.match(report, /revision: number/);
  assert.match(report, /const request = JSON\.stringify\(\[revision, refresh, reportScope\]\)/);
  assert.match(report, /\}, \[canQuery, request, reportScope\]\)/);
  assert.match(report, /\{view && data && <>[\s\S]*<ReportExport key=/, 'CSV preview must unmount while the new revision loads');
  assert.match(exporter, /preview\?\.key === key && !incomplete && sameExportRows\(preview\.rows, expectedRows\)/);
});

test('a new revision does not render old report data or expose its CSV preview', () => {
  assert.match(report, /const \[snapshot, setSnapshot\] = useState<\{ request: string; data: Data \} \| null>\(null\)/);
  assert.match(report, /const data = canQuery && snapshot\?\.request === request \? snapshot\.data : null/);
  assert.match(report, /setSnapshot\(\{ request, data: next \}\)/);
  assert.doesNotMatch(report, /setData\(/, 'unversioned data must not bypass revision validation');
});

test('every confirmed operation outside the draft editor invalidates the report', () => {
  const execute = app.match(/async function execute\(action[^)]*\)[^{]*\{([\s\S]*?)\r?\n  \}\r?\n/);
  assert.ok(execute, 'App must define execute()');
  const body = execute[1];
  const failure = body.indexOf('catch (e)');
  const bump = body.indexOf('setReportRevision(version => version + 1)');
  assert.ok(bump > failure && bump > body.indexOf('return;'), 'only a confirmed action may invalidate the report');
  assert.ok(bump < body.lastIndexOf('await refresh()'), 'invalidation must not wait for a possibly failing snapshot read');
  assert.match(app, /set_entry_description[\s\S]*?'Opis został zapisany\.'/);
  for (const command of ['set_entry_description', 'set_entry_billable', 'delete_time_entry']) {
    assert.match(app, new RegExp(String.raw`execute\([^;]*invoke\('` + command + "'"), `${command} must go through execute()`);
  }
});

test('sleep decisions and manual re-read invalidate the report, the periodic refresh does not', () => {
  const sleep = app.match(/usePendingSleep\(loaded, async \(\) => \{([\s\S]*?)\}\);/);
  assert.ok(sleep, 'usePendingSleep must have an onResolved handler');
  assert.ok(sleep[1].indexOf('setReportRevision(version => version + 1)') >= 0);
  assert.ok(sleep[1].indexOf('setReportRevision(') < sleep[1].indexOf('await refresh()'));
  assert.match(app, /async function retryRefresh\(\)[\s\S]*?await refresh\(\); setReportRevision\(version => version \+ 1\)/);
  const refresh = app.match(/const refresh = useCallback\(async \(\) => \{([\s\S]*?)\r?\n  \}, /);
  assert.ok(refresh, 'App must define refresh()');
  assert.doesNotMatch(refresh[1], /setReportRevision/, 'the 2.5 s refresh must not reset the report');
});

// Review of #52: one all-clients report read for the card, timer totals and History (no second poll).
test('the closed-report card shares the main window read: revision, focus and a 60 s interval', () => {
  const hook = readFileSync(new URL('../src/useAllClientsReport.ts', import.meta.url), 'utf8');
  const glance = readFileSync(new URL('../src/ReportGlance.tsx', import.meta.url), 'utf8');
  assert.equal(app.match(/useAllClientsReport\(/g)?.length, 1, 'App owns the only read');
  assert.match(app, /<Report\b[^>]*\bsummary=\{allClients\}/);
  assert.match(report, /<ReportGlance catalog=\{catalog\} loaded=\{loaded\} summary=\{summary\} \/>/);
  assert.doesNotMatch(glance, /useAllClientsReport\(|invoke\(/, 'the card must not start its own read');
  assert.doesNotMatch(report, /useAllClientsReport\(/);
  assert.match(hook, /ALL_CLIENTS_REPORT_INTERVAL_MS = 60_000/);
  assert.match(hook, /window\.addEventListener\('focus', onFocus\)/);
  assert.match(hook, /\}, \[loaded, revision\]\);/);
});

test('the shortcut hint is hidden while the timer awaits verification (Stop disabled or recovery)', () => {
  // Package 3: one hint for both states, still never for a timer under review. Premium bar (decision 2): the hint is
  // the tooltip of the round Start/Stop, under the same condition.
  assert.match(app, /const shortcutTip = \(!data\.active \|\| \(loaded && !data\.active\.recovered && !data\.active\.uncertain\)\) && shortcut\r?\n/);
  assert.equal(app.match(/\$\{shortcutTip\}/g)?.length, 1, 'one place shows the hint');
  assert.doesNotMatch(app, /\$\{shortcut \? ` \(\$\{shortcutLabel/, 'no unguarded shortcut text');
});

// PR #63: data changed outside this window's own actions (mini timer, shortcut, another process) is read again
// on the next snapshot refresh, so the calendar, History days and the report card never wait 60 s for it.
test('the shared all-clients read follows the snapshot, without resetting the open report', () => {
  const hook = readFileSync(new URL('../src/useAllClientsReport.ts', import.meta.url), 'utf8');
  assert.match(app, /const shownData = useMemo\(\(\) => snapshotSignature\(data\.entries, data\.active\), \[data\.entries, data\.active\]\);/);
  assert.match(app, /useAllClientsReport\(loaded, `\$\{reportRevision\}\|\$\{shownData\}`\)/);
  assert.match(app, /<Report\b[^>]*\brevision=\{reportRevision\}/, 'the open report keeps its own revision');
  assert.match(hook, /export function snapshotSignature\(/);
  for (const field of ['entry.ended_at', 'entry.duration_seconds', 'entry.billable', 'entry.description', 'entry.recovered', 'entry.uncertain']) {
    assert.ok(hook.includes(field), `the signature must include ${field}`);
  }
});

// Review of #101 (N1): period decisions are part of the signature (behaviour in snapshotSignature.test.ts). The
// read it starts is one per change: a new signature reruns the effect, whose cleanup cancels the older read, and
// a result is applied only for the latest request, so an older read never overwrites a newer one.
test('a period decision outside the main window starts one read, and an older read cannot win', () => {
  const hook = readFileSync(new URL('../src/useAllClientsReport.ts', import.meta.url), 'utf8');
  const rust = readFileSync(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8');
  for (const field of ['entry.manually_resolved', 'entry.sleep_periods', 'entry.period_states', 'period.decision', 'period.ended_ms']) {
    assert.ok(hook.includes(field), `the signature must include ${field}`);
  }
  assert.match(rust, /struct Active \{[^}]*period_states: Vec<PeriodState>/, 'the snapshot carries the running entry period states');
  assert.match(rust, /struct PeriodState \{ id: i64, ended_ms: Option<i64>, decision: String \}/);
  assert.match(hook, /if \(!cancelled && ticket === request\) \{ setRead\(\{ data, at: Date\.now\(\) \}\)/);
  assert.match(hook, /return \(\) => \{ cancelled = true;/);
  // The calendar, History days and the report card all use that one read.
  assert.match(app, /<CalendarShell\b[^>]*\breport=\{allClients\}/);
  assert.match(app, /historyDays\(entries, allClients\.read\.data/);
  assert.match(app, /<Report\b[^>]*\bsummary=\{allClients\}/);
});

// Run 47674273708 (#107): the new layout dropped the list of periods to resolve, so "Przejdź do listy" led nowhere
// and a pending sleep or idle period could not be decided from the app. The list renders once, outside the views,
// so the note works from the Timer, Calendar and Reports alike.
test('the list of periods to resolve is rendered once, outside the views, for every "Przejdź do listy" note', () => {
  assert.equal(app.split('<SleepPendingList sleep={sleep} />').length - 1, 1, 'App renders the list exactly once');
  const list = app.indexOf('<SleepPendingList sleep={sleep} />');
  const firstView = app.indexOf('hidden={view !== ');
  assert.ok(list > 0 && firstView > 0 && list < firstView, 'the list is not inside a view that can be hidden');
});
