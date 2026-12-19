// Shared attention state (idle prompts + work reminders) for main window and widget (TECH-12 / DEV-39).
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_ATTENTION_SETTINGS, workWindowStatus } from './attentionSchedule';
import type { AttentionSettings } from './attentionSchedule';

export type OpenIdleState = { periodId: number; entryId: number; startedMs: number };
export type CompletedIdlePrompt = { periodId: number; entryId: number; startedMs: number; endedMs: number };
export type NoTimerReminder = { remindedAtMs: number; localDate: string };
export type LongTimerReminder = { entryId: number; startedMs: number; level: number };

export type AttentionStateSnapshot = {
  openIdle: OpenIdleState | null;
  completedIdle: CompletedIdlePrompt | null;
  noTimerReminder: NoTimerReminder | null;
  longTimerReminder: LongTimerReminder | null;
  mutedToday: string | null;
  settingsWarning: string | null;
};

const NO_ERROR: { text: string; atMs: number } = { text: '', atMs: 0 };

const EMPTY_ATTENTION: AttentionStateSnapshot = {
  openIdle: null,
  completedIdle: null,
  noTimerReminder: null,
  longTimerReminder: null,
  mutedToday: null,
  settingsWarning: null,
};

/** Event the backend sends after attention settings or the report zone are saved (attention.rs). */
export const ATTENTION_SETTINGS_CHANGED = 'attention-settings-updated';

/**
 * The zone stored in the app settings, read again on every `attention-settings-updated`, wins in every window, so
 * the main window and the widget switch together when it changes (PR #144 review). `reportZone` (the caller's own
 * report read, or null for the widget) only covers the moment before that first read; nothing is synced without a zone.
 */
export function useAttention(
  loaded: boolean,
  reportZone: string | null,
  now: number,
  onMutated: () => Promise<void>,
) {
  const [state, setState] = useState<AttentionStateSnapshot>(EMPTY_ATTENTION);
  const [settings, setSettings] = useState<AttentionSettings>(DEFAULT_ATTENTION_SETTINGS);
  const [storedZone, setStoredZone] = useState<string | null>(null);
  const zone = storedZone ?? reportZone;
  const [busy, setBusy] = useState(false);
  // When the error was set: every failure is a new event, even with the same text (the widget announces it again).
  // Clearing reuses one constant object, so clearing an already empty error does not re-render.
  const [errorState, setErrorState] = useState(NO_ERROR);
  const error = errorState.text;
  const setError = useCallback((text: string) => setErrorState(text ? { text, atMs: Date.now() } : NO_ERROR), []);

  const refreshState = useCallback(async () => {
    try {
      const next = await invoke<AttentionStateSnapshot>('get_attention_state');
      setState(next);
    } catch {
      // Transient backend poll errors must not blank out current reminders.
    }
  }, []);

  useEffect(() => {
    if (!loaded) return;
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const keep = (stop: () => void) => { if (disposed) stop(); else unlisten.push(stop); };
    // Settings and zone are read again whenever any window saves them (PR #81 review): a window that kept
    // the old ones would sync an old schedule into the single shared work window of the backend.
    const reloadSettings = () => {
      void invoke<{ settings: AttentionSettings; warning: string | null }>('get_attention_settings')
        .then(res => { if (!disposed && res?.settings) setSettings(res.settings); })
        .catch(() => {});
      void invoke<string>('get_attention_zone')
        .then(zone => { if (!disposed && zone) setStoredZone(zone); })
        .catch(() => {});
    };
    void refreshState();
    reloadSettings();
    void listen<AttentionStateSnapshot>('attention-updated', event => {
      if (!disposed) setState(event.payload);
    }).then(keep).catch(() => {});
    void listen(ATTENTION_SETTINGS_CHANGED, () => { if (!disposed) reloadSettings(); }).then(keep).catch(() => {});
    const poll = window.setInterval(() => { void refreshState(); }, 15_000);
    return () => {
      disposed = true;
      unlisten.forEach(stop => stop());
      window.clearInterval(poll);
    };
  }, [loaded, refreshState]);

  const scheduleMinute = Math.floor(now / 60_000);
  useEffect(() => {
    if (!loaded || !zone) return;
    const status = workWindowStatus(settings, now, zone);
    if (!status) return;
    void invoke('sync_attention_work_window', {
      window: {
        timeZone: zone,
        localDate: status.localDate,
        inWorkHours: status.inWorkHours,
      },
    }).catch(() => {});
  }, [loaded, settings, zone, scheduleMinute]);

  async function decideIdle(include: boolean) {
    const prompt = state.completedIdle;
    if (!prompt || busy) return;
    setBusy(true);
    setError('');
    try {
      await invoke('resolve_sleep_period', { entryId: prompt.entryId, periodId: prompt.periodId, include });
      await invoke('dismiss_idle_prompt', { periodId: prompt.periodId });
      await refreshState();
      await onMutated();
    } catch {
      setError('Nie udało się zapisać decyzji dotyczącej bezczynności. Sprawdź listę okresów.');
    } finally {
      setBusy(false);
    }
  }

  async function stopAtIdleStart() {
    const target = state.completedIdle ?? state.openIdle;
    if (!target || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await invoke<AttentionStateSnapshot>('stop_timer_at_idle_start', {
        expectedActiveId: target.entryId,
        periodId: target.periodId,
      });
      setState(next);
      await onMutated();
    } catch {
      setError('Nie udało się zatrzymać pomiaru na początku bezczynności.');
    } finally {
      setBusy(false);
    }
  }

  async function postponeIdle() {
    const prompt = state.completedIdle;
    if (!prompt || busy) return;
    setBusy(true);
    setError('');
    try {
      await invoke('dismiss_idle_prompt', { periodId: prompt.periodId });
      await refreshState();
    } finally {
      setBusy(false);
    }
  }

  async function muteToday() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const status = zone ? workWindowStatus(settings, Date.now(), zone) : null;
      const next = await invoke<AttentionStateSnapshot>('mute_start_reminder_today', {
        localDate: status?.localDate ?? null,
      });
      setState(next);
    } finally {
      setBusy(false);
    }
  }

  async function stopLongTimer() {
    const reminder = state.longTimerReminder;
    if (!reminder || busy) return;
    setBusy(true);
    setError('');
    try {
      await invoke('stop_timer', { expectedActiveId: reminder.entryId });
      await refreshState();
      await onMutated();
    } catch {
      setError('Nie udało się zatrzymać pomiaru (pomiar mógł się już zmienić).');
    } finally {
      setBusy(false);
    }
  }

  async function muteLongTimer() {
    const reminder = state.longTimerReminder;
    if (!reminder || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await invoke<AttentionStateSnapshot>('mute_long_timer', { entryId: reminder.entryId });
      setState(next);
    } finally {
      setBusy(false);
    }
  }

  return {
    state,
    settings,
    /** The zone reminders are computed in (null until the stored one is read). */
    zone,
    setSettings,
    busy,
    error,
    errorAtMs: errorState.atMs,
    refreshState,
    decideIdle,
    stopAtIdleStart,
    postponeIdle,
    muteToday,
    stopLongTimer,
    muteLongTimer,
  };
}

export type AttentionController = ReturnType<typeof useAttention>;
