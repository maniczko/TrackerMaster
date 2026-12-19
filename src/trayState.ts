import { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';

/*
 * Notification-area icon state (owner decision 06.12.2026, concept A "Pierścień"): idle, running (accent centre) or
 * attention (amber badge). Attention wins over running: a timer to verify, a sleep or idle period to resolve, an open
 * idle prompt, or data that is not current. The icon only mirrors what the main window shows; it never decides.
 */
export type TrayState = 'idle' | 'running' | 'attention';

export interface TrayInput {
  loaded: boolean;
  active: { recovered?: boolean; uncertain?: boolean } | null;
  pendingPeriods: number;
  idlePrompt: boolean;
}

export function trayState({ loaded, active, pendingPeriods, idlePrompt }: TrayInput): TrayState {
  if (!loaded || active?.recovered || active?.uncertain || pendingPeriods > 0 || idlePrompt) return 'attention';
  return active ? 'running' : 'idle';
}

/** The taskbar theme can change while the app runs; the backend redraws only when the variant changes. */
export const TRAY_REPORT_MS = 15_000;

/** Reports the state after the first successful read, so start-up does not flash "attention" while data loads. */
export function useTrayState(input: TrayInput) {
  const seenData = useRef(false);
  if (input.loaded) seenData.current = true;
  const state = seenData.current ? trayState(input) : null;
  useEffect(() => {
    if (!state) return;
    // The icon is a convenience: a failed update must never disturb the app.
    const report = () => { void invoke('set_tray_state', { state }).catch(() => {}); };
    report();
    const timer = window.setInterval(report, TRAY_REPORT_MS);
    return () => window.clearInterval(timer);
  }, [state]);
}
