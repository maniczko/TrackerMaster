import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calendarWeek } from '../src/calendarModel.ts';
import { calendarMonth } from '../src/calendarMonthModel.ts';
import { makeReportView } from '../src/reportView.ts';
import { summaryKpis } from '../src/reportSummaryModel.ts';
import { exportCsv, makeExportRows } from '../src/reportCsv.ts';
import type { CompletedReportEntry } from '../src/reportView.ts';

function luminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = [r, g, b].map(c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(hexA: string, hexB: string): number {
  const a = luminance(hexA);
  const b = luminance(hexB);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

test('QA-04 & QA-05: calendar week/month, Summary KPIs and CSV export agree across midnight & DST', () => {
  const catalog = {
    clients: [{ id: 1, name: 'Klient QA', archived: false }],
    projects: [{ id: 10, client_id: 1, name: 'Projekt QA', archived: false, billable: true }],
    tasks: [{ id: 100, project_id: 10, name: 'Analiza', archived: false }],
  };
  const entries: CompletedReportEntry[] = [
    // Midnight-crossing entry in Europe/Warsaw (2026-03-28 22:30 UTC = 23:30 CET -> 2026-03-28 23:30 UTC = 00:30 CET on 2026-03-29)
    {
      id: 1,
      project_id: 10,
      task_id: 100,
      started_at: '2026-03-28T22:30:00.000Z',
      ended_at: '2026-03-28T23:30:00.000Z',
      duration_seconds: 3600,
      billable: true,
      description: 'Nocna zmiana',
    },
    // Spring-forward DST day 2026-03-29 (00:30Z -> 01:30Z = 01:30 CET -> 03:30 CEST = 3600s real time)
    {
      id: 2,
      project_id: 10,
      task_id: null,
      started_at: '2026-03-29T00:30:00.000Z',
      ended_at: '2026-03-29T01:30:00.000Z',
      duration_seconds: 3600,
      billable: false,
      description: 'DST skok',
    },
  ];
  const scope = { clientId: null, projectId: null, taskId: null };
  const data = { time_zone: 'Europe/Warsaw', active: null, entries };

  const rep = makeReportView(data, catalog, scope, '2026-03-23', '2026-03-29');
  const kpi = summaryKpis(rep);
  assert.equal(kpi.totalSeconds, 7200);
  assert.equal(kpi.billableSeconds, 3600);

  const wk = calendarWeek({
    data,
    catalog,
    filter: { scope, billable: 'all' },
    weekStart: '2026-03-23',
    now: Date.parse('2026-03-30T10:00:00.000Z'),
    snapshotActive: null,
    snapshotFresh: true,
    minMinutes: 15,
  });
  assert.ok(wk);
  assert.equal(wk.weekSeconds, 7200);

  const mo = calendarMonth({
    data,
    catalog,
    filter: { scope, billable: 'all' },
    month: '2026-03',
    now: Date.parse('2026-03-30T10:00:00.000Z'),
    snapshotActive: null,
    snapshotFresh: true,
  });
  assert.ok(mo);
  assert.equal(mo.monthSeconds, 7200);

  const exportRows = makeExportRows(
    entries.map(e => ({
      ...e,
      client: 'Klient QA',
      project: 'Projekt QA',
      task: e.task_id ? 'Analiza' : '',
      segments: [],
      has_sleep: false,
      excluded_sleep_ms: 0,
    })),
    '2026-03-23',
    '2026-03-29',
    'Europe/Warsaw',
  );
  const csv = exportCsv(exportRows, 'Europe/Warsaw');
  assert.match(csv, /Nocna zmiana/);
  assert.match(csv, /DST skok/);
});

test('QA-06 & DEV-36: design tokens in app.css satisfy WCAG AA contrast ratios', () => {
  const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  const pairs: [string, string, number][] = [
    ['#102b34', '#ffffff', 4.5], // --tm-midnight on --tm-white
    ['#4a6166', '#ffffff', 4.5], // --color-text-muted on --color-surface
    ['#ffffff', '#326e71', 4.5], // --color-on-accent on --color-accent
    ['#ffffff', '#b85636', 4.5], // --color-on-stop on --color-stop
    ['#6b8785', '#ffffff', 3.0], // --color-border-control on --color-surface
  ];
  for (const [fg, bg, minRatio] of pairs) {
    assert.ok(css.includes(fg.toLowerCase()), `Expected token ${fg} in app.css`);
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= minRatio, `Contrast ${fg} on ${bg} is ${ratio.toFixed(2)} < ${minRatio}`);
  }
});
