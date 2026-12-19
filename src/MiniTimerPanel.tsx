import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import { pickerGroups, pickerKey, projectColour, projectPath, taskName } from './miniTimerModel';
import type { Choice } from './miniTimerModel';

// Mini timer icons (owner decision no. 4): the grid, stroke and shapes of the premium icon set (24×24 grid, stroke
// 1.75, round caps and joins; play, stop and the grip dots filled), so the widget matches the main window. play, stop,
// expand (= down), close (= x), search and check are the same paths as that set; collapse is its down chevron
// mirrored, the grip dots are its "more" dots. The pin is drawn upright and plain so it stays readable at 18 px, and
// it has two shapes: outline when the widget is not kept on top, filled when it is. When src/icons.tsx reaches main
// these glyphs move there and TimerIcon goes (icon audit P0).
const timerIcons = {
  grip: <g fill="currentColor" stroke="none"><circle cx="9" cy="6" r="1.4" /><circle cx="15" cy="6" r="1.4" /><circle cx="9" cy="12" r="1.4" /><circle cx="15" cy="12" r="1.4" /><circle cx="9" cy="18" r="1.4" /><circle cx="15" cy="18" r="1.4" /></g>,
  play: <path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2z" fill="currentColor" stroke="none" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none" />,
  pin: <path d="M8.5 3.75h7M9.75 3.75v5l-3 3.75h10.5l-3-3.75v-5M12 12.5v7.75" />,
  pinned: <><path d="M9.75 3.75h4.5v5l3 3.75H6.75l3-3.75z" fill="currentColor" /><path d="M8.5 3.75h7M12 12.5v7.75" /></>,
  expand: <path d="M6.5 9.5l5.5 5.5 5.5-5.5" />,
  collapse: <path d="M6.5 14.5L12 9l5.5 5.5" />,
  close: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></>,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
};
export type TimerIconName = keyof typeof timerIcons;

export function TimerIcon({ name }: { name: TimerIconName }) {
  return <svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">{timerIcons[name]}</svg>;
}

type PickerProps = {
  input: RefObject<HTMLInputElement>;
  choices: Choice[];
  recent: Choice[];
  selected: string | undefined;
  onSelect: (key: string) => void;
  disabled: boolean;
  /** Shown when there is nothing to choose yet; the widget points to the full application. */
  emptyHint?: string;
};

export function MiniTimerTaskPicker({ input, choices, recent, selected, onSelect, disabled, emptyHint = 'Dodaj klienta i projekt w pełnej aplikacji.' }: PickerProps) {
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const listId = useId();
  const activeOption = useRef<HTMLDivElement>(null);
  const groups = pickerGroups(choices, recent, query, showAll);
  const keys = groups.flatMap(group => group.items.map(choice => choice.key));
  const current = cursor !== null && keys.includes(cursor) ? cursor : null;
  const optionId = (key: string) => `${listId}-${key}`;
  useEffect(() => { if (current) activeOption.current?.scrollIntoView({ block: 'nearest' }); }, [current]);
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || disabled) return;
    const next = pickerKey(keys, current, event.key);
    if (!next) return; // Tab moves out; Escape is handled by the panel owner.
    event.preventDefault();
    if ('select' in next && next.select) { onSelect(next.select); setCursor(null); }
    else if ('highlight' in next && next.highlight) setCursor(next.highlight);
  }
  return <div className="qp-picker">
    <label className="qp-sr" htmlFor={`${listId}-search`}>Projekt lub zadanie</label>
    <div className="qp-search"><TimerIcon name="search" /><input id={`${listId}-search`} ref={input} type="text" role="combobox" aria-autocomplete="list" aria-controls={listId} aria-expanded="true" aria-activedescendant={current ? optionId(current) : undefined} placeholder="Szukaj zadania, projektu lub klienta" autoComplete="off" disabled={disabled} value={query} onChange={event => { setQuery(event.target.value); setCursor(null); }} onKeyDown={keyDown} /></div>
    <div className="qp-results" id={listId} role="listbox" tabIndex={-1} aria-label="Projekty i zadania" aria-disabled={disabled}>
      {groups.map(group => <div key={group.id} role="group" aria-label={group.label}>
        <div className="qp-group" aria-hidden="true">{group.id !== 'recent' && <span className="qp-dot" data-project-colour={group.colour ?? projectColour(group.id)} />}<span>{group.label}</span></div>
        {group.items.map(choice => <div key={choice.key} id={optionId(choice.key)} ref={current === choice.key ? activeOption : null} role="option" aria-selected={selected === choice.key} aria-label={`${taskName(choice)} — ${projectPath(choice)}`} data-current={current === choice.key} className="qp-option" title={`${taskName(choice)} — ${projectPath(choice)}`} onMouseDown={event => event.preventDefault()} onClick={() => { if (!disabled) { onSelect(choice.key); setCursor(null); } }}>
          <span className="qp-option-name">{taskName(choice)}{group.id === 'recent' && <small><span className="qp-dot" data-project-colour={projectColour(choice.project.id, choice.project.colour)} aria-hidden="true" />{projectPath(choice)}</small>}</span>{selected === choice.key && <TimerIcon name="check" />}
        </div>)}
      </div>)}
    </div>
    {!keys.length && <p className="qp-hint" role="status">{choices.length ? 'Brak pasujących wyników.' : emptyHint}</p>}
    {!!recent.length && !query.trim() && <button type="button" className="qp-text-button" onClick={() => { setShowAll(!showAll); setCursor(null); input.current?.focus(); }} disabled={disabled}>{showAll ? 'Pokaż ostatnio używane' : 'Pokaż wszystkie projekty i zadania'}</button>}
  </div>;
}
