// PR #80 review, B1 (AC3): cost per keystroke of the History search in App, before and after the fix.
// Usage: node docs/tech14/bench-history-page.mjs
// Before: matchEntries + searchSummary + historyDays over ALL results + paginateHistoryDays (App at cabb5f4).
// After:  matchEntries + searchSummary (count and total) + searchHistoryPage (one page of 100 entries).
// Warm base (TECH-15 cache filled by a first searchBase), 10 000 synthetic entries (searchBench.mjs), median / p95 in ms.
import { FIRST_DAY, measure, synthesize, TODAY } from './searchBench.mjs';
import { buildSearchIndex, matchEntries, paginateHistoryDays, SEARCH_PAGE_ENTRIES, searchBase, searchHistoryPage, searchSummary, searchTerms } from '../../src/historySearch.ts';
import { historyDays } from '../../src/reportDayModel.ts';

const NOW = Date.parse(`${TODAY}T12:00:00.000Z`);
const { catalog, data } = synthesize(10_000);
const index = buildSearchIndex(data, catalog);
const started = performance.now();
searchBase(data, catalog, FIRST_DAY, TODAY);
const coldBase = performance.now() - started;
const base = measure(() => searchBase(data, catalog, FIRST_DAY, TODAY), { warmup: 1, runs: 5 });
console.log(`searchBase, cała historia: 1. wywołanie ${coldBase.toFixed(0)} ms, kolejne ${base.median.toFixed(1)} / ${base.p95.toFixed(1)} ms.`);
const fmt = timing => `${timing.median.toFixed(1)} / ${timing.p95.toFixed(1)}`;
console.log('\n| Fraza | Wyniki | Licznik i suma | Przed: + `historyDays` wszystkich wyników | Po: + strona 100 wpisów |');
console.log('|---|---:|---:|---:|---:|');
for (const phrase of ['s', 'r', 'k', 'a', '', 'sp', 'studio lak', 'spotkanie', 'zolc']) {
  const terms = searchTerms(phrase);
  const count = measure(() => searchSummary(base.value, matchEntries(index, terms)), { warmup: 2, runs: 9 });
  const before = measure(() => {
    const summary = searchSummary(base.value, matchEntries(index, terms));
    const days = historyDays(summary.entries, data, catalog, NOW, { range: { from: FIRST_DAY, through: TODAY }, contributions: base.value.contributions,
      dayTotals: new Map(summary.days.map(day => [day.date, day.seconds])) }) ?? [];
    return paginateHistoryDays(days, 100);
  }, { warmup: 1, runs: 5 });
  const after = measure(() => searchHistoryPage(searchSummary(base.value, matchEntries(index, terms)), base.value, data, catalog, NOW, SEARCH_PAGE_ENTRIES), { warmup: 2, runs: 9 });
  console.log(`| ${phrase ? `\`${phrase}\`` : '(bez frazy)'} | ${count.value.entries.length} | ${fmt(count)} | ${fmt(before)} | ${fmt(after)} |`);
}
