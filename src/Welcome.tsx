import { Icon } from './icons';

/*
 * Premium phase 5b, owner decision 7 (05.12.2026): the first run greets the user instead of a warning, and creates
 * nothing on its own: no sample client, project or entry. The two actions only open existing screens (Projects, and
 * the backup restore in Settings, with its own check and confirmation); the welcome itself writes nothing.
 */
export default function Welcome({ shortcut, onAddProject, onRestore }: {
  /** The registered global shortcut, e.g. "Ctrl+Shift+Space"; omitted while unknown or not registered. */
  shortcut?: string;
  onAddProject: () => void;
  onRestore: () => void;
}) {
  const keys = shortcut ? shortcut.split('+').map(key => key === 'Space' ? 'Spacja' : key) : [];
  return <section className="card welcome" aria-labelledby="welcome-title">
    <div className="welcome-text">
      <h1 id="welcome-title">Witaj w TrackerMaster</h1>
      <p>Dodaj pierwszy projekt, a potem mierz czas jednym kliknięciem{keys.length > 0 && <> albo skrótem {keys.map((key, index) =>
        <span key={index}>{index > 0 && '+'}<kbd>{key}</kbd></span>)}</>}. Wszystko zostaje na tym komputerze.</p>
      <div className="welcome-actions">
        <button type="button" className="primary" onClick={onAddProject}><Icon name="plus" /> Dodaj pierwszy projekt</button>
        <button type="button" className="secondary welcome-restore" onClick={onRestore}><Icon name="archive" /> Przywróć z kopii zapasowej</button>
      </div>
      <ol className="welcome-steps">
        <li>Klient i projekt</li>
        <li>Start pomiaru</li>
        <li>Raport tygodnia</li>
      </ol>
    </div>
    <svg className="welcome-art" viewBox="0 0 280 200" aria-hidden="true" focusable="false">
      <rect x="10" y="118" width="260" height="70" rx="14" className="welcome-art-shelf" />
      {[42, 30, 36, 46, 30, 12, 8].map((height, index) =>
        <rect key={index} x={32 + index * 33} y={172 - height} width="22" height={height} rx="4" className={`welcome-art-bar welcome-art-bar-${index}`} />)}
      <circle cx="140" cy="68" r="58" className="welcome-art-plate" />
      <path d="M140 28A40 40 0 1 1 100 68" className="welcome-art-ring" />
      <circle cx="111.7" cy="39.7" r="7" className="welcome-art-dot" />
    </svg>
  </section>;
}
