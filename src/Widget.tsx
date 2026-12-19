import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from './App';
import { MiniTimerTaskPicker, TimerIcon } from './MiniTimerPanel';
import { activeContext, barContext, choicesFor, clockState, createActionSettle, createRequestGate, descriptionCommand, panelMeta, projectColour, projectPath, readLegacyPin, recentChoices, switchChoices, switchCommand, taskName, toggleCommand } from './miniTimerModel';
import type { DescriptionDraft } from './miniTimerModel';
import AttentionBanner from './AttentionBanner';
import { collapsedStatusLine, openIdleLabel } from './attentionSchedule';
import type { StampedText } from './attentionSchedule';
import { useAttention } from './useAttention';
import { useTodayTotal } from './useTodayTotal';
import { defaultShortcut, matchesShortcut, shortcutLabel } from './shortcut';
import { sentence } from './messageText';
import './miniTimer.css';

type ShortcutStatus = { registered: boolean; message: string; shortcut: string };
const NO_ERROR: StampedText = { text: '', atMs: 0 };
/** Every call is a new event: the same text set again is fresh again (a repeated failure is announced again). */
const stamp = (text: string): StampedText => (text ? { text, atMs: Date.now() } : NO_ERROR);
type Notice = { text: string; tone: 'error' | 'warn' | 'quiet'; action?: string; run?: () => void; title?: string; live?: 'assertive' | 'polite'; label?: string; expands?: boolean };

export default function Widget() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState('');
  const [edit, setEdit] = useState<DescriptionDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [verify, setVerify] = useState(false);
  const [notice, setNotice] = useState('');
  const [windowErrorStamp, setWindowErrorStamp] = useState(NO_ERROR);
  const windowError = windowErrorStamp.text;
  const setWindowError = useCallback((text: string) => setWindowErrorStamp(stamp(text)), []);
  const [onTop, setOnTop] = useState(false);
  const [pinPending, setPinPending] = useState(true);
  // The shortcut status is polled from Rust; its message has no event id, so a new text (or a message after none) is
  // what starts a fresh error. Stamped when the status is stored, not during render.
  const [shortcut, setShortcutState] = useState<(ShortcutStatus & { messageAtMs: number }) | null>(null);
  const setShortcut = useCallback((next: ShortcutStatus) => setShortcutState(prev => ({
    ...next, messageAtMs: !next.message ? 0 : prev?.messageAtMs && next.message === prev.message ? prev.messageAtMs : Date.now(),
  })), []);
  const [shortcutErrorStamp, setShortcutErrorStamp] = useState(NO_ERROR);
  const shortcutError = shortcutErrorStamp.text;
  const setShortcutError = useCallback((text: string) => setShortcutErrorStamp(stamp(text)), []);
  const [now, setNow] = useState(Date.now());
  const [snapshotAt, setSnapshotAt] = useState(0);
  const [open, setOpen] = useState(false);
  const [panelPending, setPanelPending] = useState(false);
  const [details, setDetails] = useState(false);
  const gate = useRef(createRequestGate()).current;
  // The round toggle (and the shortcut) and quick switching change meaning in place: no second action right after one.
  const settle = useRef(createActionSettle()).current;
  const connecting = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const description = useRef<HTMLTextAreaElement>(null);
  const disclosure = useRef<HTMLButtonElement>(null);
  const contextButton = useRef<HTMLButtonElement>(null);
  const fullContext = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<'context' | 'disclosure' | 'attention' | null>(null);
  const panelLock = useRef(false);
  const pinLock = useRef(true);
  const pinRestore = useRef<Promise<boolean> | null>(null);
  const toggleRef = useRef<() => void>(() => {});

  const refresh = useCallback(async (afterWrite = false) => {
    if ((gate.writing || connecting.current) && !afterWrite) return false;
    const ticket = gate.beginRead();
    connecting.current = true;
    try {
      const next = await invoke<Snapshot>('get_snapshot');
      if (gate.isCurrent(ticket)) { const at = Date.now(); setData(next); setNow(at); setSnapshotAt(at); }
      return gate.isCurrent(ticket);
    } catch {
      if (gate.isCurrent(ticket)) setData(null);
      return false;
    } finally {
      connecting.current = false;
      if (gate.isCurrent(ticket)) setLoadedOnce(true);
    }
  }, [gate]);
  useEffect(() => {
    void refresh();
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    const sync = window.setInterval(() => void refresh(), 2500);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(clock); window.clearInterval(sync); window.removeEventListener('focus', onFocus); };
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    pinRestore.current ??= invoke<boolean>('restore_widget_on_top', { legacyOnTop: readLegacyPin() });
    void pinRestore.current.then(pinned => { if (!disposed) setOnTop(pinned); })
      .catch(() => { if (!disposed) setWindowError('Nie przywrócono przypięcia.'); })
      .finally(() => { if (!disposed) { pinLock.current = false; setPinPending(false); } });
    return () => { disposed = true; };
  }, []);

  const choices = useMemo(() => choicesFor(data), [data]);
  const recent = useMemo(() => recentChoices(choices, data?.entries ?? []), [choices, data]);
  const choice = selected ? choices.find(item => item.key === selected) : recent[0];
  const active = data?.active ?? null;
  // The widget has no report read of its own: reminders use the zone stored in the app settings (PR #81 review).
  const attention = useAttention(Boolean(data), null, now, async () => { await refresh(true); });
  const attentionZone = attention.zone ?? 'Europe/Warsaw';
  // O2a: the snapshot (SQLite) is the source of truth; the attention state covers the moment before the next read.
  const openIdleStartedMs = !active || active.recovered || active.uncertain ? null
    : active.open_idle_started_ms
      ?? (attention.state.openIdle && String(attention.state.openIdle.entryId) === String(active.id) ? attention.state.openIdle.startedMs : null);
  const context = data && active ? activeContext(data, active) : { title: choice ? taskName(choice) : 'Wybierz projekt lub zadanie', path: choice ? projectPath(choice) : data ? 'Gotowy do nowego pomiaru' : 'Mini timer' };
  const bar = barContext(data, active, choice);
  const clock = clockState(data, now, openIdleStartedMs);
  const today = useTodayTotal(data, open, now, snapshotAt, openIdleStartedMs !== null);
  const meta = panelMeta(active, today.total, now, today.zone ?? attentionZone);
  const retainedEdit = edit !== null && edit.entryId !== String(active?.id);
  const dirtyEdit = edit !== null && edit.value !== edit.expected && !retainedEdit;
  const conflict = dirtyEdit && edit !== null && active?.description !== edit.expected;
  const command = toggleCommand(clock.mode, active, choice, draft);
  const controlsLocked = !data || busy || verify || clock.mode === 'recovered' || clock.mode === 'unavailable';
  // Two rows fill the space above "Rozliczalny" in the 440×390 panel without scrolling.
  const quickSwitch = useMemo(() => switchChoices(recent, active, 2), [recent, active]);
  const shortcutChoice = active ? choices.find(item => String(item.project.id) === String(active.project_id) && (item.task === null ? active.task_id === null : String(item.task.id) === String(active.task_id))) : choice;
  const shortcutProjectId = shortcutChoice?.project.id;
  const shortcutTaskId = shortcutChoice?.task?.id;
  useEffect(() => {
    void invoke('set_shortcut_task', { projectId: shortcutProjectId == null ? null : Number(shortcutProjectId), taskId: shortcutTaskId == null ? null : Number(shortcutTaskId) })
      .catch(() => setShortcutError('Nie zapisano wyboru dla skrótu.'));
  }, [shortcutProjectId, shortcutTaskId]);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const check = () => { void invoke<ShortcutStatus>('shortcut_status').then(next => { if (!disposed) setShortcut(next); }).catch(() => {}); };
    check();
    const poll = window.setInterval(check, 1500);
    void listen('tracker-shortcut', () => toggleRef.current()).then(async remove => {
      if (disposed) { remove(); return; }
      unlisten = remove;
      await invoke('widget_shortcut_ready');
      check();
    }).catch(() => { if (!disposed) setShortcutError('Skrót nie jest gotowy. Użyj Start / Stop.'); });
    return () => { disposed = true; unlisten?.(); window.clearInterval(poll); };
  }, []);

  async function write(name: string, args: Record<string, unknown>, nextSnapshot: boolean, landed?: () => void) {
    if (!gate.beginWrite()) return;
    setBusy(true); setNotice(''); setWindowError('');
    try {
      const next = await invoke<Snapshot>(name, args);
      landed?.();
      if (nextSnapshot) { const at = Date.now(); setData(next); setNow(at); setSnapshotAt(at); }
      else if (!await refresh(true)) { setNotice('Zapis potwierdzony. Ponów odczyt.'); return; }
      setNotice(name === 'widget_project_start' ? '' : name === 'start_project_timer' ? 'Przełączono.' : 'Zapisano.');
    } catch (problem) {
      setVerify(true);
      setWindowError(sentence(problem));
      await refresh(true);
    } finally { gate.endWrite(); setBusy(false); }
  }
  async function checkState() {
    if (await refresh(true)) { setVerify(false); setWindowError(''); }
  }
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 2600);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  const setPanel = useCallback(async (expanded: boolean, from: 'context' | 'disclosure' | 'attention' = 'disclosure') => {
    if (panelLock.current) return;
    if (expanded === open) {
      if (expanded && from === 'context') { setDetails(true); fullContext.current?.focus(); }
      return;
    }
    panelLock.current = true; setPanelPending(true); setWindowError('');
    try {
      await invoke('widget_panel', { expanded });
      if (expanded) { returnFocus.current = from; setDetails(from === 'context'); }
      setOpen(expanded);
    } catch { setWindowError('Nie zmieniono rozmiaru okna.'); }
    finally { panelLock.current = false; setPanelPending(false); }
  }, [open]);
  toggleRef.current = () => {
    if (controlsLocked || dirtyEdit) return;
    if (!command) {
      if (open) search.current?.focus();
      else void setPanel(true);
      return;
    }
    if (!settle.allows(Date.now())) return;
    settle.mark(Date.now());
    void write(command.name, command.args, true, command.name === 'widget_project_start' ? () => setDraft('') : undefined).finally(() => settle.mark(Date.now()));
  };
  useEffect(() => {
    if (open) {
      // From a reminder line: focus the reminder card itself, never one of its buttons, so that a repeated or held
      // Enter/Space from the line cannot add or drop time (those decisions cannot be undone).
      const reminder = returnFocus.current === 'attention' ? document.querySelector<HTMLElement>('.qp-attention [data-attention-card]') : null;
      if (returnFocus.current === 'context') fullContext.current?.focus();
      else if (reminder) reminder.focus();
      else (search.current && !search.current.disabled ? search.current : fullContext.current)?.focus();
    } else if (returnFocus.current) {
      (returnFocus.current === 'context' ? contextButton : disclosure).current?.focus();
      returnFocus.current = null;
    }
  }, [open]);
  useEffect(() => { if (open && details) fullContext.current?.focus(); }, [open, details]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key === 'Escape' && open) { event.preventDefault(); void setPanel(false); }
      if (shortcut?.registered === false && matchesShortcut(event, shortcut.shortcut)) {
        event.preventDefault();
        void invoke<ShortcutStatus>('shortcut_status').then(next => {
          setShortcut(next);
          if (!next.registered && next.shortcut === shortcut.shortcut) toggleRef.current();
        }).catch(() => setShortcutError('Nie udało się sprawdzić skrótu. Użyj Start / Stop.'));
      } else if (event.code === 'Space' && (event.ctrlKey || event.altKey || event.metaKey) &&
                 event.target instanceof HTMLButtonElement) {
        // The WebView can otherwise click the focused button using a retired shortcut.
        event.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setPanel, shortcut]);

  async function changePin() {
    if (pinLock.current) return;
    pinLock.current = true; setPinPending(true); setWindowError('');
    try {
      const next = !onTop;
      await invoke('set_widget_on_top', { onTop: next });
      setOnTop(next);
    } catch { setWindowError('Nie zmieniono przypięcia.'); }
    finally { pinLock.current = false; setPinPending(false); }
  }
  const showApp = () => { void invoke('show_main').catch(() => setWindowError('Nie otwarto aplikacji.')); };
  const close = () => { if (!gate.writing) void invoke('close_widget').catch(() => setWindowError('Nie zamknięto mini timera.')); };
  const saveDescription = () => {
    const change = descriptionCommand(active, edit);
    if (change && !controlsLocked) void write(change.name, change.args, false, () => setEdit(null));
  };
  const cancelEdit = () => setEdit(null);
  const switchTo = (item: (typeof quickSwitch)[number]) => {
    const change = switchCommand(clock.mode, active, item);
    if (!change || controlsLocked || dirtyEdit || !settle.allows(Date.now())) return;
    settle.mark(Date.now());
    void write(change.name, change.args, true).finally(() => settle.mark(Date.now()));
  };
  const selectedChoice = (key: string) => {
    if (gate.writing || controlsLocked || active || !choices.some(item => item.key === key)) return;
    setSelected(key);
    description.current?.focus();
  };

  const collapsedLine = open ? null : collapsedStatusLine({
    windowError: windowErrorStamp,
    attentionError: { text: attention.error, atMs: attention.errorAtMs },
    shortcutError: shortcutErrorStamp,
    shortcut: { text: shortcut?.message ?? '', atMs: shortcut?.messageAtMs ?? 0, registered: Boolean(shortcut?.registered) },
    notice,
    completedIdle: attention.state.completedIdle,
    longTimer: !attention.state.openIdle && active ? attention.state.longTimerReminder : null,
    openIdleStartedMs,
    noTimer: !active && Boolean(attention.state.noTimerReminder),
  }, now, attentionZone);
  let status: Notice | undefined;
  if (busy) status = { text: 'Zapisywanie…', tone: 'quiet' };
  else if (clock.mode === 'recovered') status = { text: 'Czas wymaga weryfikacji', tone: 'warn', action: 'Rozstrzygnij czas', run: showApp };
  else if (!data) status = loadedOnce ? { text: 'Brak odczytu danych', tone: 'error', action: 'Ponów odczyt', run: () => void checkState() } : { text: 'Łączenie z aplikacją…', tone: 'quiet' };
  else if (verify) status = { text: windowError || 'Nie potwierdzono zapisu', tone: 'error', action: 'Sprawdź stan', run: () => void checkState() };
  else if (clock.mode === 'unavailable') status = { text: 'Czas jest niedostępny', tone: 'warn', action: 'Otwórz aplikację', run: showApp };
  else if (dirtyEdit) status = { text: conflict ? 'Opis zmieniono w innym oknie' : 'Niezapisany opis', tone: 'warn', action: open ? undefined : 'Pokaż opis', run: () => void setPanel(true) };
  // Collapsed (76 px) there is room for one line only: errors and reminders share it (order in collapsedStatusLine);
  // a reminder's action only opens the panel with all choices.
  else if (!open) {
    if (collapsedLine) {
      const line = collapsedLine;
      status = { text: line.text, title: line.title, tone: line.tone, live: line.live, action: line.action?.text, label: line.action?.label, expands: Boolean(line.action),
        run: () => void setPanel(true, line.kind === 'start' ? 'disclosure' : 'attention') };
    }
  }
  else if (openIdleStartedMs !== null) status = { text: openIdleLabel(openIdleStartedMs, now, attentionZone), tone: 'warn', live: 'polite' };
  else if (windowError || shortcutError || shortcut?.message) status = { text: windowError || shortcutError || shortcut!.message, tone: 'error' };
  else if (notice) status = { text: notice, tone: 'quiet' };
  const descriptionField = <div className="qp-describe">
    <label className="qp-sr" htmlFor="qp-description">{active ? 'Opis pomiaru' : 'Opis nowego pomiaru (opcjonalnie)'}</label>
    <textarea id="qp-description" className="qp-autosize qp-description" ref={description} rows={1} maxLength={2000} value={active ? (!retainedEdit && edit ? edit.value : active.description) : draft} readOnly={controlsLocked || (!!active && retainedEdit)} placeholder={active ? 'Nad czym pracujesz?' : 'Nad czym będziesz pracować? (opcjonalnie)'} onChange={event => {
      const value = event.target.value;
      if (active) setEdit(current => {
        const entryId = String(active.id);
        const expected = current?.entryId === entryId ? current.expected : active.description;
        return value === expected ? null : { entryId, expected, value };
      });
      else setDraft(value);
    }} />
    {conflict && <p className="qp-hint qp-current">Aktualnie zapisany opis: {active!.description || '(brak opisu)'}</p>}
    {dirtyEdit && <div className="qp-field-actions">
      {!conflict && <button type="button" className="qp-save" disabled={controlsLocked} onClick={saveDescription}>Zapisz opis</button>}
      {conflict && <button type="button" className="qp-save" disabled={controlsLocked} onClick={() => setEdit(edit!.value === active!.description ? null : { ...edit!, expected: active!.description })}>Użyj aktualnego opisu jako podstawy</button>}
      <button type="button" className="qp-text-button" disabled={busy} onClick={cancelEdit}>Odrzuć szkic</button>
    </div>}
  </div>;
  const toggleLabel = active ? 'Zatrzymaj pomiar' : 'Rozpocznij pomiar';
  const pinLabel = onTop ? 'Odepnij od wierzchu' : 'Przypnij na wierzchu';
  const expandLabel = open ? 'Zwiń panel' : 'Rozwiń panel';

  return <main className="qp-mini" data-mode={clock.mode} aria-label="TrackerMaster – mini timer">
    <header className="qp-bar">
      <span className="qp-grip" title="Przeciągnij okno" aria-hidden="true" onMouseDown={event => { if (event.button === 0) void invoke('widget_drag').catch(() => setWindowError('Nie przesunięto mini timera.')); }}><TimerIcon name="grip" /></span>
      <button type="button" ref={contextButton} className="qp-context" title={bar.full} aria-label={`${bar.full}. Pokaż pełne informacje`} aria-expanded={open && details} aria-controls={open ? 'qp-panel' : undefined} onClick={() => void setPanel(true, 'context')}>
        <strong>{bar.title}</strong><small>{bar.colour !== null && <span className="qp-dot" data-project-colour={bar.colour} aria-hidden="true" />}<span>{bar.lead !== null && bar.subtitle.startsWith(bar.lead)
          ? <><span className="qp-project" data-project-colour={bar.colour ?? undefined}>{bar.lead}</span>{bar.subtitle.slice(bar.lead.length)}</>
          : bar.subtitle}</span></small>
      </button>
      {clock.mode === 'recovered' || clock.mode === 'unavailable'
        ? <span className="qp-clock qp-clock-unknown" role="img" title={clock.mode === 'recovered' ? 'Czas do weryfikacji' : 'Czas niedostępny'} aria-label={clock.mode === 'recovered' ? 'Czas do weryfikacji' : 'Czas niedostępny'} aria-live="off">{clock.text.split(':').map((part, index) => <span key={index}>{index > 0 && <span className="qp-clock-sep">:</span>}{part}</span>)}</span>
        : <span className="qp-clock" title={clock.mode === 'running' ? 'Czas pomiaru · zapisze się przy zatrzymaniu' : 'Czas pomiaru'} aria-live="off">{clock.text}</span>}
      <button type="button" className={`qp-toggle${clock.mode === 'running' ? ' qp-running' : ''}`} aria-label={toggleLabel} title={`${toggleLabel} · ${shortcutLabel(shortcut?.shortcut || defaultShortcut)}${shortcut?.registered ? ' (globalnie)' : ' (w tym oknie)'}`} aria-disabled={controlsLocked || dirtyEdit} onClick={() => toggleRef.current()}><TimerIcon key={active ? 'stop' : 'play'} name={active ? 'stop' : 'play'} /></button>
      <div className="qp-tools">
        <button type="button" className="qp-icon" aria-label="Przypięcie na wierzchu" aria-pressed={onTop} title={pinLabel} aria-disabled={pinPending} onClick={() => void changePin()}><TimerIcon name={onTop ? 'pinned' : 'pin'} /></button>
        <button type="button" className="qp-icon" ref={disclosure} aria-label={expandLabel} title={expandLabel} aria-expanded={open} aria-controls={open ? 'qp-panel' : undefined} aria-disabled={panelPending} onClick={() => void setPanel(!open)}><TimerIcon name={open ? 'collapse' : 'expand'} /></button>
        <button type="button" className="qp-icon" aria-label="Zamknij mini timer" title="Zamknij mini timer (pomiar trwa dalej)" aria-disabled={busy} onClick={close}><TimerIcon name="close" /></button>
      </div>
    </header>
    {status && <div className="qp-status" data-tone={status.tone}>
      <span role={(status.live ?? (status.tone === 'quiet' ? 'polite' : 'assertive')) === 'polite' ? 'status' : 'alert'} title={status.title ?? status.text}>{status.text}</span>
      {status.action && <button type="button" className="qp-text-button" aria-label={status.label} aria-expanded={status.expands ? open : undefined} onClick={status.run}>{status.action}</button>}
    </div>}
    {open && <AttentionBanner compact attention={attention} reportZone={attentionZone} now={now} hasActiveTimer={Boolean(active)}
      onOpenApp={showApp} onStartFocus={() => search.current?.focus()} />}
    {open && <section id="qp-panel" className="qp-panel" aria-label="Panel mini timera">
      {/* Premium P1: one quiet line instead of a heading; the description leads while a timer runs. */}
      <div className="qp-panel-header"><span className="qp-meta">{meta}</span><button type="button" className="qp-text-button" onClick={showApp}>Otwórz aplikację</button></div>
      {retainedEdit && <div className="qp-lost-edit"><label className="qp-field-label" htmlFor="qp-retained">Zachowany szkic opisu poprzedniego wpisu</label><textarea id="qp-retained" readOnly value={edit.value} rows={2} /><button type="button" className="qp-text-button" onClick={cancelEdit}>Usuń szkic z mini timera</button></div>}
      {active && descriptionField}
      <div className="qp-full" ref={fullContext} tabIndex={-1} aria-label="Pełny kontekst pomiaru">
        {(details || !!active) && <><strong>{context.title}</strong><span>{active && <span className="qp-dot" data-project-colour={projectColour(active.project_id)} aria-hidden="true" />}{context.path}</span></>}
        {active && <p className="qp-hint qp-assignment">Przypisanie zostaje do końca pomiaru{quickSwitch.length > 0 ? ' · zmiana: „Ostatnio używane”' : ''}</p>}
        {clock.mode === 'recovered' && <p className="qp-hint">Mini timer nie wylicza czasu z nierozstrzygniętej przerwy. Sprawdź zakończenie pomiaru w aplikacji.</p>}
        {!data && <p className="qp-hint">Dane pojawią się po połączeniu z aplikacją. Szkic nie został usunięty.</p>}
        {verify && !!data && clock.mode !== 'recovered' && <p className="qp-hint">Przed kolejną zmianą sprawdź aktualny stan. Nie ponawiamy zapisu automatycznie.</p>}
        {(windowError || shortcutError || shortcut?.message) && <p className="qp-hint">{windowError || shortcutError || shortcut!.message}</p>}
      </div>
      {!active && <MiniTimerTaskPicker input={search} choices={choices} recent={recent} selected={choice?.key} disabled={controlsLocked} onSelect={selectedChoice} />}
      <div className="qp-fields">
        {!active && descriptionField}
        {quickSwitch.length > 0 && <div className="qp-recent" role="group" aria-labelledby="qp-recent-label">
          <span id="qp-recent-label" className="qp-group">Ostatnio używane</span>
          {quickSwitch.map(item => <button key={item.key} type="button" className="qp-recent-item" title={`Przełącz na: ${taskName(item)} — ${projectPath(item)}`} aria-label={`Przełącz na: ${taskName(item)} — ${projectPath(item)}`} aria-disabled={controlsLocked || dirtyEdit || clock.mode !== 'running'} onClick={() => switchTo(item)}>
            <span className="qp-dot" data-project-colour={projectColour(item.project.id, item.project.colour)} aria-hidden="true" /><span className="qp-recent-name">{taskName(item)} <small>· {projectPath(item)}</small></span><span className="qp-recent-play" aria-hidden="true"><TimerIcon name="play" /></span>
          </button>)}
        </div>}
        {active && <label className="qp-billing"><input type="checkbox" role="switch" className="qp-switch" checked={active.billable} disabled={controlsLocked} onChange={event => {
          if (!controlsLocked) void write('set_entry_billable', { entryId: Number(active.id), expected: active.billable, billable: event.target.checked }, false);
        }} /> Rozliczalny</label>}
        {!active && choice && <p className="qp-hint qp-billing-note">{choice.project.billable ? 'Rozliczalny' : 'Nierozliczalny'} · według ustawień projektu</p>}
      </div>
    </section>}
  </main>;
}
