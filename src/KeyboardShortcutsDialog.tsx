import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { buildShortcutGroups, trapDialogTab } from './keyboardShortcuts';
import { defaultShortcut, shortcutLabel } from './shortcut';

type Props = {
  globalShortcut: string | null;
  onClose: () => void;
};

export default function KeyboardShortcutsDialog({ globalShortcut, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    window.setTimeout(() => closeBtn.current?.focus(), 0);
    return () => {
      if (node?.open) node.close();
      if (returnTo?.isConnected) window.setTimeout(() => returnTo.focus(), 0);
    };
  }, []);

  const shortcutParts = shortcutLabel(globalShortcut || defaultShortcut).split(' + ');
  const groups = buildShortcutGroups(shortcutParts);

  function onKeyDown(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (event.key === '?' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    trapDialogTab(dialog.current, event);
  }

  return (
    <dialog
      ref={dialog}
      className="shortcut-help-dialog"
      aria-labelledby="shortcut-help-title"
      aria-describedby="shortcut-help-note"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={onKeyDown}
    >
      <div className="section-top">
        <div>
          <p className="section-kicker">OBSŁUGA KLAWIATURĄ</p>
          <h2 id="shortcut-help-title">Skróty klawiaturowe</h2>
        </div>
        <button ref={closeBtn} type="button" className="secondary" onClick={onClose}>Zamknij</button>
      </div>
      <p id="shortcut-help-note" className="helper">
        Skróty jednoliterowe w kalendarzu działają poza polami tekstowymi i nie kolidują z polskimi znakami (AltGr).
      </p>
      <div className="shortcut-help-grid">
        {groups.map(group => (
          <section key={group.title} className="shortcut-help-group" aria-label={group.title}>
            <h3>{group.title}</h3>
            <dl>
              {group.items.map(item => (
                <div key={item.label} className="shortcut-help-row">
                  <dt>
                    {item.keys.map((part, index) => (
                      <span key={`${part}-${index}`}>{index > 0 && ' + '}<kbd>{part}</kbd></span>
                    ))}
                  </dt>
                  <dd>{item.label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </dialog>
  );
}
