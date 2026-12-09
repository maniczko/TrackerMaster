import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { MiniTimerTaskPicker } from './MiniTimerPanel';
import type { Choice, ResolvedFavorite } from './miniTimerModel';
import { projectColour, projectPath, taskName } from './miniTimerModel';
import { parseLocalDate, toLocalInputValue } from './localDateTime';
import { CloseIcon, PlayIcon, StopIcon } from './MobileIcons';
import { classifySheetDismiss, shouldAutoSaveDescription } from './mobileUx';
import {
  applyDurationPreset,
  formatSheetDuration,
  shiftLocalValue,
  suggestedNextRange,
} from './mobileEntryModel';

export type MobileSheetMode = 'new' | 'pick' | 'active';

type TimedEntry = { started_at: string; ended_at: string | null };

type ActiveSummary = {
  id: number | string;
  taskName: string;
  projectPath: string;
  projectColour: number | null;
  description: string;
  billable: boolean;
  elapsedText: string;
};

type Props = {
  mode: MobileSheetMode;
  busy: boolean;
  loaded: boolean;
  now: number;
  externalError?: string;
  entries: readonly TimedEntry[];
  choices: Choice[];
  recent: Choice[];
  favorites: ResolvedFavorite[];
  selectedKey: string;
  active: ActiveSummary | null;
  hasActiveTimer: boolean;
  onModeChange: (next: MobileSheetMode) => void;
  onClose: () => void;
  onCreateManual: (payload: {
    projectId: number;
    taskId: number | null;
    startedAt: string;
    endedAt: string;
    description: string;
    billable: boolean;
  }) => Promise<boolean>;
  onStartTimer: (choice: Choice, description: string, billable: boolean) => Promise<boolean>;
  onStopTimer: () => Promise<boolean>;
  onSaveDescription: (description: string) => Promise<boolean>;
  onToggleBillable: (nextBillable: boolean) => Promise<boolean>;
};

const START_DELTAS = [-15, -5, 5, 15] as const;
const DURATION_PRESETS = [
  [15, '15m'],
  [30, '30m'],
  [60, '1h'],
  [120, '2h'],
] as const;
const END_DELTAS = [-15, 15, 30] as const;

/**
 * Thumb-zone mobile bottom sheet for 1-tap "+ Wpis" sequential logging, quick task switching,
 * and live active-timer metadata edits (description / billable / Stop).
 */
export default function MobileEntrySheet({
  mode,
  busy,
  loaded,
  now,
  externalError = '',
  entries,
  choices,
  recent,
  favorites,
  selectedKey,
  active,
  hasActiveTimer,
  onModeChange,
  onClose,
  onCreateManual,
  onStartTimer,
  onStopTimer,
  onSaveDescription,
  onToggleBillable,
}: Props) {
  const pickerInput = useRef<HTMLInputElement>(null);
  const initialSuggestion = useMemo(() => suggestedNextRange(entries, now), []);
  const [choiceKey, setChoiceKey] = useState<string>(
    () => selectedKey || recent[0]?.key || choices[0]?.key || '',
  );
  const chosen = useMemo(
    () => choices.find(c => c.key === choiceKey) ?? choices.find(c => c.key === selectedKey) ?? recent[0] ?? choices[0],
    [choiceKey, choices, recent, selectedKey],
  );
  const [start, setStart] = useState<string>(initialSuggestion.start);
  const [end, setEnd] = useState<string>(initialSuggestion.end);
  const [description, setDescription] = useState<string>(() => (mode === 'active' && active ? active.description : ''));
  const [billableOverride, setBillableOverride] = useState<boolean | null>(null);
  const [sheetError, setSheetError] = useState('');
  const [justAddedNote, setJustAddedNote] = useState('');
  const [dragY, setDragY] = useState(0);
  const dragStartY = useRef<number | null>(null);

  useEffect(() => {
    setSheetError('');
    setJustAddedNote('');
    setDragY(0);
    if (mode === 'active' && active) {
      setDescription(active.description);
    } else if (mode === 'new') {
      const next = suggestedNextRange(entries, Date.now());
      setStart(next.start);
      setEnd(next.end);
      setDescription('');
      setBillableOverride(null);
    }
  }, [mode]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const effectiveBillable = billableOverride ?? chosen?.project.billable ?? false;
  const durationLabel = formatSheetDuration(start, end);

  async function submitManual(event: React.FormEvent, keepOpen = false) {
    event.preventDefault();
    setSheetError('');
    setJustAddedNote('');
    if (!chosen) {
      setSheetError('Wybierz projekt lub zadanie przed zapisaniem wpisu.');
      return;
    }
    const parsedStart = parseLocalDate(start);
    const parsedEnd = parseLocalDate(end);
    if (!parsedStart || !parsedEnd) {
      setSheetError('Sprawdź daty i godziny (niejednoznaczna lub nieprawidłowa godzina).');
      return;
    }
    if (parsedEnd.getTime() <= parsedStart.getTime()) {
      setSheetError('Zakończenie musi być późniejsze niż rozpoczęcie.');
      return;
    }
    if (parsedEnd.getTime() > Date.now() + 5_000) {
      setSheetError('Zakończenie nie może być w przyszłości.');
      return;
    }
    const ok = await onCreateManual({
      projectId: Number(chosen.project.id),
      taskId: chosen.task ? Number(chosen.task.id) : null,
      startedAt: parsedStart.toISOString(),
      endedAt: parsedEnd.toISOString(),
      description,
      billable: effectiveBillable,
    });
    if (!ok) return;
    if (keepOpen) {
      const prevMins = Math.max(5, Math.min(120, Math.round((parsedEnd.getTime() - parsedStart.getTime()) / 60_000)));
      const nextStart = end;
      const nextEnd = applyDurationPreset(nextStart, prevMins, Date.now());
      setStart(nextStart);
      setEnd(nextEnd);
      setDescription('');
      setJustAddedNote(`Dodano wpis (${durationLabel ?? ''}). Kolejny ustawiony od ${nextStart.slice(11, 16)}.`);
    } else {
      onClose();
    }
  }

  async function handleStartOrSwitch(targetChoice: Choice) {
    setSheetError('');
    const targetBillable = mode === 'pick'
      ? (billableOverride ?? targetChoice.project.billable)
      : targetChoice.project.billable;
    const ok = await onStartTimer(targetChoice, mode === 'pick' ? description : '', targetBillable);
    if (ok) onClose();
  }

  function onHandlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (busy || event.button > 0) return;
    if ((event.target as Element | null)?.closest('button')) return;
    dragStartY.current = event.clientY;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* noop */ }
  }
  function onHandlePointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (dragStartY.current === null) return;
    const dy = Math.max(0, event.clientY - dragStartY.current);
    setDragY(dy);
  }
  function onHandlePointerUp() {
    if (dragStartY.current === null) return;
    const finalDy = dragY;
    dragStartY.current = null;
    setDragY(0);
    if (!busy && classifySheetDismiss(finalDy)) {
      onClose();
    }
  }

  return (
    <div
      className="mobile-sheet-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="mobile-sheet"
        role="dialog"
        aria-modal="true"
        data-dragging={dragY > 0 ? 'true' : undefined}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
        aria-label={
          mode === 'active'
            ? 'Szczegóły aktywnego pomiaru'
            : mode === 'pick'
              ? 'Rozpocznij pomiar'
              : 'Nowy wpis czasu'
        }
      >
        <div
          className="mobile-sheet-drag-zone"
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={() => { dragStartY.current = null; setDragY(0); }}
        >
          <div className="mobile-sheet-handle" aria-hidden="true" />
          <header className="mobile-sheet-header">
            <div>
              <p className="section-kicker">
                {mode === 'active' ? 'AKTYWNY POMIAR' : mode === 'pick' ? 'SZYBKI START' : 'NOWY WPIS'}
              </p>
              <h2>
                {mode === 'active'
                  ? active?.taskName ?? 'Pomiar w toku'
                  : mode === 'pick'
                    ? 'Rozpocznij zadanie'
                    : 'Dodaj wpis czasu'}
              </h2>
            </div>
            <button
              type="button"
              className="secondary mobile-sheet-close"
              aria-label="Zamknij arkusz"
              disabled={busy}
              onClick={onClose}
            >
              <CloseIcon size={18} />
            </button>
          </header>
        </div>

        {justAddedNote && (
          <p role="status" className="alert success mobile-sheet-toast">
            {justAddedNote}
          </p>
        )}

        {(sheetError || externalError) && (
          <p role="alert" className="alert error">
            {sheetError || externalError}
          </p>
        )}

        {mode === 'active' && active && (
          <div className="mobile-sheet-body">
            <div className="mobile-sheet-active-card">
              <div className="mobile-recent-meta">
                <span className="tm-project-dot" data-project-colour={active.projectColour ?? undefined} aria-hidden="true" />
                <div className="mobile-recent-text">
                  <strong>{active.taskName}</strong>
                  <small>{active.projectPath}</small>
                </div>
              </div>
              <span className="mobile-sheet-duration">{active.elapsedText}</span>
            </div>

            <form
              className="mobile-sheet-form"
              onSubmit={e => {
                e.preventDefault();
                void onSaveDescription(description);
              }}
            >
              <label>
                Opis pomiaru (opcjonalnie)
                <input
                  value={description}
                  maxLength={2000}
                  disabled={busy || !loaded}
                  placeholder="Nad czym pracujesz?"
                  onChange={e => setDescription(e.target.value)}
                  onBlur={() => {
                    if (shouldAutoSaveDescription(description, active.description, busy, loaded)) {
                      void onSaveDescription(description);
                    }
                  }}
                />
              </label>
              <div className="mobile-sheet-inline-actions">
                <label className="mobile-sheet-billable">
                  <input
                    type="checkbox"
                    checked={active.billable}
                    disabled={busy || !loaded}
                    onChange={e => void onToggleBillable(e.target.checked)}
                  />
                  <span>Rozliczalny</span>
                </label>
                <button
                  type="submit"
                  className="secondary"
                  disabled={busy || !loaded || description === active.description}
                >
                  Zapisz opis
                </button>
              </div>
            </form>

            <div className="mobile-sheet-picker">
              <p className="tm-preset-label">Przełącz na inne zadanie (1 tapnięcie)</p>
              <MiniTimerTaskPicker
                emptyHint="Brak aktywnych projektów."
                input={pickerInput}
                choices={choices}
                recent={recent}
                favorites={favorites}
                selected={selectedKey}
                disabled={busy || !loaded}
                onSelect={key => {
                  const found = choices.find(c => c.key === key);
                  if (found) void handleStartOrSwitch(found);
                }}
              />
            </div>

            <div className="mobile-sheet-footer">
              <button
                type="button"
                className="secondary"
                disabled={busy || !loaded}
                onClick={() => onModeChange('new')}
              >
                + Wpis ręczny
              </button>
              <button
                type="button"
                className="primary mobile-sheet-stop"
                disabled={busy || !loaded}
                onClick={() => {
                  void onStopTimer().then(ok => {
                    if (ok) onClose();
                  });
                }}
              >
                <StopIcon size={15} /> Zatrzymaj
              </button>
            </div>
          </div>
        )}

        {mode === 'pick' && (
          <div className="mobile-sheet-body">
            <label>
              Opis nowego pomiaru (opcjonalnie)
              <input
                value={description}
                maxLength={2000}
                disabled={busy || !loaded}
                placeholder="Nad czym pracujesz?"
                onChange={e => setDescription(e.target.value)}
              />
            </label>
            <label className="mobile-sheet-billable">
              <input
                type="checkbox"
                checked={effectiveBillable}
                disabled={busy || !loaded || !chosen}
                onChange={e => setBillableOverride(e.target.checked)}
              />
              <span>Wpis rozliczalny</span>
            </label>
            <div className="mobile-sheet-picker">
              <MiniTimerTaskPicker
                emptyHint="Najpierw dodaj klienta i projekt w zakładce Więcej."
                input={pickerInput}
                choices={choices}
                recent={recent}
                favorites={favorites}
                selected={chosen?.key ?? ''}
                disabled={busy || !loaded}
                onSelect={key => {
                  setChoiceKey(key);
                  const favMatch = favorites.find(f => f.choice.key === key);
                  if (favMatch) {
                    setDescription(favMatch.favorite.description);
                    setBillableOverride(favMatch.favorite.billable);
                  } else {
                    setBillableOverride(null);
                  }
                }}
              />
            </div>
            <div className="mobile-sheet-footer">
              <button
                type="button"
                className="secondary"
                disabled={busy || !loaded}
                onClick={() => onModeChange('new')}
              >
                + Wpis ręczny
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || !loaded || !chosen}
                onClick={() => {
                  if (chosen) {
                    void handleStartOrSwitch(chosen);
                  }
                }}
              >
                <PlayIcon size={15} /> {hasActiveTimer ? 'Przełącz' : 'Rozpocznij'}
              </button>
            </div>
          </div>
        )}

        {mode === 'new' && (
          <form className="mobile-sheet-body" onSubmit={e => void submitManual(e)}>
            <div className="mobile-sheet-summary-row">
              {initialSuggestion.fromPrevious && (
                <span className="tm-suggestion-badge">Po poprzednim wpisie</span>
              )}
              <span className="mobile-sheet-duration">
                {durationLabel ? `Czas: ${durationLabel}` : 'Czas: —'}
              </span>
            </div>

            <div className="mobile-sheet-times">
              <label>
                Rozpoczęcie
                <input
                  type="datetime-local"
                  step={1}
                  required
                  disabled={busy}
                  value={start}
                  onChange={e => setStart(e.target.value)}
                />
              </label>
              <label>
                Zakończenie
                <input
                  type="datetime-local"
                  step={1}
                  required
                  disabled={busy}
                  value={end}
                  onChange={e => setEnd(e.target.value)}
                />
              </label>
            </div>

            <div className="tm-time-presets" role="group" aria-label="Szybka korekta czasu">
              <span className="tm-preset-label">Długość:</span>
              {DURATION_PRESETS.map(([minutes, label]) => (
                <button
                  key={`dur-${minutes}`}
                  type="button"
                  className="compact secondary tm-preset-chip"
                  disabled={busy}
                  onClick={() => setEnd(applyDurationPreset(start, minutes, Date.now()))}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="tm-time-presets" role="group" aria-label="Korekta początku">
              <span className="tm-preset-label">Początek:</span>
              {START_DELTAS.map(delta => (
                <button
                  key={`s-${delta}`}
                  type="button"
                  className="compact secondary tm-preset-chip"
                  disabled={busy}
                  onClick={() => setStart(shiftLocalValue(start, delta, Date.now()))}
                >
                  {delta > 0 ? `+${delta}m` : `${delta}m`}
                </button>
              ))}
              {initialSuggestion.fromPrevious && (
                <button
                  type="button"
                  className="compact secondary tm-preset-chip"
                  disabled={busy}
                  onClick={() => {
                    const next = suggestedNextRange(entries, Date.now());
                    setStart(next.start);
                  }}
                >
                  Koniec poprz.
                </button>
              )}
            </div>

            <div className="tm-time-presets" role="group" aria-label="Korekta końca">
              <span className="tm-preset-label">Koniec:</span>
              {END_DELTAS.map(delta => (
                <button
                  key={`e-${delta}`}
                  type="button"
                  className="compact secondary tm-preset-chip"
                  disabled={busy}
                  onClick={() => setEnd(shiftLocalValue(end, delta, Date.now()))}
                >
                  {delta > 0 ? `+${delta}m` : `${delta}m`}
                </button>
              ))}
              <button
                type="button"
                className="compact secondary tm-preset-chip"
                disabled={busy}
                onClick={() => setEnd(toLocalInputValue(Date.now()))}
              >
                Teraz
              </button>
            </div>

            <div className="mobile-sheet-picker">
              <p className="tm-preset-label">
                {chosen ? (
                  <>
                    Wybrano: <strong>{taskName(chosen)}</strong> ({projectPath(chosen)})
                  </>
                ) : (
                  'Wybierz projekt lub zadanie'
                )}
              </p>
              <MiniTimerTaskPicker
                emptyHint="Najpierw dodaj klienta i projekt w zakładce Więcej."
                input={pickerInput}
                choices={choices}
                recent={recent}
                favorites={favorites}
                selected={chosen?.key ?? ''}
                disabled={busy || !loaded}
                onSelect={key => {
                  setChoiceKey(key);
                  const favMatch = favorites.find(f => f.choice.key === key);
                  if (favMatch) {
                    setDescription(favMatch.favorite.description);
                    setBillableOverride(favMatch.favorite.billable);
                  } else {
                    setBillableOverride(null);
                  }
                }}
              />
            </div>

            <label>
              Opis (opcjonalnie)
              <input
                value={description}
                maxLength={2000}
                disabled={busy}
                placeholder="Co zostało zrobione?"
                onChange={e => setDescription(e.target.value)}
              />
            </label>

            <label className="mobile-sheet-billable">
              <input
                type="checkbox"
                checked={effectiveBillable}
                disabled={busy || !chosen}
                onChange={e => setBillableOverride(e.target.checked)}
              />
              <span>Wpis rozliczalny</span>
            </label>

            <div className="mobile-sheet-footer">
              <button
                type="button"
                className="secondary"
                disabled={busy || !loaded || !chosen || !durationLabel}
                onClick={e => void submitManual(e, true)}
              >
                Dodaj i kolejny
              </button>
              <button type="submit" className="primary" disabled={busy || !loaded || !chosen || !durationLabel}>
                Dodaj wpis
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
