// DEV-18 (PR #86 B1): the autostart card shows only what Windows reports (fail closed).

export type AutostartState = 'disabled' | 'enabled' | 'disabled_by_user' | 'disabled_by_policy' | 'enabled_by_policy' | 'other_program';
export type AutostartMechanism = 'startup_task' | 'run_key';

export type AutostartStatus = {
  enabled: boolean;
  state: AutostartState;
  can_change: boolean;
  mechanism: AutostartMechanism;
  packaged_msix: boolean;
  registry_value: string;
  command: string | null;
  note: string;
};

const STATE_LABELS: Record<AutostartState, string> = {
  disabled: 'Wyłączony',
  enabled: 'Włączony',
  disabled_by_user: 'Wyłączony w Ustawieniach Windows',
  disabled_by_policy: 'Wyłączony przez zasady',
  enabled_by_policy: 'Włączony przez zasady',
  other_program: 'Wyłączony — wpis wskazuje inny program',
};

export function isKnownState(state: unknown): state is AutostartState {
  return typeof state === 'string' && Object.prototype.hasOwnProperty.call(STATE_LABELS, state);
}

/** "Włączony" only when Windows reports an enabled state and the flag agrees; anything unknown is off. */
export function autostartChecked(status: AutostartStatus | null): boolean {
  return !!status && isKnownState(status.state) && status.enabled === (status.state === 'enabled' || status.state === 'enabled_by_policy') && status.enabled;
}

/** The toggle works only for states the app may change, never for an unknown answer. */
export function autostartToggleAllowed(status: AutostartStatus | null): boolean {
  return !!status && isKnownState(status.state) && status.can_change === true;
}

export function autostartStateLabel(status: AutostartStatus): string {
  return isKnownState(status.state) ? STATE_LABELS[status.state] : 'Nieznany — Windows nie potwierdził stanu';
}

export function autostartMechanismLabel(status: AutostartStatus): string {
  if (status.mechanism === 'startup_task') return 'zadanie autostartu pakietu MSIX';
  if (status.mechanism === 'run_key') return 'klucz użytkownika HKCU\\Run';
  return 'nieznany mechanizm';
}

/** Settings → Apps → Startup is where a user-disabled entry is turned back on. */
export function autostartNeedsWindowsSettings(status: AutostartStatus | null): boolean {
  return status?.state === 'disabled_by_user';
}

/** The message after a change says what Windows reports, not what was asked for. */
export function autostartChangeNotice(requested: boolean, result: AutostartStatus): string {
  const checked = autostartChecked(result);
  if (requested && checked) return 'Autostart po zalogowaniu do Windows został włączony. Otwarcie aplikacji nigdy nie uruchamia pomiaru automatycznie.';
  if (!requested && !checked) return 'Autostart przy logowaniu do Windows został wyłączony.';
  return `Windows nie potwierdził zmiany. Stan: ${autostartStateLabel(result)}.`;
}
