/*
 * Helpers for the mobile-first shell (bottom navigation, sticky bar, History cards, haptics).
 */
export type MobileTab = 'timer' | 'history' | 'report' | 'settings';
export type SwipeDirection = 'resume' | 'delete' | null;

export const MOBILE_SHELL_MAX_WIDTH = 640;

export function isMobileShellLayout(isMobileDevice: boolean, viewportWidth: number): boolean {
  return isMobileDevice || (viewportWidth > 0 && viewportWidth <= MOBILE_SHELL_MAX_WIDTH);
}

/**
 * Classifies a completed horizontal swipe gesture on a mobile History card,
 * rejecting diagonal scroll gestures and accidental small drags.
 */
export function classifyHorizontalSwipe(dx: number, dy: number, threshold = 64): SwipeDirection {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.abs(dx) < threshold || Math.abs(dy) > Math.abs(dx) * 0.7) return null;
  return dx > 0 ? 'resume' : 'delete';
}

/**
 * Formats an entry time interval concisely for mobile cards without overflowing narrow viewports.
 */
export function mobileTimeRangeLabel(
  startDisplay: string,
  endDisplay: string | null,
  isRunning: boolean,
): string {
  if (isRunning) return `${startDisplay} – w toku`;
  return endDisplay ? `${startDisplay} – ${endDisplay}` : startDisplay;
}

/**
 * Normalizes tab switches from legacy desktop views (`calendar` lives inside History on phones).
 */
export function syncTabForView(tab: MobileTab, view: 'timer' | 'calendar'): MobileTab {
  if (view === 'calendar') return 'history';
  return tab;
}

/**
 * Returns true when a downward sheet handle drag crossed the dismiss threshold.
 */
export function classifySheetDismiss(dy: number, threshold = 64): boolean {
  return Number.isFinite(dy) && dy >= threshold;
}

/**
 * Determines whether an active-timer description field blur should trigger an auto-save.
 */
export function shouldAutoSaveDescription(
  draft: string,
  committed: string,
  busy: boolean,
  loaded: boolean,
): boolean {
  return loaded && !busy && draft !== committed;
}

/**
 * Counts how many optional report scope/custom filters differ from defaults on mobile.
 */
export function countActiveReportFilters(
  scope: { clientId: number | null; projectId: number | null; taskId: number | null },
  isCustomPeriod: boolean,
): number {
  let count = isCustomPeriod ? 1 : 0;
  if (scope.clientId !== null) count += 1;
  if (scope.projectId !== null) count += 1;
  if (scope.taskId !== null) count += 1;
  return count;
}

/**
 * Subtle tactile feedback on primary Start / Stop / Quick-Start actions when the OS allows it
 * and reduced-motion is not active. Safe no-op in desktop WebView and Node tests.
 */
export function triggerHapticFeedback(durationMs = 12): void {
  try {
    if (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(durationMs);
    }
  } catch {
    // Haptics are best-effort only.
  }
}
