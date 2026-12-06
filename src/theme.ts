/*
 * Light and dark theme preference (Quiet Precision Light / Dark).
 * Stored only in localStorage as a display preference for this device.
 */
export type ThemePreference = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_KEY = 'trackermaster.theme';
export const themeChoices: readonly [ThemePreference, string][] = [
  ['system', 'Systemowy'],
  ['light', 'Jasny'],
  ['dark', 'Ciemny'],
];

export function parseThemePreference(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function readThemePreference(storage: Pick<Storage, 'getItem'> | null | undefined): ThemePreference {
  try {
    return parseThemePreference(storage?.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): Theme {
  return preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
}

/** Sets data-theme on <html>; the dark tokens in app.css apply to `:root[data-theme='dark']`. */
export function applyTheme(root: { dataset: DOMStringMap }, theme: Theme): void {
  root.dataset.theme = theme;
}

const THEME_META_COLOR: Record<Theme, string> = {
  light: '#f6f7f4',
  dark: '#0f1a1e',
};

const darkQuery = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
const storage = () => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

function syncThemeMeta(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLOR[theme]);
}

/** Applies the saved choice now (before first paint) and tracks OS changes; returns cleanup. */
export function startTheme(): () => void {
  const query = darkQuery();
  const update = () => {
    const resolved = resolveTheme(readThemePreference(storage()), Boolean(query?.matches));
    applyTheme(document.documentElement, resolved);
    syncThemeMeta(resolved);
  };
  update();
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_KEY) update();
  };
  query?.addEventListener('change', update);
  window.addEventListener('storage', onStorage);
  window.addEventListener('tm-theme-change', update);
  return () => {
    query?.removeEventListener('change', update);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('tm-theme-change', update);
  };
}

/** Saves the display choice; returns false when localStorage is unavailable. */
export function saveThemePreference(preference: ThemePreference): boolean {
  let saved = true;
  try {
    window.localStorage.setItem(THEME_KEY, preference);
  } catch {
    saved = false;
  }
  window.dispatchEvent(new Event('tm-theme-change'));
  if (!saved) {
    const resolved = resolveTheme(preference, Boolean(darkQuery()?.matches));
    applyTheme(document.documentElement, resolved);
    syncThemeMeta(resolved);
  }
  return saved;
}
