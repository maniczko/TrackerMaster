/*
 * TM-03 (audit 06.12.2026): a local trace of interface errors. The last few errors stay in this computer's
 * localStorage only (nothing is sent anywhere) so a blank screen leaves something to diagnose. Pure helpers take the
 * storage as a parameter, so tests run without a browser. Recording never throws: a full or blocked storage only
 * loses the trace, never the interface.
 */
export const ERROR_LOG_KEY = 'trackermaster.errors.v1';
export const ERROR_LOG_LIMIT = 20;
const TEXT_LIMIT = 2000;

export type ErrorRecord = { at: string; source: 'render' | 'error' | 'rejection'; window: string; message: string; stack?: string };
type Store = Pick<Storage, 'getItem' | 'setItem'>;

const clip = (text: string) => text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text;

export function describeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: clip(`${error.name}: ${error.message}`), stack: error.stack ? clip(error.stack) : undefined };
  try { return { message: clip(typeof error === 'string' ? error : JSON.stringify(error) ?? String(error)) }; }
  catch { return { message: clip(String(error)) }; }
}

export function readErrors(store: Store | null | undefined): ErrorRecord[] {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(ERROR_LOG_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is ErrorRecord => !!item && typeof item === 'object' && typeof (item as ErrorRecord).message === 'string') : [];
  } catch { return []; }
}

/** Appends one error and keeps only the newest ERROR_LOG_LIMIT. Returns the record, also when it could not be stored. */
export function recordError(store: Store | null | undefined, source: ErrorRecord['source'], error: unknown, window: string, extra?: string, at = new Date()): ErrorRecord {
  const { message, stack } = describeError(error);
  const record: ErrorRecord = { at: at.toISOString(), source, window, message, stack: extra ? clip(`${stack ?? ''}\n${extra}`.trim()) : stack };
  try { store?.setItem(ERROR_LOG_KEY, JSON.stringify([...readErrors(store), record].slice(-ERROR_LOG_LIMIT))); } catch { /* the trace is optional */ }
  return record;
}

/** Plain text for "Kopiuj szczegóły": what the user may paste into a bug report themselves. */
export const formatErrors = (records: readonly ErrorRecord[]) =>
  records.map(record => `[${record.at}] ${record.window} ${record.source}: ${record.message}${record.stack ? `\n${record.stack}` : ''}`).join('\n\n');

export const isBenignNotice = (message: unknown) => typeof message === 'string' && message.startsWith('ResizeObserver loop');

const browserStore = (): Store | null => { try { return window.localStorage; } catch { return null; } };

/** Records uncaught errors and rejections outside React rendering, which the boundary does not see. */
export function startErrorLog(windowLabel: string) {
  window.addEventListener('error', event => {
    // A browser notice, not a fault; recording it could push real errors out of the short log.
    if (!event.error && isBenignNotice(event.message)) return;
    recordError(browserStore(), 'error', event.error ?? event.message, windowLabel);
  });
  window.addEventListener('unhandledrejection', event => { recordError(browserStore(), 'rejection', event.reason, windowLabel); });
}

export const logRenderError = (error: unknown, windowLabel: string, componentStack?: string | null) =>
  recordError(browserStore(), 'render', error, windowLabel, componentStack ?? undefined);
export const storedErrors = () => readErrors(browserStore());
