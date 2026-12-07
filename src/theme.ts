/*
 * Premium phase 5 (mockup 06-ciemny): light and dark theme. The choice is a display preference of this computer
 * (localStorage, like the report filter), never time data. "system" follows the Windows app mode
 * (prefers-color-scheme) and changes with it while the app runs. Both windows (main and mini timer) read the same
 * key, and a change in one reaches the other through the storage event.
 */
export type ThemePreference = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_KEY = 'trackermaster.theme';
export const themeChoices: readonly [ThemePreference, string][] = [['system', 'Systemowy'], ['light', 'Jasny'], ['dark', 'Ciemny']];

export function parseThemePreference(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function readThemePreference(storage: Pick<Storage, 'getItem'> | null | undefined): ThemePreference {
  try { return parseThemePreference(storage?.getItem(THEME_KEY)); } catch { return 'system'; }
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): Theme {
  return preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
}

/** Sets data-theme on <html>; the dark tokens in app.css apply to `:root[data-theme='dark']`. */
export function applyTheme(root: { dataset: DOMStringMap }, theme: Theme): void {
  root.dataset.theme = theme;
}

const darkQuery = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const storage = () => { try { return window.localStorage; } catch { return null; } };

/** Applies the saved choice now (before the first paint) and keeps it current; returns a function that stops. */
export function startTheme(): () => void {
  const query = darkQuery();
  const update = () => applyTheme(document.documentElement, resolveTheme(readThemePreference(storage()), Boolean(query?.matches)));
  update();
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === THEME_KEY) update(); };
  query?.addEventListener('change', update);
  window.addEventListener('storage', onStorage);
  window.addEventListener('tm-theme-change', update);
  return () => { query?.removeEventListener('change', update); window.removeEventListener('storage', onStorage); window.removeEventListener('tm-theme-change', update); };
}

/** Saves the choice; returns false when it cannot be saved (it still applies for this session). */
export function saveThemePreference(preference: ThemePreference): boolean {
  let saved = true;
  try { window.localStorage.setItem(THEME_KEY, preference); } catch { saved = false; }
  window.dispatchEvent(new Event('tm-theme-change'));
  if (!saved) applyTheme(document.documentElement, resolveTheme(preference, Boolean(darkQuery()?.matches)));
  return saved;
}
