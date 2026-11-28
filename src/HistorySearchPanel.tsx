// History search controls and result (PTT-63 / DEV-41b). Rows are drawn by the History card itself (renderRow), so
// a found entry has the same columns and operations as in the latest-entries list. The phrase is never stored.
import type { ReactNode, RefObject } from 'react';
import { MAX_SEARCH_LENGTH } from './historySearch';
import { searchEscape } from './historySearchKeys';
import { clockDuration, entryCount, isSearchRange, SEARCH_PAGE_ROWS, searchRanges, searchResultText } from './historySearchView';
import type { HistoryDay, HistoryRow } from './reportDayModel';
import type { HistorySearch } from './useHistorySearch';

type Row = HistorySearch['days'][number]['rows'][number];

const dateText = (date: string) => {
  const [year, month, day] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(year, month - 1, day));
};

export function HistorySearchField({ search, input, disabled }: { search: HistorySearch; input: RefObject<HTMLInputElement>; disabled: boolean }) {
  return <div className="history-search" role="search" aria-label="Wyszukiwanie w historii">
    <label className="history-search-field"><span>Szukaj w historii</span>
      <span className="history-search-input">
        <input ref={input} id="history-search" type="search" value={search.phrase} maxLength={MAX_SEARCH_LENGTH} autoComplete="off" spellCheck={false}
          placeholder="Opis, klient, projekt lub zadanie" disabled={disabled} aria-describedby="history-search-help"
          onFocus={() => search.setFocused(true)} onBlur={() => search.setFocused(false)}
          onChange={event => search.setPhrase(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') { event.preventDefault(); return; }
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault(); event.stopPropagation();
            if (searchEscape(search.phrase) === 'clear') search.setPhrase('');
            else event.currentTarget.blur();
          }} />
        {search.phrase && <button type="button" className="history-search-clear" aria-label="Wyczyść wyszukiwanie"
          onClick={() => { search.setPhrase(''); input.current?.focus(); }}>×</button>}
      </span>
    </label>
    <label className="history-search-range"><span>Okres</span>
      <select value={search.rangeId} disabled={disabled} onChange={event => { if (isSearchRange(event.target.value)) search.setRangeId(event.target.value); }}>
        {searchRanges.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    <p id="history-search-help" className="helper history-search-help">Bez rozróżniania wielkości liter i polskich znaków. <kbd>Ctrl</kbd> + <kbd>F</kbd> przechodzi do pola, <kbd>Esc</kbd> czyści frazę.</p>
  </div>;
}

export function HistorySearchResult({ search, onClear, renderRow, head }: {
  search: HistorySearch; onClear(): void; head: ReactNode;
  renderRow(row: Row, running: boolean): ReactNode;
}) {
  const { summary, status } = search;
  const text = summary ? searchResultText(summary) : null;
  const rangeText = search.range ? (search.range.from === search.range.through ? dateText(search.range.from) : `${dateText(search.range.from)} – ${dateText(search.range.through)}`) : '';
  return <div className="history-search-result">
    <div className="history-search-summary" role="status" aria-live="polite" aria-atomic="true">
      {status === 'waiting' && <p>Wyszukiwanie będzie dostępne po odczytaniu danych.</p>}
      {status === 'unavailable' && <p>Nie udało się odczytać danych do wyszukiwania. Spróbuj ponownie po odświeżeniu danych.</p>}
      {status === 'computing' && <p>Liczenie sumy…</p>}
      {status === 'error' && <p className="alert error">Nie można policzyć sumy wyniku: {search.error}</p>}
      {status === 'ready' && text && <><p className="history-search-total"><strong>{text.line}</strong>{rangeText && <span> · {rangeText}</span>}</p>
        {text.notes.length > 0 && <p className="helper">{text.notes.join(' · ')}</p>}</>}
    </div>
    {status === 'ready' && summary && summary.entries.length === 0 && <div className="empty history-search-empty">
      <div className="empty-icon" aria-hidden="true">⌕</div>
      <strong>Brak wpisów pasujących do „{search.phrase.trim()}” w wybranym okresie</strong>
      <p>Sprawdź pisownię albo wybierz dłuższy okres.</p>
      <button type="button" className="secondary" onClick={onClear}>Wyczyść wyszukiwanie</button>
    </div>}
    {status === 'ready' && summary && summary.entries.length > 0 && <>
      <p className="helper history-zone">Dni w strefie raportu ({search.zone}). Suma dnia: tylko znalezione wpisy, jak w raporcie tych wpisów; wpis przez północ jest w obu dniach.</p>
      <div className="table-wrap history-table"><table>{head}
        {search.days.map((day: HistoryDay<Row['entry']>) => <tbody key={day.date} aria-label={`${day.label}: ${clockDuration(day.seconds)}`}>
          <tr className="history-day"><th scope="rowgroup" colSpan={5}><span>{day.label}</span><span className="history-day-total">{clockDuration(day.seconds)}</span></th></tr>
          {day.rows.map((row: HistoryRow<Row['entry']>) => renderRow(row, row.entry.id === search.runningId))}
        </tbody>)}
      </table></div>
      {search.shownRows < search.totalRows && <div className="actions history-search-more">
        <button type="button" className="secondary" onClick={search.showMore}>Pokaż kolejne {Math.min(SEARCH_PAGE_ROWS, search.totalRows - search.shownRows)}</button>
        <span className="helper">Pokazano {search.shownRows} z {search.totalRows} wierszy · suma obejmuje {entryCount(summary.entries.length)}</span>
      </div>}
    </>}
  </div>;
}
