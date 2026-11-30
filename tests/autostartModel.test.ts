import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  autostartChangeNotice,
  autostartChecked,
  autostartMechanismLabel,
  autostartNeedsWindowsSettings,
  autostartStateLabel,
  autostartToggleAllowed,
  type AutostartStatus,
} from '../src/autostartModel.ts';

const status = (over: Partial<AutostartStatus>): AutostartStatus => ({
  enabled: false, state: 'disabled', can_change: true, mechanism: 'startup_task', packaged_msix: true,
  registry_value: '', command: null, note: '', ...over,
});

// PR #86 B1: the card is "on" only when Windows reports it; Settings/policy states cannot be toggled.
test('autostart card shows only what Windows reports (fail closed)', () => {
  assert.equal(autostartChecked(null), false);
  assert.equal(autostartToggleAllowed(null), false);
  assert.equal(autostartChecked(status({ state: 'enabled', enabled: true })), true);
  assert.equal(autostartChecked(status({ state: 'enabled_by_policy', enabled: true, can_change: false })), true);
  assert.equal(autostartToggleAllowed(status({ state: 'enabled_by_policy', enabled: true, can_change: false })), false);
  for (const state of ['disabled', 'disabled_by_user', 'disabled_by_policy', 'other_program'] as const) {
    assert.equal(autostartChecked(status({ state, enabled: false })), false, state);
  }
  // An "enabled" flag that the state does not confirm is not shown as on.
  assert.equal(autostartChecked(status({ state: 'disabled_by_user', enabled: true })), false);
  // An unknown state is never on and never toggleable.
  const unknown = status({ state: 'something' as AutostartStatus['state'], enabled: true, can_change: true });
  assert.equal(autostartChecked(unknown), false);
  assert.equal(autostartToggleAllowed(unknown), false);
  assert.match(autostartStateLabel(unknown), /Nieznany/);
  assert.equal(autostartToggleAllowed(status({ state: 'disabled_by_user', can_change: false })), false);
  assert.equal(autostartToggleAllowed(status({ state: 'disabled_by_policy', can_change: false })), false);
  assert.equal(autostartToggleAllowed(status({ state: 'other_program', mechanism: 'run_key', packaged_msix: false })), true);
});

test('labels name the state, the mechanism and the way to Windows Settings', () => {
  assert.equal(autostartStateLabel(status({ state: 'disabled_by_user' })), 'Wyłączony w Ustawieniach Windows');
  assert.equal(autostartStateLabel(status({ state: 'disabled_by_policy' })), 'Wyłączony przez zasady');
  assert.equal(autostartStateLabel(status({ state: 'enabled', enabled: true })), 'Włączony');
  assert.equal(autostartMechanismLabel(status({})), 'zadanie autostartu pakietu MSIX');
  assert.equal(autostartMechanismLabel(status({ mechanism: 'run_key' })), 'klucz użytkownika HKCU\\Run');
  assert.equal(autostartNeedsWindowsSettings(status({ state: 'disabled_by_user' })), true);
  assert.equal(autostartNeedsWindowsSettings(status({ state: 'disabled' })), false);
  assert.equal(autostartNeedsWindowsSettings(null), false);
});

test('the message after a change reports the answer from Windows, not the request', () => {
  assert.match(autostartChangeNotice(true, status({ state: 'enabled', enabled: true })), /został włączony/);
  assert.match(autostartChangeNotice(false, status({ state: 'disabled' })), /został wyłączony/);
  const refused = autostartChangeNotice(true, status({ state: 'disabled_by_policy', can_change: false }));
  assert.match(refused, /Windows nie potwierdził zmiany\. Stan: Wyłączony przez zasady\./);
  assert.doesNotMatch(refused, /włączony\./);
  assert.match(autostartChangeNotice(false, status({ state: 'enabled_by_policy', enabled: true })), /nie potwierdził/);
});
