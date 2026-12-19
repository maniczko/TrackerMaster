import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildShortcutGroups,
  isAltGraph,
  isEditableTarget,
  resolveAppShortcut,
  resolveCalendarShortcut,
} from '../src/keyboardShortcuts.ts';
import type { ShortcutKeyEventLike } from '../src/keyboardShortcuts.ts';

function keyEvent(overrides: Partial<ShortcutKeyEventLike> & { key: string }): ShortcutKeyEventLike {
  return {
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    ...overrides,
  };
}

test('isEditableTarget detects form controls and ignores calendar blocks or body', () => {
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT', 'input']) {
    assert.equal(isEditableTarget({ tagName }), true);
  }
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'SPAN', closest: sel => (sel.includes('menu') ? {} : null) }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON', closest: () => null }), false);
  assert.equal(isEditableTarget(null), false);
});

test('isAltGraph detects Polish AltGr combinations so diacritics are never hijacked', () => {
  assert.equal(isAltGraph(keyEvent({ key: 'ś', ctrlKey: true, altKey: true })), true);
  assert.equal(isAltGraph(keyEvent({ key: 'AltGraph', ctrlKey: false, altKey: false, getModifierState: arg => arg === 'AltGraph' })), true);
  assert.equal(isAltGraph(keyEvent({ key: '1', ctrlKey: false, altKey: true })), false);
});

test('resolveAppShortcut handles navigation, timer toggle, picker focus, widget and cheat sheet safely', () => {
  const base = { modalOpen: false, helpOpen: false, canNavigate: true };
  assert.equal(resolveAppShortcut(keyEvent({ key: '1', code: 'Digit1', altKey: true }), base), 'view-timer');
  assert.equal(resolveAppShortcut(keyEvent({ key: '2', code: 'Digit2', altKey: true }), base), 'view-calendar');
  assert.equal(resolveAppShortcut(keyEvent({ key: '3', code: 'Digit3', altKey: true }), base), 'view-reports');
  assert.equal(resolveAppShortcut(keyEvent({ key: '4', code: 'Digit4', altKey: true }), base), 'view-projects');
  assert.equal(resolveAppShortcut(keyEvent({ key: '5', code: 'Digit5', altKey: true }), base), 'view-settings');
  assert.equal(resolveAppShortcut(keyEvent({ key: 's', code: 'KeyS', altKey: true }), base), 'toggle-timer');
  assert.equal(resolveAppShortcut(keyEvent({ key: 'p', code: 'KeyP', altKey: true }), base), 'focus-project-picker');
  assert.equal(resolveAppShortcut(keyEvent({ key: 'w', code: 'KeyW', altKey: true }), base), 'open-widget');

  // AltGr + S (typing Polish 'ś') must never start or stop the timer.
  assert.equal(resolveAppShortcut(keyEvent({ key: 'ś', code: 'KeyS', ctrlKey: true, altKey: true }), base), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '1', code: 'Digit1', altKey: true, shiftKey: true }), base), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '1', code: 'Digit1', altKey: true }), { ...base, modalOpen: true }), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '2', code: 'Digit2', altKey: true }), { ...base, canNavigate: false }), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '3', code: 'Digit3', altKey: true }), { ...base, canNavigate: false }), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '4', code: 'Digit4', altKey: true }), { ...base, canNavigate: false }), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '5', code: 'Digit5', altKey: true }), { ...base, canNavigate: false }), null);

  // Help modal '?' toggles only outside text fields and outside other blocking modals.
  assert.equal(resolveAppShortcut(keyEvent({ key: '?', shiftKey: true, target: { tagName: 'BUTTON' } }), base), 'toggle-help');
  assert.equal(resolveAppShortcut(keyEvent({ key: '?', shiftKey: true, target: { tagName: 'TEXTAREA' } }), base), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '?', shiftKey: true }), { ...base, modalOpen: true }), null);
  assert.equal(resolveAppShortcut(keyEvent({ key: '?', shiftKey: true, target: { tagName: 'BUTTON' } }), { ...base, helpOpen: true }), 'toggle-help');
});

test('resolveCalendarShortcut handles modes, navigation, zoom, create and block actions cleanly', () => {
  const weekCtx = { overlayOpen: false, mode: 'week' as const, hasFocusedBlock: false };
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '1' }), weekCtx), 'mode-day');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '2' }), weekCtx), 'mode-five');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '3' }), weekCtx), 'mode-week');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '4' }), weekCtx), 'mode-month');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'n', code: 'KeyN' }), weekCtx), 'new-entry');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'T', code: 'KeyT' }), weekCtx), 'go-today');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '[' }), weekCtx), 'prev-range');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: ']' }), weekCtx), 'next-range');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '+', shiftKey: true }), weekCtx), 'zoom-in');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '=' }), weekCtx), 'zoom-in');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '-' }), weekCtx), 'zoom-out');

  // Block-scoped actions require focus on a calendar block and non-month mode.
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'r' }), weekCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'd' }), weekCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'Delete' }), weekCtx), null);

  const focusedCtx = { ...weekCtx, hasFocusedBlock: true };
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'r' }), focusedCtx), 'resume-block');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'd' }), focusedCtx), 'duplicate-block');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'Delete' }), focusedCtx), 'delete-block');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'Backspace' }), focusedCtx), 'delete-block');

  // Browser shortcuts (Ctrl+R, Ctrl+D), typing inside fields, overlays and Month mode guards.
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'r', ctrlKey: true }), focusedCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'd', ctrlKey: true }), focusedCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'n', target: { tagName: 'INPUT' } }), weekCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '1', target: { tagName: 'SELECT' } }), weekCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'n' }), { ...weekCtx, overlayOpen: true }), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'n', isComposing: true }), weekCtx), null);

  const monthCtx = { overlayOpen: false, mode: 'month' as const, hasFocusedBlock: true };
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 't' }), monthCtx), 'go-today');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '[' }), monthCtx), 'prev-range');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: ']' }), monthCtx), 'next-range');
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'n' }), monthCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: '+' }), monthCtx), null);
  assert.equal(resolveCalendarShortcut(keyEvent({ key: 'Delete' }), monthCtx), null);
});

test('buildShortcutGroups formats the full cheat-sheet sections with the configured global hotkey', () => {
  const groups = buildShortcutGroups(['Ctrl', 'Alt', 'Q']);
  assert.equal(groups.length, 4);
  assert.deepEqual(groups[0].items[0].keys, ['Ctrl', 'Alt', 'Q']);
  assert.ok(groups.every(group => group.items.length >= 4));
});
