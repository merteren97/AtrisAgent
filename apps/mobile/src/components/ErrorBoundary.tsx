import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

const isTr = () => typeof navigator !== 'undefined' && /^tr/i.test(navigator.language || '');

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private reset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.error) return this.props.children;
    const tr = isTr();
    return (
      <div
        role="alert"
        style={{
          margin: 16,
          padding: 20,
          borderRadius: 16,
          background: 'var(--card, #1c1c1e)',
          color: 'var(--fg, #fff)',
          display: 'grid',
          gap: 12,
        }}
      >
        <strong>{tr ? 'Bir şeyler ters gitti' : 'Something went wrong'}</strong>
        <p style={{ margin: 0, color: 'var(--muted, #999)', fontSize: 13, wordBreak: 'break-word' }}>
          {this.state.error.message}
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={this.reset}
            style={{ flex: 1, padding: '10px 14px', borderRadius: 12, border: 0, background: 'var(--primary, #4f8cff)', color: '#fff' }}
          >
            {tr ? 'Tekrar Dene' : 'Try again'}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ flex: 1, padding: '10px 14px', borderRadius: 12, border: '1px solid var(--muted, #999)', background: 'transparent', color: 'var(--fg, #fff)' }}
          >
            {tr ? 'Yenile' : 'Reload'}
          </button>
        </div>
      </div>
    );
  }
}
