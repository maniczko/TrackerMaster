// State of the History search (DEV-41b). The phrase and the range live only in this hook's React state: nothing is
// written to localStorage, sessionStorage, the URL or a log (tests/historySearchPrivacy.test.mjs).
//
// The search index and the base (one makeReportView over all entries for the range) are built together from one
// report read, in a timeout after the need appears, so "Liczenie sumy…" is painted first. Until a newer pair is ready,
// the previous pair stays shown when only the read changed: index and base always come from the same read, so the
// result equals the report of that read to the second.
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { buildSearchIndex, matchEntries, MAX_SEARCH_LENGTH, searchBase, searchSummary, searchTerms } from './historySearch';
import type { SearchBase, SearchIndex, SearchSummary } from './historySearch';
import { DEFAULT_SEARCH_RANGE, pageHistoryDays, SEARCH_PAGE_ROWS, searchHistoryDays, searchRange } from './historySearchView';
import type { SearchRangeId } from './historySearchView';
import type { HistoryDay } from './reportDayModel';
import type { ReportCatalog } from './reportScope';
import type { AllClientsReport } from './useAllClientsReport';

type Read = NonNullable<AllClientsReport['read']>;
type SearchEntry = SearchIndex['entries'][number];
type Prepared = { read: Read; catalog: ReportCatalog; from: string; through: string } & ({ index: SearchIndex; base: SearchBase; error: null } | { index?: undefined; base?: undefined; error: string });

export type HistorySearchStatus = 'off' | 'waiting' | 'unavailable' | 'computing' | 'error' | 'ready';
export type HistorySearch = {
  phrase: string; setPhrase(value: string): void;
  rangeId: SearchRangeId; setRangeId(value: SearchRangeId): void;
  setFocused(value: boolean): void;
  /** True while a phrase is typed: History shows the result instead of the latest entries. */
  active: boolean;
  status: HistorySearchStatus;
  error: string;
  range: { from: string; through: string } | null;
  summary: SearchSummary | null;
  /** Id of the running timer when the report counts it (its row shows "trwa"), else null. */
  runningId: number | null;
  days: HistoryDay<SearchEntry>[];
  shownRows: number; totalRows: number; showMore(): void;
  zone: string;
};

/** Same catalog object while its content is the same (the snapshot is read every 2.5 s with new arrays). */
function useStableCatalog(catalog: ReportCatalog): ReportCatalog {
  const kept = useRef<{ key: string; value: ReportCatalog } | null>(null);
  const key = JSON.stringify([catalog.clients, catalog.projects, catalog.tasks]);
  if (!kept.current || kept.current.key !== key) kept.current = { key, value: catalog };
  return kept.current.value;
}

export function useHistorySearch(report: AllClientsReport, catalogInput: ReportCatalog): HistorySearch {
  const [phrase, setPhraseState] = useState('');
  const [rangeId, setRangeIdState] = useState<SearchRangeId>(DEFAULT_SEARCH_RANGE);
  const [focused, setFocused] = useState(false);
  const [limit, setLimit] = useState(SEARCH_PAGE_ROWS);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const catalog = useStableCatalog(catalogInput);
  const read = report.read;
  const deferred = useDeferredValue(phrase);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);
  const active = phrase.trim() !== '';
  const zone = read?.data.time_zone ?? '';
  const range = useMemo(() => {
    if (!read) return null;
    try { return searchRange(rangeId, read.data.active ? [...read.data.entries, read.data.active] : read.data.entries, read.at, read.data.time_zone); }
    catch { return null; }
  }, [read, rangeId]);
  const needed = (active || focused) && !!read;
  const current = !!prepared && !!read && !!range && prepared.read === read && prepared.catalog === catalog && prepared.from === range.from && prepared.through === range.through;

  useEffect(() => {
    if (!needed || !read || current) return;
    const from = range?.from ?? '', through = range?.through ?? '';
    const timer = window.setTimeout(() => {
      if (!range) { setPrepared({ read, catalog, from, through, error: 'Nieprawidłowa strefa czasowa raportu.' }); return; }
      try {
        setPrepared({ read, catalog, from, through, index: buildSearchIndex(read.data, catalog), base: searchBase(read.data, catalog, from, through), error: null });
      } catch (problem) {
        setPrepared({ read, catalog, from, through, error: problem instanceof Error ? problem.message : 'Nie udało się policzyć sumy.' });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [needed, read, catalog, range?.from, range?.through, current]);

  // A previous pair stays usable while a newer read is prepared, but never for another range.
  const usable = prepared && range && prepared.from === range.from && prepared.through === range.through ? prepared : null;
  const summary = useMemo(() => usable?.base && terms.length ? searchSummary(usable.base, matchEntries(usable.index, terms)) : null, [usable, terms]);
  const days = useMemo(() => {
    if (!usable?.base || !summary) return [];
    try { return searchHistoryDays(usable.base, summary, usable.read.data.time_zone, usable.read.at); } catch { return []; }
  }, [usable, summary]);
  const page = useMemo(() => pageHistoryDays(days, limit), [days, limit]);

  const status: HistorySearchStatus = !active ? 'off'
    : !read ? (report.failed ? 'unavailable' : 'waiting')
    : usable?.error ? 'error'
    : summary ? 'ready' : 'computing';
  return {
    phrase,
    setPhrase: value => { setPhraseState(value.slice(0, MAX_SEARCH_LENGTH)); setLimit(SEARCH_PAGE_ROWS); },
    rangeId,
    setRangeId: value => { setRangeIdState(value); setLimit(SEARCH_PAGE_ROWS); },
    setFocused,
    active, status, error: usable?.error ?? '', range: usable ? { from: usable.from, through: usable.through } : range, summary,
    runningId: usable?.base ? usable.base.runningId : null,
    days: page.days, shownRows: page.shown, totalRows: page.total, showMore: () => setLimit(value => value + SEARCH_PAGE_ROWS),
    zone,
  };
}
