import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { formatDuration } from './reportCsv';
import { gapDraftRange, privacyGateSummary } from './activityTimelineModel';
import type { ActivityGapDraft, ActivityPrivacySettings, ActivityTimelineDay } from './activityTimelineModel';

type Props = {
  canCreateManual: boolean;
  onApproveGap: (startedAt: string, endedAt: string, description: string) => Promise<void>;
};

export default function ActivityTimelinePanel({ canCreateManual, onApproveGap }: Props) {
  const [settings, setSettings] = useState<ActivityPrivacySettings>({ enabled: false, retentionDays: 30, minGapMinutes: 5 });
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [timeline, setTimeline] = useState<ActivityTimelineDay | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void invoke<ActivityPrivacySettings>('get_activity_privacy_settings')
      .then(setSettings)
      .catch(() => {});
  }, []);

  async function save(next: ActivityPrivacySettings) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await invoke<ActivityPrivacySettings>('save_activity_privacy_settings', {
        enabled: next.enabled,
        retentionDays: next.retentionDays,
        minGapMinutes: next.minGapMinutes,
      });
      setSettings(saved);
      setNotice('Zapisano ustawienia prywatności V2.');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function loadDay() {
    setBusy(true);
    setError('');
    try {
      setTimeline(await invoke<ActivityTimelineDay>('get_activity_timeline_day', { date }));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function approveGap(gap: ActivityGapDraft) {
    const range = gapDraftRange(gap);
    await onApproveGap(range.startedAt, range.endedAt, `Uzupełniono lukę (${range.minutes} min)`);
    await loadDay();
  }

  return (
    <section className="card" aria-label="Oś aktywności i luki (V2, Poziom A)">
      <div className="section-top">
        <div>
          <p className="section-kicker">ASYSTENT V2 · PRYWATNOŚĆ POZIOM A</p>
          <h2>Oś dnia i luki w czasie</h2>
        </div>
      </div>
      <p className="muted">{privacyGateSummary(settings)} Zero tytułów okien, URL, schowka ani chmury.</p>
      <div className="archive-controls">
        <label>
          <input
            type="checkbox"
            checked={settings.enabled}
            disabled={busy}
            onChange={e => void save({ ...settings, enabled: e.target.checked })}
          />{' '}
          Zbieraj lokalnie zdarzenia sesji (Poziom A)
        </label>
      </div>
      <div className="selectors">
        <label>Data osi dnia<input type="date" value={date} disabled={busy} onChange={e => setDate(e.target.value)} /></label>
        <button type="button" className="secondary" disabled={busy} onClick={() => void loadDay()}>Sprawdź oś i luki</button>
      </div>
      {error && <p role="alert" className="alert error">{error}</p>}
      {notice && <p role="status" className="alert success">{notice}</p>}
      {timeline && (
        <div>
          <p className="muted">
            Aktywność Poziomu A: <strong>{formatDuration(timeline.activeSeconds)}</strong> · Wykryte luki:{' '}
            <strong>{formatDuration(timeline.gapSeconds)}</strong>
          </p>
          {timeline.gaps.length === 0 ? (
            <p className="muted">Brak luk spełniających próg {settings.minGapMinutes} min.</p>
          ) : (
            <ul>
              {timeline.gaps.map((gap, index) => {
                const range = gapDraftRange(gap);
                return (
                  <li key={`${gap.startedMs}-${index}`}>
                    <strong>{new Date(gap.startedMs).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })} – {new Date(gap.endedMs).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}</strong>{' '}
                    ({formatDuration(gap.durationSeconds)}){' '}
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy || !canCreateManual}
                      onClick={() => void approveGap(gap)}
                    >
                      Zatwierdź jako wpis
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
