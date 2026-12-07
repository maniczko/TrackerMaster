import { Temporal } from '@js-temporal/polyfill';

export const reportPresets = [
  ['today', 'Dzisiaj'],
  ['yesterday', 'Wczoraj'],
  ['week', 'Ten tydzień'],
  ['previousWeek', 'Poprzedni tydzień'],
  ['month', 'Ten miesiąc'],
  ['previousMonth', 'Poprzedni miesiąc'],
] as const;

export type ReportPreset = typeof reportPresets[number][0];

export function reportPresetRange(preset: ReportPreset, instant: number, zone: string) {
  const today = Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(zone).toPlainDate();
  if (preset === 'today' || preset === 'yesterday') {
    const date = today.subtract({ days: preset === 'yesterday' ? 1 : 0 }).toString();
    return { from: date, through: date };
  }
  if (preset === 'week' || preset === 'previousWeek') {
    const monday = today.subtract({ days: today.dayOfWeek - 1 + (preset === 'previousWeek' ? 7 : 0) });
    return { from: monday.toString(), through: monday.add({ days: 6 }).toString() };
  }
  const first = today.with({ day: 1 }).subtract({ months: preset === 'previousMonth' ? 1 : 0 });
  return { from: first.toString(), through: first.add({ months: 1 }).subtract({ days: 1 }).toString() };
}

/*
 * Premium phase 4 (mockup 04-raporty): the range stepper. A whole calendar month steps by months; any other range
 * steps by its own length in days, so a week stays Monday–Sunday and a custom range keeps its length.
 */
export type ReportRange = { from: string; through: string };

const wholeMonth = (range: ReportRange) => {
  const from = Temporal.PlainDate.from(range.from);
  return from.day === 1 && from.add({ months: 1 }).subtract({ days: 1 }).toString() === range.through;
};

export function shiftReportRange(range: ReportRange, direction: -1 | 1): ReportRange {
  const from = Temporal.PlainDate.from(range.from);
  const through = Temporal.PlainDate.from(range.through);
  if (wholeMonth(range)) {
    const first = from.add({ months: direction });
    return { from: first.toString(), through: first.add({ months: 1 }).subtract({ days: 1 }).toString() };
  }
  const days = through.since(from, { largestUnit: 'days' }).days + 1;
  return { from: from.add({ days: direction * days }).toString(), through: through.add({ days: direction * days }).toString() };
}

/** The preset whose range this is right now, if any (stepping back from this week lands on "Poprzedni tydzień"). */
export function presetForRange(range: ReportRange, instant: number, zone: string): ReportPreset | null {
  for (const [kind] of reportPresets) {
    const preset = reportPresetRange(kind, instant, zone);
    if (preset.from === range.from && preset.through === range.through) return kind;
  }
  return null;
}

const monthShort = ['sty', 'lut', 'mar', 'kwi', 'maj', 'cze', 'lip', 'sie', 'wrz', 'paź', 'lis', 'gru'];
const monthLong = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const weekdayShort = ['pon', 'wt', 'śr', 'czw', 'pt', 'sob', 'nd'];

/** Label of the stepper: "sob, 5 gru 2026", "30 lis – 6 gru 2026", "1–7 gru 2026" or "grudzień 2026". */
export function reportRangeLabel(range: ReportRange): string {
  const from = Temporal.PlainDate.from(range.from);
  const through = Temporal.PlainDate.from(range.through);
  const day = (date: Temporal.PlainDate) => `${date.day} ${monthShort[date.month - 1]}`;
  if (from.equals(through)) return `${weekdayShort[from.dayOfWeek - 1]}, ${day(from)} ${from.year}`;
  if (wholeMonth(range)) return `${monthLong[from.month - 1]} ${from.year}`;
  if (from.year !== through.year) return `${day(from)} ${from.year} – ${day(through)} ${through.year}`;
  if (from.month !== through.month) return `${day(from)} – ${day(through)} ${through.year}`;
  return `${from.day}–${day(through)} ${through.year}`;
}
