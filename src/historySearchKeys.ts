// Keyboard of the History search (DEV-41b): Ctrl+F in the main window and Esc in the field. Pure.
export type SearchKey = { key: string; code?: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; isComposing?: boolean };

/**
 * Ctrl+F (no Shift, Alt or Win; Ctrl+Alt is AltGr on Polish keyboards) moves the focus to the History search,
 * except while a modal dialog is open (an unsaved edit or a confirmation keeps the focus).
 */
export function searchShortcut(event: SearchKey, modalOpen: boolean): boolean {
  if (modalOpen || event.isComposing) return false;
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return false;
  return event.key.toLowerCase() === 'f' || event.code === 'KeyF';
}

/** Esc in the field: the first clears the phrase (focus stays), the next leaves the field. */
export function searchEscape(phrase: string): 'clear' | 'blur' {
  return phrase === '' ? 'blur' : 'clear';
}
