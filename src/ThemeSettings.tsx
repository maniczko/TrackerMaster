import { useState } from 'react';
import { readThemePreference, saveThemePreference, themeChoices } from './theme';
import type { ThemePreference } from './theme';

function ThemeIcon({ choice }: { choice: ThemePreference }) {
  if (choice === 'light') {
    return (
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    );
  }
  if (choice === 'dark') {
    return (
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

/** Settings card "Wygląd": system / light / dark display preference (no database writes). */
export default function ThemeSettings({ mobile = false }: { mobile?: boolean }) {
  const [choice, setChoice] = useState<ThemePreference>(() => {
    try {
      return readThemePreference(window.localStorage);
    } catch {
      return 'system';
    }
  });
  const [problem, setProblem] = useState(false);

  return (
    <section className="card theme-settings" aria-label="Wygląd">
      <div className="section-top">
        <div>
          <p className="section-kicker">WYGLĄD</p>
          <h2>Motyw</h2>
        </div>
      </div>
      <p className="muted">
        {mobile
          ? 'Dotyczy tego telefonu. „Systemowy” podąża za trybem Androida.'
          : 'Dotyczy tego komputera: okna głównego i mini timera. „Systemowy” podąża za trybem systemu.'}
      </p>
      <div className="theme-choices" role="radiogroup" aria-label="Motyw aplikacji">
        {themeChoices.map(([value, label]) => (
          <label
            key={value}
            className="theme-choice"
            data-checked={choice === value || undefined}
          >
            <input
              type="radio"
              name="tm-theme"
              value={value}
              checked={choice === value}
              onChange={() => {
                setChoice(value);
                setProblem(!saveThemePreference(value));
              }}
            />
            <ThemeIcon choice={value} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      {problem && (
        <p role="alert" className="alert error">
          Nie udało się zapamiętać motywu. Zmiana obowiązuje do zamknięcia aplikacji.
        </p>
      )}
    </section>
  );
}
