import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { presetForRange, reportPresetRange, reportRangeLabel, shiftReportRange } from '../src/reportPresets.ts';
import { projectShares } from '../src/reportSummaryModel.ts';

const zone = 'Europe/Warsaw';
// Saturday 5 December 2026, noon in Warsaw.
const now = Date.parse('2026-12-05T11:00:00Z');

test('the stepper moves a day, a week and a custom range by their own length', () => {
  assert.deepEqual(shiftReportRange({ from: '2026-12-05', through: '2026-12-05' }, -1), { from: '2026-12-04', through: '2026-12-04' });
  assert.deepEqual(shiftReportRange({ from: '2026-11-30', through: '2026-12-06' }, -1), { from: '2026-11-23', through: '2026-11-29' });
  assert.deepEqual(shiftReportRange({ from: '2026-11-30', through: '2026-12-06' }, 1), { from: '2026-12-07', through: '2026-12-13' });
  assert.deepEqual(shiftReportRange({ from: '2026-12-02', through: '2026-12-04' }, 1), { from: '2026-12-05', through: '2026-12-07' });
  // Across the year and through the DST change of March (plain dates: no hour is lost or added).
  assert.deepEqual(shiftReportRange({ from: '2026-12-28', through: '2027-01-03' }, 1), { from: '2027-01-04', through: '2027-01-10' });
  assert.deepEqual(shiftReportRange({ from: '2027-03-22', through: '2027-03-28' }, 1), { from: '2027-03-29', through: '2027-04-04' });
});

test('a whole month steps to the whole neighbouring month, whatever its length', () => {
  assert.deepEqual(shiftReportRange({ from: '2026-12-01', through: '2026-12-31' }, -1), { from: '2026-11-01', through: '2026-11-30' });
  assert.deepEqual(shiftReportRange({ from: '2027-01-01', through: '2027-01-31' }, 1), { from: '2027-02-01', through: '2027-02-28' });
  assert.deepEqual(shiftReportRange({ from: '2028-03-01', through: '2028-03-31' }, -1), { from: '2028-02-01', through: '2028-02-29' });
});

test('stepping lands on a preset when the range is one now, so the report keeps following the clock', () => {
  const week = reportPresetRange('week', now, zone);
  assert.equal(presetForRange(shiftReportRange(week, -1), now, zone), 'previousWeek');
  assert.equal(presetForRange(shiftReportRange(reportPresetRange('today', now, zone), -1), now, zone), 'yesterday');
  assert.equal(presetForRange(shiftReportRange(reportPresetRange('month', now, zone), -1), now, zone), 'previousMonth');
  assert.equal(presetForRange(shiftReportRange(week, 1), now, zone), null, 'next week is a custom range');
});

test('the range reads in Polish words', () => {
  assert.equal(reportRangeLabel({ from: '2026-12-05', through: '2026-12-05' }), 'sob, 5 gru 2026');
  assert.equal(reportRangeLabel({ from: '2026-11-30', through: '2026-12-06' }), '30 lis – 6 gru 2026');
  assert.equal(reportRangeLabel({ from: '2026-12-07', through: '2026-12-13' }), '7–13 gru 2026');
  assert.equal(reportRangeLabel({ from: '2026-12-01', through: '2026-12-31' }), 'grudzień 2026');
  assert.equal(reportRangeLabel({ from: '2026-12-28', through: '2027-01-03' }), '28 gru 2026 – 3 sty 2027');
});

test('project shares add up to the chart legend total and the ring closes exactly', () => {
  const legend = [
    { projectId: '1', colour: 1, name: 'Strona internetowa', client: 'Klient Alfa', seconds: 36900 },
    { projectId: '2', colour: 2, name: 'Wsparcie techniczne', client: 'Klient Alfa', seconds: 15300 },
    { projectId: '3', colour: 3, name: 'Kampania zimowa', client: 'Fundacja', seconds: 10800 },
  ];
  const { total, items } = projectShares(legend);
  assert.equal(total, 63000);
  assert.deepEqual(items.map(item => item.projectId), ['1', '2', '3'], 'largest first');
  assert.ok(Math.abs(items.reduce((sum, item) => sum + item.fraction, 0) - 1) < 1e-12);
  assert.ok(Math.abs(items.reduce((sum, item) => sum + item.percent, 0) - 100) < 1e-9);
  assert.equal(items[1].offset, items[0].fraction, 'each arc starts where the previous one ends');
  assert.deepEqual(projectShares([]), { total: 0, items: [] });
});

test('the ring sits next to the bars and the legend keeps names, time and percentage for screen readers', () => {
  const summary = readFileSync(new URL('../src/ReportSummary.tsx', import.meta.url), 'utf8');
  assert.ok(summary.includes('<ReportShare legend={chart.legend} />'), 'the ring is drawn from the same legend as the bars');
  const share = summary.slice(summary.indexOf('function ReportShare'));
  assert.ok(share.includes('className="report-share-ring" viewBox="0 0 42 42" aria-hidden="true"'));
  assert.ok(share.includes('className="report-chart-legend"') && share.includes('formatPercent(item.shown)'));
  const report = readFileSync(new URL('../src/Report.tsx', import.meta.url), 'utf8');
  assert.ok(report.includes('aria-label="Poprzedni okres"') && report.includes('aria-label="Następny okres"'));
  assert.ok(/function stepRange[\s\S]*?allowFilterChange\(\)/.test(report), 'stepping respects an unsaved entry edit like every filter change');
});

test('review of #125: listed percentages add up to exactly 100.0, and stepping waits for a readable date range', () => {
  const legend = (seconds: number[]) => seconds.map((s, i) => ({ projectId: String(i), colour: i, name: `P${i}`, client: 'K', seconds: s }));
  for (const seconds of [[1, 1, 1], [2, 2, 2, 1], [36900, 15300, 10800], [1, 1, 1, 1, 1, 1, 1], [999, 1], [5]]) {
    const { items } = projectShares(legend(seconds));
    const tenths = items.reduce((sum, item) => sum + Math.round(item.shown * 10), 0);
    assert.equal(tenths, 1000, JSON.stringify(seconds));
    for (const item of items) assert.ok(Math.abs(item.shown - item.percent) < 0.1 + 1e-9, 'each value stays within one tenth of the exact share');
  }
  assert.deepEqual(projectShares(legend([1, 1, 1])).items.map(item => item.shown), [33.4, 33.3, 33.3]);
  const summary = readFileSync(new URL('../src/ReportSummary.tsx', import.meta.url), 'utf8');
  assert.ok(summary.includes('{formatPercent(item.shown)}'));
  const report = readFileSync(new URL('../src/Report.tsx', import.meta.url), 'utf8');
  assert.equal(report.split('disabled={!filterReady || customInvalid || dateReadProblem} aria-label=').length - 1, 2);
});
