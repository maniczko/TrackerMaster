import { useEffect, useRef, useState } from 'react';

/*
 * Premium phase 3, owner decision 6 (05.12.2026): the description is edited in the History row; time stays in the
 * entry editor ("Popraw wpis"). Enter saves through set_entry_description with the shown text as `expected`, so a
 * change made elsewhere in the meantime is refused, not overwritten; Esc cancels. Leaving the field keeps typed text
 * open instead of saving or dropping it silently. Only the description changes: never the time of the entry.
 */
export default function HistoryDescription({ description, label, disabled, highlight, onSave }: {
  description: string;
  /** Accessible name of the entry, e.g. the task name. */
  label: string;
  disabled: boolean;
  highlight: (text: string) => React.ReactNode;
  /** Resolves true once the new description is saved. `expected` is the text shown when editing began. */
  onSave: (value: string, expected: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(description);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  // After saving or cancelling, focus returns to the description it came from (keyboard users stay in the row).
  const refocus = useRef(false);
  // The text shown when editing began. Data refreshes every few seconds while the user types; comparing against the
  // refreshed prop would let Enter overwrite a change made elsewhere, so the save is checked against this instead.
  const original = useRef(description);

  useEffect(() => {
    if (editing) { input.current?.focus(); input.current?.select(); }
    else if (refocus.current) { refocus.current = false; opener.current?.focus(); }
  }, [editing]);
  // A description saved elsewhere replaces the text only while nobody is typing here.
  useEffect(() => { if (!editing) setValue(description); }, [description, editing]);

  const close = () => { refocus.current = true; setEditing(false); setValue(description); };
  const open = () => { original.current = description; setValue(description); setEditing(true); };
  const save = async () => {
    if (value === original.current) { close(); return; }
    setSaving(true);
    try { if (await onSave(value, original.current)) { refocus.current = true; setEditing(false); } }
    finally { setSaving(false); }
  };

  if (editing) return <span className="history-description-edit">
    <input ref={input} type="text" value={value} maxLength={2000} disabled={saving} aria-label={`Opis: ${label}`}
      placeholder="Dodaj opis"
      onChange={event => setValue(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); void save(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      }}
      onBlur={() => { if (value === original.current && !saving) setEditing(false); }} />
    {description !== original.current
      ? <small className="history-description-hint" role="status">Opis zmienił się w międzyczasie. Esc, aby zobaczyć nową wersję.</small>
      : <small className="history-description-hint">Enter zapisuje, Esc anuluje</small>}
  </span>;

  return <button ref={opener} type="button" className="history-description-open" disabled={disabled}
    aria-label={`Zmień opis w wierszu: ${label}`} title="Kliknij, aby zmienić opis"
    onClick={open}>
    {description ? <small className="entry-description">{highlight(description)}</small> : <small className="entry-description empty">Dodaj opis</small>}
  </button>;
}
