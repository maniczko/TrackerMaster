// "Dziś …" for the expanded mini timer (premium P1). Computed exactly as in the main window: the same read-only report
// for all clients (useAllClientsReport) and the same totals (totalsBaseData + timerTotals + liveTimerTotals). Each window
// has its own read, so the two can differ for a moment until both read again (a data change seen in the snapshot, focus,
// or 60 s). The report is read only while the panel is open; collapsed, the widget reads nothing extra.
import { useMemo } from 'react';
import type { Snapshot } from './App';
import { snapshotSignature, useAllClientsReport } from './useAllClientsReport';
import { liveTimerTotals, timerTotals, totalsBaseData } from './reportDayModel';
import { dateInZone } from './reportTime';
import type { TodayTotal } from './miniTimerModel';

/**
 * `snapshotAt`: when the widget last read the snapshot; the live part runs only while that read is fresh (as in App).
 * `zone`: the reporting zone of the read (null before it), so the start time is shown in the same zone as the total.
 */
export function useTodayTotal(data: Snapshot | null, enabled: boolean, now: number, snapshotAt: number, idle: boolean): { total: TodayTotal | null; zone: string | null } {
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
  const zone = enabled && report.read ? report.read.data.time_zone : null;
  if (!enabled || !base || !baseData) return { total: null, zone };
  const live = liveTimerTotals(base, baseData, now, clockActive && { ...clockActive, idle }, now - snapshotAt <= 5000);
  return { total: { seconds: live.todaySeconds, needsReview: live.needsReview }, zone };
}
