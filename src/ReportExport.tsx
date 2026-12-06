import { invoke } from '@tauri-apps/api/core';
import { useState } from 'react';
import { saveExportCrossPlatform } from './binaryTransfer';
import { exportCsv, formatDuration, localTimestamp, makeClientExportRows, sameExportRows, spreadsheetText } from './reportCsv';
import type { ExportEntry, ExportRow } from './reportCsv';
import { exportXlsx } from './reportXlsx';
import type { ReportScope } from './reportScope';

type ExportData = { client_id: number; client: string; time_zone: string; entries: ExportEntry[] };
type Preview = { key: string; client: string; from: string; through: string; zone: string; rows: ExportRow[]; csv: string; total: number };

type Props = {
  scope: ReportScope;
  from: string;
  through: string;
  zone: string;
  expectedRows: readonly ExportRow[];
  incomplete: boolean;
  clientLabel?: string;
  clientName?: string;
};

export default function ReportExport({ scope, from, through, zone, expectedRows, incomplete, clientLabel, clientName }: Props) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const key = JSON.stringify([scope, from, through, zone, clientLabel, clientName]);
  const current = preview?.key === key && !incomplete && sameExportRows(preview.rows, expectedRows) ? preview : null;

  async function prepare() {
    setBusy(true); setError(''); setNotice(''); setPreview(null);
    try {
      const data = await invoke<ExportData>('get_client_export_data', { scope });
      if (data.client_id !== scope.clientId || data.time_zone !== zone) throw new Error('Klient lub strefa raportu uległy zmianie. Odśwież raport i przygotuj podgląd ponownie.');
      if (data.client !== clientName) throw new Error('Nazwa klienta uległa zmianie. Odśwież dane i przygotuj podgląd ponownie.');
      const rows = makeClientExportRows(data.entries, data.client, from, through, zone);
      if (!sameExportRows(rows, expectedRows)) throw new Error('Dane zmieniły się od wyświetlenia raportu. Przygotuj podgląd ponownie po odświeżeniu.');
      setPreview({ key, client: data.client, from, through, zone, rows, csv: exportCsv(rows, zone), total: rows.reduce((sum, row) => sum + row.contribution, 0) });
    } catch (e) { setError(`Nie udało się przygotować eksportu: ${String(e)}`); }
    finally { setBusy(false); }
  }

  async function downloadCsv() {
    if (!current || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const bytes = new TextEncoder().encode(current.csv);
      const savedNotice = await saveExportCrossPlatform(
        bytes,
        'text/csv',
        `TrackerMaster-${current.from}-${current.through}.csv`,
      );
      if (savedNotice) setNotice(savedNotice);
    } catch (e) { setError(`Nie udało się zapisać pliku CSV: ${String(e)}`); }
    finally { setBusy(false); }
  }

  async function downloadXlsx() {
    if (!current || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const bytes = exportXlsx(current.rows, {
        client: current.client,
        from: current.from,
        through: current.through,
        zone: current.zone,
      });
      const savedNotice = await saveExportCrossPlatform(
        new Uint8Array(bytes),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        `TrackerMaster-${current.from}-${current.through}.xlsx`,
      );
      if (savedNotice) setNotice(savedNotice);
    } catch (e) { setError(`Nie udało się zapisać pliku XLSX: ${String(e)}`); }
    finally { setBusy(false); }
  }

  function cancelPreview() {
    setPreview(null);
    setError('');
    setNotice('');
  }

  return <section className="report-export" aria-label="Eksport CSV">
    <h3>Eksport CSV i XLSX klienta</h3>
    <p className="muted">Wybierz jednego klienta i zakres raportu, a następnie sprawdź podgląd. Plik obejmuje zakończone wpisy z rozstrzygniętymi przerwami.</p>
    <div className="report-row-actions">
      <button type="button" className="secondary report-button" disabled={scope.clientId === null || !zone || incomplete || busy} onClick={() => void prepare()}>{busy ? 'Przygotowywanie…' : 'Przygotuj podgląd CSV'}</button>
      <button type="button" className="secondary report-button" disabled={scope.clientId === null || !zone || incomplete || busy} onClick={() => void prepare()}>{busy ? 'Przygotowywanie…' : 'Przygotuj podgląd XLSX'}</button>
    </div>
    {error && <div role="alert" className="alert error">{error}</div>}
    {notice && <div role="status" className="alert success">{notice}</div>}
    {incomplete && <p className="muted">Przygotowanie eksportu będzie możliwe po poprawieniu danych raportu.</p>}
    {preview && !current && <p role="status">Dane w raporcie się zmieniły. Przygotuj nowy podgląd przed pobraniem.</p>}
    {current && <div className="export-preview">
      <p>Klient: <strong>{clientLabel?.endsWith(current.client) ? clientLabel.slice(0, clientLabel.length - current.client.length) : ''}{spreadsheetText(current.client)}</strong> · {current.from} — {current.through} · {current.zone}</p>
      <p>Liczba wpisów: <strong>{current.rows.length}</strong> · Czas w okresie: <strong>{formatDuration(current.total)}</strong></p>
      <div role="note" className="alert warning"><strong>Uwaga prywatności:</strong> plik eksportu (CSV/XLSX) może zawierać dane klienta i nie jest szyfrowany. Udostępniaj go wyłącznie zaufanym odbiorcom.</div>
      <p className="muted">Podgląd i pobrany plik (CSV albo XLSX) zawierają te same zakończone wpisy. Tekst podobny do formuły otrzyma apostrof ochronny.</p>
      {current.rows.length === 0 && <p className="muted">Brak zakończonych, rozstrzygniętych wpisów spełniających filtry.</p>}
      {current.rows.length > 0 && <div className="table-wrap"><table><thead><tr><th>ID</th><th>Projekt</th><th>Zadanie</th><th>Opis</th><th>Początek</th><th>Koniec</th><th>Rozliczalny</th><th>Cały wpis</th><th>W okresie</th></tr></thead><tbody>{current.rows.map(({ source, contribution }) => <tr key={source.id}><td data-label="ID">{source.id}</td><td data-label="Projekt">{spreadsheetText(source.project)}</td><td data-label="Zadanie">{spreadsheetText(source.task)}</td><td data-label="Opis">{spreadsheetText(source.description)}</td><td data-label="Początek">{localTimestamp(source.started_at, current.zone)}</td><td data-label="Koniec">{localTimestamp(source.ended_at, current.zone)}</td><td data-label="Rozliczalny">{source.billable ? 'Tak' : 'Nie'}</td><td data-label="Cały wpis">{formatDuration(source.duration_seconds)} ({source.duration_seconds} s)</td><td data-label="W okresie">{formatDuration(contribution)} ({contribution} s)</td></tr>)}</tbody></table></div>}
      <div className="report-row-actions">
        <button type="button" className="secondary report-button" disabled={busy} onClick={() => void downloadCsv()}>Potwierdź i pobierz CSV</button>
        <button type="button" className="secondary report-button" disabled={busy} onClick={() => void downloadXlsx()}>Potwierdź i pobierz XLSX</button>
        <button type="button" className="secondary report-button" disabled={busy} onClick={cancelPreview}>Anuluj podgląd</button>
      </div>
    </div>}
  </section>;
}
