import { useState } from 'react';
import { Icon } from './icons';
import type { IconName } from './icons';
import { readThemePreference, saveThemePreference, themeChoices } from './theme';
import type { ThemePreference } from './theme';

const choiceIcon: Record<ThemePreference, IconName> = { system: 'widget', light: 'sun', dark: 'moon' };

/** Settings card "Wygląd": system / light / dark (premium phase 5). A display preference only. */
export default function ThemeSettings() {
  const [choice, setChoice] = useState<ThemePreference>(() => { try { return readThemePreference(window.localStorage); } catch { return 'system'; } });
  const [problem, setProblem] = useState(false);
  return <section className="card theme-settings" aria-label="Wygląd">
    <div className="section-top"><div><p className="section-kicker">WYGLĄD</p><h2>Motyw</h2></div></div>
    <p className="muted">Dotyczy tego komputera: okna głównego i mini timera. „Systemowy” podąża za trybem aplikacji Windows.</p>
    <div className="theme-choices" role="radiogroup" aria-label="Motyw aplikacji">
      {themeChoices.map(([value, label]) => <label key={value} className="theme-choice" data-checked={choice === value || undefined}>
        <input type="radio" name="tm-theme" value={value} checked={choice === value}
          onChange={() => { setChoice(value); setProblem(!saveThemePreference(value)); }} />
        <Icon name={choiceIcon[value]} /><span>{label}</span>
      </label>)}
    </div>
    {problem && <p role="alert" className="alert error">Nie udało się zapamiętać motywu. Zmiana obowiązuje do zamknięcia aplikacji.</p>}
  </section>;
}
