import { readThemePreference, THEME_KEY } from './theme.ts';
import type { Theme, ThemePreference } from './theme.ts';
/*
 * Premium phase 5d, owner decision 8 (05.12.2026): the native Windows 11 title bar with Mica behind the sidebar
 * (mockup 08A). The window asks for Mica in tauri.conf.json, but Tauri ignores the result, and Windows 10 and Windows
 * Server draw no Mica. The sidebar turns translucent only once WebView2 itself reports Windows 11; everywhere else the
 * window stays opaque, exactly as before. Content cards and lists never become translucent, so their contrast holds.
 */
type HighEntropy = { platform?: string; platformVersion?: string };
type UAData = { getHighEntropyValues?: (hints: string[]) => Promise<HighEntropy> };

/** Client hints report Windows 11 as platformVersion 13.0.0 or later; Windows 10 is 1–10. */
export function isWindows11(platform: string | undefined, platformVersion: string | undefined): boolean {
  if (platform !== 'Windows' || !platformVersion) return false;
  const major = Number(platformVersion.split('.')[0]);
  return Number.isInteger(major) && major >= 13;
}

export async function startBackdrop(windowLabel: string, root: HTMLElement = document.documentElement) {
  if (windowLabel !== 'main') return;
  try {
    const data = (navigator as Navigator & { userAgentData?: UAData }).userAgentData;
    const values = await data?.getHighEntropyValues?.(['platformVersion']);
    if (values && isWindows11(values.platform, values.platformVersion)) root.dataset.backdrop = 'mica';
  } catch { /* stay opaque */ }
}

/*
 * Review of #130: the title bar and the Mica tint follow the window theme, which Windows takes from the system. With
 * "Jasny" or "Ciemny" chosen in the app, the window gets that theme; "Systemowy" hands it back to Windows (null).
 * Only the main window; a refused call keeps the system colours and changes nothing else.
 */
export const windowThemeFor = (preference: ThemePreference): Theme | null => preference === 'system' ? null : preference;

export function startWindowTheme(windowLabel: string, setTheme: (theme: Theme | null) => Promise<unknown>) {
  if (windowLabel !== 'main') return;
  const sync = () => {
    let preference: ThemePreference = 'system';
    try { preference = readThemePreference(window.localStorage); } catch { /* system */ }
    try { void setTheme(windowThemeFor(preference)).catch(() => {}); } catch { /* keep the system colours */ }
  };
  sync();
  window.addEventListener('tm-theme-change', sync);
  window.addEventListener('storage', event => { if (event.key === THEME_KEY) sync(); });
}
