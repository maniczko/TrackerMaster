import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyHorizontalSwipe,
  classifySheetDismiss,
  countActiveReportFilters,
  isMobileShellLayout,
  MOBILE_SHELL_MAX_WIDTH,
  mobileTimeRangeLabel,
  shouldAutoSaveDescription,
  syncTabForView,
  triggerHapticFeedback,
} from '../src/mobileUx.ts';

test('mobile shell activates for Android devices or viewports <= 640px and stays off on desktop', () => {
  assert.equal(isMobileShellLayout(false, 0), false);
  assert.equal(isMobileShellLayout(false, 1280), false);
  assert.equal(isMobileShellLayout(false, MOBILE_SHELL_MAX_WIDTH + 1), false);
  assert.equal(isMobileShellLayout(false, MOBILE_SHELL_MAX_WIDTH), true);
  assert.equal(isMobileShellLayout(false, 360), true);
  assert.equal(isMobileShellLayout(true, 900), true);
});

test('mobileTimeRangeLabel renders concise interval text without failing on open entries', () => {
  assert.equal(mobileTimeRangeLabel('09:15', '10:45', false), '09:15 – 10:45');
  assert.equal(mobileTimeRangeLabel('09:15', null, true), '09:15 – w toku');
  assert.equal(mobileTimeRangeLabel('09:15', null, false), '09:15');
});

test('calendar view activates history tab on mobile shell and haptic tick safely no-ops', () => {
  assert.equal(syncTabForView('timer', 'calendar'), 'history');
  assert.equal(syncTabForView('report', 'timer'), 'report');
  assert.doesNotThrow(() => triggerHapticFeedback());
});

test('App renders mobile bottom chrome, sticky mini-bar, quick-start recent list, and History cards', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes('mobile-bottom-nav'));
  assert.ok(app.includes('mobile-sticky-bar'));
  assert.ok(app.includes('mobile-recent-card'));
  assert.ok(app.includes('mobile-entry-card'));
  assert.ok(app.includes('mobile-quick-desc'));
  assert.ok(app.includes('mobile-fav-list'));
  assert.ok(app.includes('mobile-entry-swipe-wrap'));
  assert.ok(app.includes("mobileOpen={isMobileShell && mobileTab === 'report'}"));

  const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
  assert.ok(css.includes('tm-status-pulse'));
  assert.ok(css.includes('tm-sheet-up'));
  assert.ok(css.includes('touch-action: pan-y'));
});

test('classifyHorizontalSwipe triggers resume/delete only on deliberate horizontal drags', () => {
  assert.equal(classifyHorizontalSwipe(72, 10), 'resume');
  assert.equal(classifyHorizontalSwipe(-72, -12), 'delete');
  assert.equal(classifyHorizontalSwipe(40, 0), null);
  assert.equal(classifyHorizontalSwipe(-80, 75), null);
  assert.equal(classifyHorizontalSwipe(Number.NaN, 0), null);
});

test('P4 ergonomics helpers: sheet swipe-down dismiss, active description auto-save, and filter count', () => {
  assert.equal(classifySheetDismiss(64), true);
  assert.equal(classifySheetDismiss(32), false);
  assert.equal(classifySheetDismiss(Number.NaN), false);

  assert.equal(shouldAutoSaveDescription('Nowy opis', 'Stary opis', false, true), true);
  assert.equal(shouldAutoSaveDescription('Stary opis', 'Stary opis', false, true), false);
  assert.equal(shouldAutoSaveDescription('Nowy opis', 'Stary opis', true, true), false);
  assert.equal(shouldAutoSaveDescription('Nowy opis', 'Stary opis', false, false), false);

  assert.equal(countActiveReportFilters({ clientId: null, projectId: null, taskId: null }, false), 0);
  assert.equal(countActiveReportFilters({ clientId: 1, projectId: 2, taskId: null }, true), 3);
});

test('P4 ergonomics wiring: sequential add-next, undo toast, collapsed report/calendar filters, and SVG icons', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const sheet = readFileSync(new URL('../src/MobileEntrySheet.tsx', import.meta.url), 'utf8');
  const report = readFileSync(new URL('../src/Report.tsx', import.meta.url), 'utf8');
  const summary = readFileSync(new URL('../src/ReportSummary.tsx', import.meta.url), 'utf8');
  const search = readFileSync(new URL('../src/HistorySearchBar.tsx', import.meta.url), 'utf8');
  const calendar = readFileSync(new URL('../src/CalendarWeek.tsx', import.meta.url), 'utf8');

  assert.ok(app.includes('mobile-advanced-setup'));
  assert.ok(app.includes('mobile-undo-toast'));
  assert.ok(app.includes('scheduleSwipeDelete'));
  assert.ok(!app.includes('★</button>'));
  assert.ok(sheet.includes('Dodaj i kolejny'));
  assert.ok(sheet.includes('onHandlePointerDown'));
  assert.ok(!sheet.includes('>✕<'));
  assert.ok(report.includes('report-mobile-bar'));
  assert.ok(summary.includes('Dotknij słupek, aby zobaczyć szczegóły.'));
  assert.ok(search.includes('mobile ?'));
  assert.ok(calendar.includes('calendar-filter-toggle'));
});
