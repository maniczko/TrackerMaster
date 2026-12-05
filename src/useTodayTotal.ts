// "Dziś …" for the expanded mini timer (premium P1). The figure is the main window's own: the same read-only report for
// all clients (useAllClientsReport) and the same totals (totalsBaseData + timerTotals + liveTimerTotals), so both windows
// always show the same number. The report is read only while the panel is open; collapsed, the widget reads nothing extra.
import { useMemo } from 'react';
import type { Snapshot } from './App';
import { snapshotSignature, useAllClientsReport } from './useAllClientsReport';
import { liveTimerTotals, timerTotals, totalsBaseData } from './reportDayModel';
import { dateInZone } from './reportTime';
import type { TodayTotal } from './miniTimerModel';

/** `snapshotAt`: when the widget last read the snapshot; the live part runs only while that read is fresh (as in App). */
export function useTodayTotal(data: Snapshot | null, enabled: boolean, now: number, snapshotAt: number, idle: boolean): TodayTotal | null {
  const signature = useMemo(() => (data ? snapshotSignature(data.entries, data.active) : ''), [data]);
  const report = useAllClientsReport(enabled && Boolean(data), signature);
  const catalog = useMemo(() => (data ? { clients: data.clients, projects: data.projects, tasks: data.tasks } : null),
    [data?.clients, data?.projects, data?.tasks]);
  const active = data?.active ?? null;
  const clockActive = active ? { id: active.id, recovered: active.recovered, uncertain: active.uncertain } : null;
  const baseData = useMemo(() => (report.read ? totalsBaseData(report.read.data, clockActive) : null),
    [report.read, clockActive?.id, clockActive?.recovered, clockActive?.uncertain]);
  const day = baseData ? (() => { try { return dateInZone(now, baseData.time_zone); } catch { return ''; } })() : '';
  const base = useMemo(() => {
    if (!baseData || !catalog) return null;
    try { return timerTotals(baseData, catalog, now); } catch { return null; }
  }, [baseData, catalog, day]);
  if (!enabled || !base || !baseData) return null;
  const live = liveTimerTotals(base, baseData, now, clockActive && { ...clockActive, idle }, now - snapshotAt <= 5000);
  return { seconds: live.todaySeconds, needsReview: live.needsReview };
}
