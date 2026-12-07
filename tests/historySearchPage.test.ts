// PR #80 review, B1 (AC3): History search groups only the shown page of results into day pieces. The page shows the
// same rows as grouping the whole result and cutting it, its day headers stay the whole result's totals (equal to the
// report), and grouping reads no entry beyond the page, so its cost does not grow with the number of results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchIndex, matchEntries, SEARCH_PAGE_ENTRIES, searchBase, searchHistoryPage, searchSummary, searchTerms } from '../src/historySearch.ts';
import type { SearchSummary } from '../src/historySearch.ts';
import { historyDays } from '../src/reportDayModel.ts';
import type { CompletedReportEntry } from '../src/reportView.ts';
import type { ReportCatalog } from '../src/reportScope.ts';
import { splitSleepTime } from '../src/sleepTime.ts';
import type { SleepDecision } from '../src/sleepTime.ts';

const ZONE = 'Europe/Warsaw';
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const catalog: ReportCatalog = {
  clients: [{ id: 1, name: 'Kancelaria Żuraw' }, { id: 2, name: 'Studio Łąka' }],
  projects: [{ id: 10, client_id: 1, name: 'Wdrożenie' }, { id: 20, client_id: 2, name: 'Strona www' }],
  tasks: [{ id: 100, project_id: 10, name: 'Spotkanie' }, { id: 200, project_id: 20, name: 'Projekt UI' }],
};
const WORDS = ['spotkanie', 'raport', 'żółć', 'Łódź', 'klient', 'poprawki', 'gęś', 'faktura'];
const DECISIONS: SleepDecision[] = ['pending', 'included', 'excluded', 'auto_included'];

function lcg(seed: number) {
  let state = seed >>> 0;
  return () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) / 4_294_967_296;
}
// Several entries a day (so pages cut days), across midnight and both 2026 DST changes, with every sleep decision.
function history(seed: number, count: number, firstMs = Date.parse('2026-03-20T06:00:00.000Z')): CompletedReportEntry[] {
  const random = lcg(seed);
  const entries: CompletedReportEntry[] = [];
  let cursor = firstMs;
  for (let id = 1; id <= count; id++) {
    const start = cursor + Math.floor(random() * 6) * 15 * 60_000;
    const minutes = random() < 0.1 ? 180 + Math.floor(random() * 300) : 10 + Math.floor(random() * 90);
    const end = start + minutes * 60_000;
    cursor = Math.max(cursor + Math.floor(random() * 5) * 60 * 60_000, end);
    const project = catalog.projects[Math.floor(random() * catalog.projects.length)];
    const description = Array.from({ length: 1 + Math.floor(random() * 3) }, () => WORDS[Math.floor(random() * WORDS.length)]).join(' ');
    const entry: CompletedReportEntry = { id, project_id: Number(project.id), task_id: random() < 0.5 ? null : Number(project.id) * 10,
      started_at: new Date(start).toISOString(), ended_at: new Date(end).toISOString(), duration_seconds: minutes * 60, billable: random() < 0.5, description };
    if (random() < 0.1) {
      const third = Math.floor((end - start) / 3);
      entry.sleep_periods = [{ id, entryId: id, startedMs: start + third, endedMs: start + 2 * third, decision: DECISIONS[Math.floor(random() * DECISIONS.length)] }];
      entry.duration_seconds = Math.floor(splitSleepTime(id, start, end, entry.sleep_periods).workMs / 1000);
    }
    entries.push(entry);
  }
  return entries;
}
const rowKey = (row: { entry: { id: number | string }; date: string; part: string; start: string; end: string; seconds: number | null }) =>
  `${row.entry.id}|${row.date}|${row.part}|${row.start}|${row.end}|${row.seconds}`;

test('a page shows the first entries of the result with the same rows as the whole grouping, and full day totals', () => {
  let pages = 0, cutDays = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const data = { entries: history(seed, 700), active: null, time_zone: ZONE };
    const index = buildSearchIndex(data, catalog);
    for (const [from, through] of [['2026-03-01', '2026-12-31'], ['2026-03-28', '2026-04-15'], ['2026-10-20', '2026-11-05']] as const) {
      const base = searchBase(data, catalog, from, through);
      for (const phrase of ['', 'a', 'zolc', 'lodz raport', 'studio']) {
        const summary = searchSummary(base, matchEntries(index, searchTerms(phrase)));
        const dayTotals = new Map(summary.days.map(day => [day.date, day.seconds]));
        // Before the fix App grouped every result entry; that grouping is the reference for the rows.
        const whole = historyDays(summary.entries, data, catalog, NOW, { range: { from, through }, contributions: base.contributions, dayTotals }) ?? [];
        assert.equal(summary.days.reduce((sum, day) => sum + day.seconds, 0), summary.seconds, `day totals add up to the result total (${seed} ${phrase} ${from})`);
        for (const limit of [1, 7, SEARCH_PAGE_ENTRIES, summary.entries.length + 5]) {
          const page = searchHistoryPage(summary, base, data, catalog, NOW, limit);
          pages++;
          assert.equal(page.totalEntries, summary.entries.length);
          assert.equal(page.shownEntries, Math.min(limit, summary.entries.length));
          const shownIds = new Set(summary.entries.slice(0, limit).map(entry => entry.id));
          const wholeByDay = new Map(whole.map(day => [day.date, day]));
          for (const day of page.days) {
            const reference = wholeByDay.get(day.date);
            assert.ok(reference, `page day ${day.date} exists in the whole grouping`);
            assert.equal(day.seconds, reference.seconds, `day header ${day.date} is the whole result's total`);
            assert.equal(day.seconds, dayTotals.get(day.date) ?? 0);
            assert.equal(day.label, reference.label);
            assert.ok(day.rows.every(row => shownIds.has(Number(row.entry.id))), 'only shown entries have rows');
            // The same rows, in the same order, as the whole grouping restricted to the shown entries.
            assert.deepEqual(day.rows.map(rowKey), reference.rows.filter(row => shownIds.has(Number(row.entry.id))).map(rowKey));
            if (day.rows.length < reference.rows.length) cutDays++;
          }
          // Every shown entry with a piece in the range appears.
          const wholeShown = whole.flatMap(day => day.rows).filter(row => shownIds.has(Number(row.entry.id))).map(rowKey).sort();
          assert.deepEqual(page.days.flatMap(day => day.rows).map(rowKey).sort(), wholeShown);
          if (limit >= summary.entries.length) assert.deepEqual(page.days, whole, 'a page with every entry equals the whole grouping');
        }
      }
    }
  }
  assert.ok(pages >= 200 && cutDays > 0, `coverage: ${pages} pages, ${cutDays} days cut by a page`);
});

test('grouping reads no result entry beyond the page (cost follows the page, not 10 000 results)', () => {
  const data = { entries: history(41, 10_000, Date.parse('2020-01-01T07:00:00.000Z')), active: null, time_zone: ZONE };
  const from = '2020-01-01', through = '2026-12-31';
  const base = searchBase(data, catalog, from, through);
  const summary = searchSummary(base, matchEntries(buildSearchIndex(data, catalog), searchTerms('')));
  assert.equal(summary.entries.length, 10_000);
  // Every result entry records when grouping reads its times.
  const read = new Set<number>();
  const watched = summary.entries.map(entry => new Proxy(entry, {
    get(target, key, receiver) { if (key === 'started_at' || key === 'ended_at') read.add(target.id); return Reflect.get(target, key, receiver); },
  }));
  const page = searchHistoryPage({ ...summary, entries: watched } as SearchSummary, base, data, catalog, NOW, SEARCH_PAGE_ENTRIES);
  assert.equal(page.shownEntries, SEARCH_PAGE_ENTRIES);
  assert.ok(read.size > 0 && read.size <= SEARCH_PAGE_ENTRIES, `grouping read ${read.size} entries`);
  assert.deepEqual([...read].sort((a, b) => a - b), summary.entries.slice(0, SEARCH_PAGE_ENTRIES).map(entry => entry.id).sort((a, b) => a - b));
  const second = searchHistoryPage({ ...summary, entries: watched } as SearchSummary, base, data, catalog, NOW, 2 * SEARCH_PAGE_ENTRIES);
  assert.equal(second.shownEntries, 2 * SEARCH_PAGE_ENTRIES);
  assert.ok(read.size <= 2 * SEARCH_PAGE_ENTRIES);
});

test('a day with thousands of rows keeps every row, newest first, and the report day total (rows pushed, N6)', () => {
  // 3000 one-minute entries on one local day: with a copy per row that is about 4.5 million element copies.
  const start = Date.parse('2026-05-04T04:00:00.000Z');
  const entries: CompletedReportEntry[] = Array.from({ length: 3000 }, (_, i) => ({ id: i + 1, project_id: 10, task_id: null, billable: false, description: '',
    started_at: new Date(start + i * 15_000).toISOString(), ended_at: new Date(start + i * 15_000 + 10_000).toISOString(), duration_seconds: 10 }));
  const data = { entries, active: null, time_zone: ZONE };
  const days = historyDays(entries, data, catalog, NOW) ?? [];
  assert.equal(days.length, 1);
  assert.equal(days[0].rows.length, 3000);
  assert.equal(days[0].seconds, 30_000);
  assert.deepEqual(days[0].rows.map(row => row.entry.id), entries.map(entry => entry.id).reverse(), 'newest first');
});

test('review of #119: the History note never says a midnight entry counts twice, and day totals say they include the running timer', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const glance = readFileSync(new URL('../src/ReportGlance.tsx', import.meta.url), 'utf8');
  assert.ok(!/liczy się w obu dniach/.test(app), 'each day holds only its own seconds (TECH-14 §4.3)');
  assert.ok(app.includes('Wpis przez północ jest w obu dniach, każdy z czasem tego dnia.'));
  assert.ok(app.includes('Suma dnia: wszyscy klienci, z aktywnym pomiarem.'));
  assert.equal(glance.split('z aktywnym pomiarem').length - 1, 2, 'both summary states say the running timer is included');
});
