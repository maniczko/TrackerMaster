import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { normalizeNotionDatabaseId, notionTaskDescription, notionTaskSummary } from './notionModel';
import type { NotionConfigView, NotionSyncResult, NotionTaskRecord } from './notionModel';

type Props = {
  onUseTask: (description: string) => void;
};

export default function NotionSettings({ onUseTask }: Props) {
  const [config, setConfig] = useState<NotionConfigView | null>(null);
  const [databaseId, setDatabaseId] = useState('');
  const [titleProperty, setTitleProperty] = useState('Nazwa');
  const [statusProperty, setStatusProperty] = useState('Status');
  const [token, setToken] = useState('');
  const [tasks, setTasks] = useState<NotionTaskRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    void Promise.all([
      invoke<NotionConfigView>('get_notion_config'),
      invoke<NotionTaskRecord[]>('list_notion_tasks'),
    ])
      .then(([cfg, cached]) => {
        setConfig(cfg);
        setDatabaseId(cfg.databaseId);
        setTitleProperty(cfg.titleProperty || 'Nazwa');
        setStatusProperty(cfg.statusProperty || 'Status');
        setTasks(cached);
      })
      .catch(() => {
        // Preview or offline mock without Notion commands stays silent.
      });
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!normalizeNotionDatabaseId(databaseId)) {
      setError('Podaj poprawny identyfikator lub link do bazy Notion (UUID).');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const saved = await invoke<NotionConfigView>('save_notion_config', {
        databaseId,
        titleProperty,
        statusProperty,
        defaultProjectId: null,
        token: token.trim() || null,
      });
      setConfig(saved);
      setToken('');
      setStatus('Zapisano konfigurację Notion (tylko odczyt).');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function sync() {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const res = await invoke<NotionSyncResult>('sync_notion_tasks');
      setTasks(res.tasks);
      if (res.error) {
        setError(`${res.error} Zachowano lokalną pamięć offline (${res.tasks.length}).`);
      } else {
        setStatus(`Zsynchronizowano: ${res.imported} zadań (zarchiwizowano: ${res.archived}).`);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  const counts = notionTaskSummary(tasks);

  return (
    <section className="card" aria-label="Integracja Notion (V1.2, tylko odczyt)">
      <div className="section-top">
        <div>
          <p className="section-kicker">INTEGRACJA OFFLINE V1.2</p>
          <h2>Zadania z Notion (tylko odczyt)</h2>
        </div>
      </div>
      <p className="muted">Jednokierunkowy import zadań z Notion do lokalnego SQLite. Czas pracy nigdy nie opuszcza komputera.</p>
      <form className="create-form" onSubmit={save}>
        <label>ID lub URL bazy Notion
          <input type="text" value={databaseId} disabled={busy} onChange={e => setDatabaseId(e.target.value)} placeholder="418e1de1-f67a-8194-bb2f-f322c35744fe" />
        </label>
        <div className="selectors">
          <label>Kolumna tytułu<input type="text" value={titleProperty} disabled={busy} onChange={e => setTitleProperty(e.target.value)} /></label>
          <label>Kolumna statusu<input type="text" value={statusProperty} disabled={busy} onChange={e => setStatusProperty(e.target.value)} /></label>
        </div>
        <label>Token integracji Notion {config?.tokenStored ? `(zapisano: ${config.tokenHint})` : '(opcjonalnie przy zmianie)'}
          <input type="password" value={token} disabled={busy} onChange={e => setToken(e.target.value)} placeholder="ntn_..." />
        </label>
        <div className="actions">
          <button type="submit" className="secondary" disabled={busy}>Zapisz konfigurację</button>
          <button type="button" className="secondary" disabled={busy || !config?.databaseId || !config?.tokenStored} onClick={() => void sync()}>Synchronizuj zadania</button>
        </div>
      </form>
      {error && <p role="alert" className="alert error">{error}</p>}
      {status && <p role="status" className="alert success">{status}</p>}
      {tasks.length > 0 && (
        <details>
          <summary>Pamięć offline: {counts.active} aktywnych, {counts.archived} archiwalnych</summary>
          <ul>
            {tasks.filter(t => !t.archived).slice(0, 20).map(task => (
              <li key={task.notionPageId}>
                <strong>{task.title}</strong>{task.status ? ` · ${task.status}` : ''}{' '}
                <button type="button" className="secondary" onClick={() => onUseTask(notionTaskDescription(task))}>Użyj w timerze</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
