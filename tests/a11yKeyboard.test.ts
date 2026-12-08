import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const srcDir = new URL('../src/', import.meta.url);
const readSrc = (name: string) => readFileSync(new URL(name, srcDir), 'utf8');

test('DEV-36 AC1: interactive components expose ARIA roles, labels and keyboard handlers', () => {
  const calendarWeek = readSrc('CalendarWeek.tsx');
  assert.match(calendarWeek, /role="dialog"/, 'CalendarWeek block details must expose dialog role');
  assert.match(calendarWeek, /aria-labelledby="calendar-details-title"/);
  assert.match(calendarWeek, /aria-label=\{\`Pokaż dzień /);

  const calendarMonth = readSrc('CalendarMonth.tsx');
  assert.match(calendarMonth, /role="grid"/, 'CalendarMonth must expose grid role');
  assert.match(calendarMonth, /role="gridcell"/);
  assert.match(calendarMonth, /aria-haspopup="dialog"/);
  assert.match(calendarMonth, /onGridKey/);

  const reportSummary = readSrc('ReportSummary.tsx');
  assert.match(reportSummary, /role="group"/, 'ReportChart must expose group role');
  assert.match(reportSummary, /onKeyDown=\{onKeyDown\}/, 'ReportChart must support keyboard navigation');
  assert.match(reportSummary, /role="tooltip"/, 'ReportChart must expose tooltip role');
  assert.match(reportSummary, /event\.key === 'Enter' \|\| event\.key === ' '/, 'ReportChart must support Enter/Space drill-down');

  const report = readSrc('Report.tsx');
  assert.match(report, /aria-expanded=\{open\}/);
  assert.match(report, /aria-pressed=\{tab === 'summary'\}/);
  assert.match(report, /aria-label="Aktywne filtry raportu"/);

  const app = readSrc('App.tsx');
  assert.match(app, /aria-label="Ostatnie zadania"/, 'DEV-16 quick-recent section must have aria-label');
  assert.match(app, /aria-current=\{isRunning \? 'true' : undefined\}/);
  assert.match(app, /role="alert"/);
  assert.match(app, /role="status"/);
});

test('DEV-36 AC1: no positive tabIndex anti-patterns and focus-visible outlines exist in CSS', () => {
  const tsxFiles = readdirSync(srcDir).filter(file => file.endsWith('.tsx'));
  for (const file of tsxFiles) {
    const content = readFileSync(join(fileURLToPath(srcDir), file), 'utf8');
    const positiveTab = content.match(/tabIndex=\{\s*[1-9]\d*\s*\}/);
    assert.equal(positiveTab, null, `${file} must not use positive tabIndex`);
  }

  const appCss = readSrc('app.css');
  const calendarCss = readSrc('calendar.css');
  assert.match(appCss, /:focus-visible/, 'app.css must define :focus-visible styling');
  assert.match(calendarCss, /:focus-visible/, 'calendar.css must define :focus-visible styling');
});
