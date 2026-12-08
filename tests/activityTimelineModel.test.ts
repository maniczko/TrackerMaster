import test from 'node:test';
import assert from 'node:assert/strict';
import { gapDraftRange, privacyGateSummary } from '../src/activityTimelineModel.ts';

test('PTT-65: Privacy Gate reports fail-closed disabled state and Level A summary', () => {
  assert.match(
    privacyGateSummary({ enabled: false, retentionDays: 30, minGapMinutes: 5 }),
    /Wyłączone/,
  );
  assert.match(
    privacyGateSummary({ enabled: true, retentionDays: 14, minGapMinutes: 10 }),
    /Poziom A aktywny.*14 dni.*10 min/,
  );
});

test('PTT-67 / PTT-69: converts gap draft to manual ISO range without auto-saving', () => {
  const start = Date.parse('2026-12-08T09:00:00.000Z');
  const end = Date.parse('2026-12-08T09:15:00.000Z');
  assert.deepEqual(gapDraftRange({ startedMs: start, endedMs: end, durationSeconds: 900 }), {
    startedAt: '2026-12-08T09:00:00.000Z',
    endedAt: '2026-12-08T09:15:00.000Z',
    minutes: 15,
  });
});
