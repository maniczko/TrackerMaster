// Non-blocking banners for returned idle periods and work reminders (TECH-12 / DEV-39).
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatIdleClock, idlePromptText, longTimerReminderText } from './attentionSchedule';
import type { AttentionController } from './useAttention';
import { ACTION_SETTLE_MS, createActionSettle } from './miniTimerModel';

type Props = {
  attention: AttentionController;
  reportZone: string;
  now: number;
  hasActiveTimer: boolean;
  onStartFocus?: () => void;
  onOpenApp?: () => void;
  compact?: boolean;
};

export default function AttentionBanner({
  attention,
  reportZone,
  now,
  hasActiveTimer,
  onStartFocus,
  onOpenApp,
  compact = false,
}: Props) {
  const { state, busy, error } = attention;
  const prompt = state.completedIdle;
  const noTimer = !hasActiveTimer ? state.noTimerReminder : null;
  const longTimer = !state.openIdle && hasActiveTimer ? state.longTimerReminder : null;
  // Mini timer: a card that just appeared (panel opened from the status line, or a new reminder) ignores clicks
  // for the Start/Stop settle time, so a double click or a held key on "Zdecyduj" cannot hit "Dolicz" underneath.
  const arm = useRef(createActionSettle()).current;
  const [arming, setArming] = useState(compact);
  useLayoutEffect(() => {
    arm.mark(Date.now());
    if (!compact) return;
    setArming(true);
    const timer = window.setTimeout(() => setArming(false), ACTION_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [prompt?.periodId, longTimer?.entryId, Boolean(noTimer), compact]);
  const act = (run: () => void) => () => { if (compact && !arm.allows(Date.now())) return; run(); };
  const waiting = compact && arming ? true : undefined;

  useEffect(() => {
    // In the mini timer Escape only collapses the panel: the question then returns as the status line
    // (postponing a decision is the visible "Później" button, never a side effect of closing).
    if (!prompt || compact) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) {
        void attention.postponeIdle();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prompt?.periodId, busy, compact]);

  if (!error && !prompt && !noTimer && !longTimer) return null;

  return (
    <div className={compact ? 'qp-attention' : 'attention-banners'}>
      {error && (
        <div role="alert" className={compact ? 'qp-status' : 'alert error'} data-tone={compact ? 'error' : undefined}>
          <span>{error}</span>
        </div>
      )}
      {prompt && (
        <section
          role="region"
          aria-label="Powrót po bezczynności"
          tabIndex={compact ? -1 : undefined}
          data-attention-card
          className={compact ? 'qp-attention-card' : 'alert pending attention-card'}
        >
          <p className={compact ? 'qp-attention-text' : undefined}>
            <strong>{idlePromptText(prompt.startedMs, prompt.endedMs, reportZone)}</strong>
          </p>
          <div className={compact ? 'qp-attention-actions' : 'actions'}>
            <button type="button" className={compact ? 'qp-text-button' : 'primary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.decideIdle(true))}>
              Dolicz
            </button>
            <button type="button" className={compact ? 'qp-text-button' : 'secondary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.decideIdle(false))}>
              Odrzuć
            </button>
            {hasActiveTimer && (
              <button
                type="button"
                className={compact ? 'qp-text-button' : 'secondary'}
                disabled={busy}
                aria-disabled={waiting} onClick={act(() => void attention.stopAtIdleStart())}
              >
                Zatrzymaj o {formatIdleClock(prompt.startedMs, reportZone)}
              </button>
            )}
            <button type="button" className={compact ? 'qp-text-button' : 'secondary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.postponeIdle())}>
              Później
            </button>
          </div>
        </section>
      )}
      {noTimer && (
        <section
          role="status"
          aria-label="Przypomnienie o starcie pomiaru"
          tabIndex={compact ? -1 : undefined}
          data-attention-card
          className={compact ? 'qp-attention-card' : 'alert attention-card'}
        >
          <p className={compact ? 'qp-attention-text' : undefined}>
            <strong>Nic nie mierzysz.</strong> Uruchom timer, jeśli pracujesz.
          </p>
          <div className={compact ? 'qp-attention-actions' : 'actions'}>
            {onStartFocus && (
              <button type="button" className={compact ? 'qp-text-button' : 'primary'} disabled={busy} aria-disabled={waiting} onClick={act(onStartFocus)}>
                Start
              </button>
            )}
            <button type="button" className={compact ? 'qp-text-button' : 'secondary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.muteToday())}>
              Wycisz na dziś
            </button>
          </div>
        </section>
      )}
      {longTimer && (
        <section
          role="status"
          aria-label="Przypomnienie o długim pomiarze"
          tabIndex={compact ? -1 : undefined}
          data-attention-card
          className={compact ? 'qp-attention-card' : 'alert attention-card'}
        >
          <p className={compact ? 'qp-attention-text' : undefined}>
            <strong>{longTimerReminderText(longTimer.startedMs, now)}</strong>
          </p>
          <div className={compact ? 'qp-attention-actions' : 'actions'}>
            <button type="button" className={compact ? 'qp-text-button' : 'primary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.stopLongTimer())}>
              Zatrzymaj teraz
            </button>
            <button type="button" className={compact ? 'qp-text-button' : 'secondary'} disabled={busy} aria-disabled={waiting} onClick={act(() => void attention.muteLongTimer())}>
              Działa dalej
            </button>
            {onOpenApp && (
              <button type="button" className={compact ? 'qp-text-button' : 'secondary'} disabled={busy} aria-disabled={waiting} onClick={act(onOpenApp)}>
                Otwórz
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
