// V1.1: pure keyboard shortcut guards, resolvers and catalog (no DOM dependency in Node tests).

export type ShortcutTargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
  dataset?: Record<string, string | undefined>;
};

export type ShortcutKeyEventLike = {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
  getModifierState?: (keyArg: string) => boolean;
};

export type AppShortcutAction =
  | 'view-timer'
  | 'view-calendar'
  | 'view-reports'
  | 'view-projects'
  | 'view-settings'
  | 'toggle-timer'
  | 'focus-project-picker'
  | 'open-widget'
  | 'toggle-help';

export type CalendarModeChoice = 'day' | 'five' | 'week' | 'month';

export type CalendarShortcutAction =
  | 'mode-day'
  | 'mode-five'
  | 'mode-week'
  | 'mode-month'
  | 'new-entry'
  | 'go-today'
  | 'prev-range'
  | 'next-range'
  | 'zoom-in'
  | 'zoom-out'
  | 'resume-block'
  | 'duplicate-block'
  | 'delete-block';

export type ShortcutItem = {
  keys: readonly string[];
  label: string;
};

export type ShortcutGroup = {
  title: string;
  items: readonly ShortcutItem[];
};

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"], [role="spinbutton"], [role="listbox"], [role="menu"]';

/** True when the event targets an input/select/editable widget where single-key shortcuts must never fire. */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as ShortcutTargetLike;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function' && el.closest(EDITABLE_SELECTOR)) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** Windows Polish Programmers AltGr sends Ctrl+Alt or AltGraph; never hijack those keystrokes. */
export function isAltGraph(event: Pick<ShortcutKeyEventLike, 'ctrlKey' | 'altKey' | 'getModifierState'>): boolean {
  if (event.ctrlKey && event.altKey) return true;
  return Boolean(event.getModifierState?.('AltGraph'));
}

function normalizedCode(event: Pick<ShortcutKeyEventLike, 'key' | 'code'>): string {
  if (event.code) return event.code;
  if (event.key.length === 1) {
    if (event.key >= '0' && event.key <= '9') return `Digit${event.key}`;
    const upper = event.key.toUpperCase();
    if (upper >= 'A' && upper <= 'Z') return `Key${upper}`;
  }
  return event.key;
}

const APP_ALT_SHORTCUTS: Record<string, AppShortcutAction> = {
  Digit1: 'view-timer',
  Digit2: 'view-calendar',
  Digit3: 'view-reports',
  Digit4: 'view-projects',
  Digit5: 'view-settings',
  KeyS: 'toggle-timer',
  KeyP: 'focus-project-picker',
  KeyW: 'open-widget',
};

/** Resolve application-wide keyboard shortcuts (`Alt+1..5/S/P/W` and `?` cheat-sheet toggle). */
export function resolveAppShortcut(
  event: ShortcutKeyEventLike,
  ctx: { modalOpen: boolean; helpOpen: boolean; canNavigate: boolean },
): AppShortcutAction | null {
  if (event.defaultPrevented || event.isComposing || event.repeat || isAltGraph(event)) return null;

  if (event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (!ctx.helpOpen && (ctx.modalOpen || isEditableTarget(event.target))) return null;
    return 'toggle-help';
  }

  if (ctx.modalOpen || ctx.helpOpen) return null;
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;

  const action = APP_ALT_SHORTCUTS[normalizedCode(event)];
  if (!action) return null;
  if (!ctx.canNavigate && action.startsWith('view-')) return null;
  return action;
}

/** Resolve calendar-scoped keyboard shortcuts without colliding with typing, AltGr, modals or month grid arrows. */
export function resolveCalendarShortcut(
  event: ShortcutKeyEventLike,
  ctx: { overlayOpen: boolean; mode: CalendarModeChoice; hasFocusedBlock: boolean },
): CalendarShortcutAction | null {
  if (event.defaultPrevented || event.isComposing || event.repeat) return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  if (ctx.overlayOpen || isEditableTarget(event.target)) return null;

  const code = normalizedCode(event);
  if (event.key === '+' || (event.key === '=' && !event.shiftKey)) {
    return ctx.mode === 'month' ? null : 'zoom-in';
  }
  if (event.shiftKey) return null;

  switch (code) {
    case 'Digit1': return 'mode-day';
    case 'Digit2': return 'mode-five';
    case 'Digit3': return 'mode-week';
    case 'Digit4': return 'mode-month';
    default: break;
  }

  switch (event.key.toLowerCase()) {
    case 'n': return ctx.mode === 'month' ? null : 'new-entry';
    case 't': return 'go-today';
    case '[': return 'prev-range';
    case ']': return 'next-range';
    case '-': return ctx.mode === 'month' ? null : 'zoom-out';
    case 'r': return ctx.mode !== 'month' && ctx.hasFocusedBlock ? 'resume-block' : null;
    case 'd': return ctx.mode !== 'month' && ctx.hasFocusedBlock ? 'duplicate-block' : null;
    default: break;
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    return ctx.mode !== 'month' && ctx.hasFocusedBlock ? 'delete-block' : null;
  }
  return null;
}

export function buildShortcutGroups(globalShortcutParts: readonly string[]): readonly ShortcutGroup[] {
  return [
    {
      title: 'Nawigacja i pomiar',
      items: [
        { keys: globalShortcutParts, label: 'Start / Zatrzymaj (globalnie z mini timera)' },
        { keys: ['Alt', '1–5'], label: 'Widok: Timer / Kalendarz / Raporty / Projekty / Ustawienia' },
        { keys: ['Alt', 'S'], label: 'Rozpocznij / Zatrzymaj pomiar w głównym oknie' },
        { keys: ['Alt', 'P'], label: 'Wybierz projekt lub zadanie w Timerze' },
        { keys: ['Alt', 'W'], label: 'Otwórz mini timer (widget)' },
        { keys: ['Ctrl', 'F'], label: 'Szukaj w historii pomiarów' },
        { keys: ['?'], label: 'Pokaż lub zamknij listę skrótów' },
      ],
    },
    {
      title: 'Kalendarz — widok i czas',
      items: [
        { keys: ['N'], label: 'Dodaj nowy wpis' },
        { keys: ['T'], label: 'Przejdź do Dziś' },
        { keys: ['['], label: 'Poprzedni dzień / tydzień / miesiąc' },
        { keys: [']'], label: 'Następny dzień / tydzień / miesiąc' },
        { keys: ['1–4'], label: 'Tryb: Dzień / 5 dni / Tydzień / Miesiąc' },
        { keys: ['+ / −'], label: 'Skala godzin (S / M / L)' },
      ],
    },
    {
      title: 'Kalendarz — wybrany blok (po Tab)',
      items: [
        { keys: ['Enter'], label: 'Edytuj wpis lub otwórz szczegóły' },
        { keys: ['Alt', '↑ / ↓'], label: 'Przesuń wpis o 15 minut' },
        { keys: ['Alt', '← / →'], label: 'Przenieś na sąsiedni widoczny dzień' },
        { keys: ['Alt', 'Shift', '↑ / ↓'], label: 'Skróć / wydłuż koniec o 15 minut' },
        { keys: ['R'], label: 'Wznów pomiar z wybranego wpisu' },
        { keys: ['D'], label: 'Duplikuj wpis w wolnym slocie' },
        { keys: ['Delete'], label: 'Usuń wpis (otwiera potwierdzenie)' },
      ],
    },
    {
      title: 'Formularze, listy i okna',
      items: [
        { keys: ['Ctrl', 'Enter'], label: 'Zapisz modal wpisu z dowolnego pola' },
        { keys: ['Enter'], label: 'Start z opisu / zapisz z pola opisu / zatwierdź wybór' },
        { keys: ['Shift', 'Enter'], label: 'Nowa linia w opisie wpisu' },
        { keys: ['Esc'], label: 'Zamknij okno / anuluj ruch / wyczyść wyszukiwanie' },
        { keys: ['Strzałki'], label: 'Nawigacja po listach, menu ⋯, siatce miesiąca i wykresie' },
      ],
    },
  ];
}

const DIALOG_FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/** Keep Tab navigation cycling inside an open native <dialog>. */
export function trapDialogTab(
  dialog: HTMLElement | null,
  event: { key: string; shiftKey: boolean; preventDefault: () => void },
): void {
  if (event.key !== 'Tab' || !dialog) return;
  const items = Array.from(dialog.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE))
    .filter(item => item.offsetParent !== null || item === document.activeElement);
  if (items.length === 0) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
