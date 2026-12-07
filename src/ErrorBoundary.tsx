import { Component, type ErrorInfo, type ReactNode } from 'react';
import { describeError, formatErrors, logRenderError, storedErrors } from './errorLog';

/*
 * TM-03 (audit 06.12.2026): an error while drawing the interface no longer leaves a blank window. The boundary
 * records the error locally and offers recovery. It touches no data: a running timer lives in the database, so
 * redrawing or reloading the window neither stops it nor counts any time twice.
 */
type Props = {
  windowLabel: string;
  /** The mini timer: a 76 px strip without a title bar, so one row with reload and close. */
  compact?: boolean;
  /** Closes the window (the mini timer); given by main.tsx, the boundary itself calls no backend. */
  onClose?: () => Promise<unknown>;
  children: ReactNode;
};
// `failed` is separate from the error: a thrown null or undefined must still show the screen, not re-render the children.
type State = { failed: boolean; message: string; copy: 'idle' | 'copied' | 'failed' };

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, message: '', copy: 'idle' };

  static getDerivedStateFromError(error: unknown): Partial<State> { return { failed: true, message: describeError(error).message, copy: 'idle' }; }

  componentDidCatch(error: unknown, info: ErrorInfo) { logRenderError(error, this.props.windowLabel, info.componentStack); }

  private retry = () => this.setState({ failed: false, message: '', copy: 'idle' });
  private reload = () => window.location.reload();
  private close = () => { void this.props.onClose?.().catch(() => this.reload()); };
  private copy = () => {
    const text = formatErrors(storedErrors().slice(-5));
    const done = (copy: State['copy']) => this.setState({ copy });
    try {
      if (!navigator.clipboard?.writeText) { done('failed'); return; }
      navigator.clipboard.writeText(text).then(() => done('copied'), () => done('failed'));
    } catch { done('failed'); }
  };

  render() {
    const { failed, message, copy } = this.state;
    if (!failed) return this.props.children;
    if (this.props.compact) return <main className="app-shell error-screen error-screen-widget" role="alert" aria-label="Błąd mini timera">
      <p>Błąd mini timera. Pomiar biegnie dalej.</p>
      <button type="button" className="primary" onClick={this.reload}>Wczytaj ponownie</button>
      {this.props.onClose && <button type="button" className="secondary" onClick={this.close}>Zamknij</button>}
    </main>;
    return <main className="app-shell error-screen">
      <section className="card error-screen-card" role="alert" aria-labelledby="error-screen-title">
        <h1 id="error-screen-title">Coś poszło nie tak w oknie aplikacji</h1>
        <p>Twoje dane są bezpieczne: wpisy są zapisane w bazie na tym komputerze, a trwający pomiar biegnie dalej.</p>
        <p className="muted">Spróbuj ponownie. Jeśli błąd wróci, wczytaj okno od nowa. Szczegóły zostały zapisane lokalnie i możesz je skopiować do zgłoszenia.</p>
        <div className="actions">
          <button type="button" className="primary" onClick={this.retry}>Spróbuj ponownie</button>
          <button type="button" className="secondary" onClick={this.reload}>Wczytaj okno od nowa</button>
          <button type="button" className="secondary" onClick={this.copy}>{copy === 'copied' ? 'Skopiowano' : 'Kopiuj szczegóły'}</button>
        </div>
        {copy === 'failed' && <p className="muted" role="status">Nie udało się skopiować. Szczegóły są poniżej.</p>}
        <details open={copy === 'failed' || undefined}><summary>Szczegóły błędu</summary><pre>{message}</pre></details>
      </section>
    </main>;
  }
}
