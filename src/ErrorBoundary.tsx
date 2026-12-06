import { Component, type ErrorInfo, type ReactNode } from 'react';
import { formatErrors, logRenderError, storedErrors } from './errorLog';

/*
 * TM-03 (audit 06.12.2026): an error while drawing the interface no longer leaves a blank window. The boundary
 * records the error locally and offers recovery. It touches no data: a running timer lives in the database, so
 * redrawing or reloading the window neither stops it nor counts any time twice.
 */
type Props = { windowLabel: string; compact?: boolean; children: ReactNode };
type State = { error: Error | null; copied: boolean };

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, copied: false };

  static getDerivedStateFromError(error: Error): Partial<State> { return { error, copied: false }; }

  componentDidCatch(error: Error, info: ErrorInfo) { logRenderError(error, this.props.windowLabel, info.componentStack); }

  private retry = () => this.setState({ error: null, copied: false });
  private reload = () => window.location.reload();
  private copy = () => {
    const text = formatErrors(storedErrors().slice(-5));
    navigator.clipboard?.writeText(text).then(() => this.setState({ copied: true }), () => this.setState({ copied: false }));
  };

  render() {
    const { error, copied } = this.state;
    if (!error) return this.props.children;
    return <main className={`app-shell error-screen${this.props.compact ? ' error-screen-widget' : ''}`}>
      <section className="card error-screen-card" role="alert" aria-labelledby="error-screen-title">
        <h1 id="error-screen-title">Coś poszło nie tak w oknie aplikacji</h1>
        <p>Twoje dane są bezpieczne: wpisy są zapisane w bazie na tym komputerze, a trwający pomiar biegnie dalej.</p>
        {!this.props.compact && <p className="muted">Spróbuj ponownie. Jeśli błąd wróci, wczytaj okno od nowa. Szczegóły zostały zapisane lokalnie i możesz je skopiować do zgłoszenia.</p>}
        <div className="actions">
          <button type="button" className="primary" onClick={this.retry}>Spróbuj ponownie</button>
          <button type="button" className="secondary" onClick={this.reload}>Wczytaj okno od nowa</button>
          {!this.props.compact && <button type="button" className="secondary" onClick={this.copy}>{copied ? 'Skopiowano' : 'Kopiuj szczegóły'}</button>}
        </div>
        {!this.props.compact && <details><summary>Szczegóły błędu</summary><pre>{error.name}: {error.message}</pre></details>}
      </section>
    </main>;
  }
}
