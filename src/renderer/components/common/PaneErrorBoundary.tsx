import React from 'react';
import { i18nService } from '../../services/i18n';

export interface PaneErrorBoundaryProps {
  /** Changing this key clears a captured error (e.g. when navigating to another pane). */
  resetKey?: string;
  onRetry?: () => void;
  onReload?: () => void;
  children: React.ReactNode;
}

interface PaneErrorBoundaryState {
  error: Error | null;
  retryNonce: number;
  prevResetKey?: string;
}

function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(typeof error === 'string' && error.trim() ? error : 'Unknown view error');
}

export class PaneErrorBoundary extends React.Component<
  PaneErrorBoundaryProps,
  PaneErrorBoundaryState
> {
  constructor(props: PaneErrorBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      retryNonce: 0,
      prevResetKey: props.resetKey,
    };
  }

  static getDerivedStateFromProps(
    nextProps: PaneErrorBoundaryProps,
    prevState: PaneErrorBoundaryState,
  ): Partial<PaneErrorBoundaryState> | null {
    if (nextProps.resetKey !== prevState.prevResetKey) {
      return {
        error: null,
        prevResetKey: nextProps.resetKey,
      };
    }
    return null;
  }

  static getDerivedStateFromError(error: unknown): Partial<PaneErrorBoundaryState> {
    return { error: normalizeError(error) };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[PaneErrorBoundary] Pane failed to load or render:', error, info.componentStack);
  }

  private handleRetry = (): void => {
    this.setState((prev) => ({
      error: null,
      retryNonce: prev.retryNonce + 1,
    }));
    this.props.onRetry?.();
  };

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
      window.location.reload();
    }
  };

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div
          data-slot="pane-error-boundary"
          className="flex h-full w-full flex-1 items-center justify-center p-6 dark:bg-claude-darkBg bg-claude-bg"
        >
          <div className="w-full max-w-md rounded-xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-6 text-center">
            <h2 className="text-base font-semibold text-claude-text dark:text-claude-darkText">
              {i18nService.t('paneLoadFailedTitle')}
            </h2>
            <p className="mt-2 text-sm text-claude-textSecondary dark:text-claude-darkTextSecondary">
              {i18nService.t('paneLoadFailedDescription')}
            </p>
            {this.state.error.message ? (
              <div
                data-slot="pane-error-message"
                className="mt-3 max-h-24 overflow-auto rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-2 text-left font-mono text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary break-all"
              >
                {this.state.error.message}
              </div>
            ) : null}
            <div className="mt-5 flex items-center justify-center gap-2.5">
              <button
                type="button"
                data-slot="pane-error-retry"
                onClick={this.handleRetry}
                className="rounded-lg bg-claude-accent px-4 py-2 text-sm font-medium text-claude-accentInk hover:bg-claude-accentHover transition-colors"
              >
                {i18nService.t('retry')}
              </button>
              <button
                type="button"
                data-slot="pane-error-reload"
                onClick={this.handleReload}
                className="rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-4 py-2 text-sm font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover transition-colors"
              >
                {i18nService.t('paneReloadWindow')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return <React.Fragment key={this.state.retryNonce}>{this.props.children}</React.Fragment>;
  }
}

export default PaneErrorBoundary;
