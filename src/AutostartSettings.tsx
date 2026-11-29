import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useState } from 'react';
import {
  autostartChangeNotice, autostartChecked, autostartMechanismLabel, autostartNeedsWindowsSettings,
  autostartStateLabel, autostartToggleAllowed, type AutostartStatus,
} from './autostartModel';

export type { AutostartStatus } from './autostartModel';

export default function AutostartSettings() {
  const [status, setStatus] = useState<AutostartStatus | null>(null);
  const [pendingValue, setPendingValue] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Every state comes from Windows. Re-read on focus: the user may have changed it in Settings.
  const load = useCallback(async (clearNotice: boolean) => {
    setBusy(true);
    setError('');
    if (clearNotice) setNotice('');
    try {
      setStatus(await invoke<AutostartStatus>('get_autostart'));
      setPendingValue(null);
    } catch (e) {
      setStatus(null);
      setError(`Nie udało się odczytać ustawień autostartu: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void invoke<AutostartStatus>('get_autostart')
      .then(next => {
        if (active) setStatus(next);
      })
      .catch(e => {
        if (active) setError(`Nie udało się odczytać ustawień autostartu: ${String(e)}`);
      });
    // On focus only the state is refreshed; an open error and its retry stay as they are.
    const onFocus = () => {
      void invoke<AutostartStatus>('get_autostart')
        .then(next => { if (active) setStatus(next); })
        .catch(() => { if (active) setStatus(null); });
    };
    window.addEventListener('focus', onFocus);
    return () => { active = false; window.removeEventListener('focus', onFocus); };
  }, [load]);

  async function apply(enabled: boolean) {
    setBusy(true);
    setPendingValue(enabled);
    setError('');
    setNotice('');
    try {
      const next = await invoke<AutostartStatus>('set_autostart', { enabled });
      setStatus(next);
      setPendingValue(null);
      setNotice(autostartChangeNotice(enabled, next));
    } catch (e) {
      setError(`Nie udało się zapisać ustawienia autostartu: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function openWindowsSettings() {
    try {
      await invoke('open_startup_settings');
    } catch (e) {
      setError(`Nie udało się otworzyć Ustawień Windows: ${String(e)}`);
    }
  }

  return (
    <section className="card autostart-settings" aria-label="Autostart Windows">
      <div className="section-top">
        <div>
          <p className="section-kicker">URUCHAMIANIE SYSTEMU</p>
          <h2>Autostart Windows</h2>
        </div>
      </div>
      <p className="muted">
        Opcjonalnie uruchamiaj TrackerMaster po zalogowaniu bieżącego użytkownika Windows. Sam autostart nigdy nie rozpoczyna pomiaru czasu.
      </p>
      {status && (
        <p className="autostart-state" data-state={status.state}>
          Stan: <strong>{autostartStateLabel(status)}</strong> · {autostartMechanismLabel(status)}
        </p>
      )}
      <div className="actions">
        <label>
          <input
            type="checkbox"
            checked={autostartChecked(status)}
            disabled={busy || !autostartToggleAllowed(status)}
            onChange={e => void apply(e.target.checked)}
          />{' '}
          Uruchamiaj TrackerMaster przy logowaniu do Windows
        </label>
        <button type="button" className="secondary autostart-recheck" disabled={busy} onClick={() => void load(true)}>
          Sprawdź ponownie
        </button>
        {autostartNeedsWindowsSettings(status) && (
          <button type="button" className="secondary autostart-open-settings" onClick={() => void openWindowsSettings()}>
            Otwórz Ustawienia Windows
          </button>
        )}
      </div>
      {status?.command && <p className="muted">Polecenie: <code>{status.command}</code></p>}
      {status?.note && <p className="muted">{status.note}</p>}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <div className="alert error" role="alert">
          <span>{error}</span>{' '}
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void (pendingValue === null ? load(true) : apply(pendingValue))}
          >
            Ponów
          </button>
        </div>
      )}
    </section>
  );
}
