import { Component, useState, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, FileWarning, History, Loader2, RefreshCw, Sparkles, Trash2, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t as translateGlobal, useI18n, type TranslationVars } from '@/stores/language-store';
import { repairPlan, type PlanningRepairMode } from '@/stores/planning-store';

function explainPlanningError(
  error: string,
  t: (key: string, vars?: TranslationVars) => string,
): { title: string; description: string } {
  const lower = error.toLowerCase();
  if (lower.includes('nul bytes') || lower.includes('utf-8') || lower.includes('utf-16')) {
    return {
      title: t('Encoding or NUL-byte corruption detected'),
      description: t(
        'A planning file on disk contains invalid UTF-8 sequences or NUL bytes (often caused by an interrupted external write). You can sanitize the file, restore a clean snapshot from .history/, or rebuild the board from plan.md.',
      ),
    };
  }
  if (lower.includes('json') || lower.includes('unexpected token')) {
    return {
      title: t('Malformed board data'),
      description: t(
        'The board manifest or local draft could not be parsed cleanly. Restore a snapshot from .history/, rebuild from plan.md, or discard a corrupt local draft.',
      ),
    };
  }
  return {
    title: t('Could not load plan'),
    description: t(
      'The plan data could not be loaded. Your files are preserved on disk—retry loading or recover from .history/.',
    ),
  };
}

export function PlanningRecoveryPanel({
  workspaceId,
  planId,
  error,
  targetPath = 'board.json',
  hasCorruptDraft = false,
  onRetry,
  onOpenHistory,
  onRecovered,
  onDiscardDraft,
  onRebuildFromPlan,
}: {
  workspaceId: string;
  planId: string;
  error: string;
  targetPath?: string;
  hasCorruptDraft?: boolean;
  onRetry: () => void;
  onOpenHistory?: () => void;
  onRecovered?: () => void;
  onDiscardDraft?: () => void;
  onRebuildFromPlan?: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [busyMode, setBusyMode] = useState<PlanningRepairMode | 'rebuild_cb' | null>(null);
  const [repairError, setRepairError] = useState('');
  const info = explainPlanningError(error, t);

  const runRepair = async (mode: PlanningRepairMode) => {
    setBusyMode(mode);
    setRepairError('');
    try {
      await repairPlan(workspaceId, planId, { mode, path: targetPath });
      onRecovered?.();
      onRetry();
    } catch (cause) {
      setRepairError(cause instanceof Error ? cause.message : t('Repair failed.'));
    } finally {
      setBusyMode(null);
    }
  };

  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div
        role="alert"
        className="w-full max-w-xl rounded-2xl border border-destructive/30 bg-card p-6 shadow-sm"
      >
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
            <AlertTriangle className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-foreground">{info.title}</h2>
            <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{info.description}</p>
          </div>
        </div>

        <details className="mt-4 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
            {t('Technical details')}
          </summary>
          <p className="mt-2 break-words font-mono text-[11px] leading-5 text-destructive">{error}</p>
        </details>

        {repairError && (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {repairError}
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="default" disabled={busyMode !== null} onClick={onRetry}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            {t('Retry')}
          </Button>
          {onOpenHistory && (
            <Button size="sm" variant="outline" disabled={busyMode !== null} onClick={onOpenHistory}>
              <History className="mr-1.5 h-3.5 w-3.5" />
              {t('Restore from history')}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busyMode !== null}
            onClick={() => void runRepair('sanitize')}
          >
            {busyMode === 'sanitize' ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Wrench className="mr-1.5 h-3.5 w-3.5" />
            )}
            {t('Sanitize UTF-8')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busyMode !== null}
            onClick={() => {
              if (onRebuildFromPlan) {
                setBusyMode('rebuild_cb');
                void Promise.resolve(onRebuildFromPlan()).finally(() => setBusyMode(null));
              } else {
                void runRepair('rebuild_from_plan');
              }
            }}
          >
            {busyMode === 'rebuild_from_plan' || busyMode === 'rebuild_cb' ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="mr-1.5 h-3.5 w-3.5" />
            )}
            {t('Rebuild from plan.md')}
          </Button>
          {hasCorruptDraft && onDiscardDraft && (
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={busyMode !== null}
              onClick={onDiscardDraft}
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              {t('Discard corrupt draft')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export function CorruptNodeNotice({
  workspaceId,
  planId,
  nodeId,
  title,
  error,
  onRepaired,
  onOpenHistory,
}: {
  workspaceId: string;
  planId: string;
  nodeId: string;
  title: string;
  error?: string;
  onRepaired: () => void;
  onOpenHistory?: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [repairError, setRepairError] = useState('');

  const sanitizeNode = async () => {
    setBusy(true);
    setRepairError('');
    try {
      await repairPlan(workspaceId, planId, { mode: 'sanitize', nodeId });
      onRepaired();
    } catch (cause) {
      setRepairError(cause instanceof Error ? cause.message : t('Could not repair node.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
    >
      <div className="flex items-start gap-2">
        <FileWarning className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {t('Corrupt section content')}: {title}
          </p>
          {error && <p className="mt-1 break-words text-[11px] opacity-85">{error}</p>}
          {repairError && <p className="mt-1 text-[11px] text-destructive">{repairError}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="h-7 px-2 text-[11px]" disabled={busy} onClick={() => void sanitizeNode()}>
              {busy ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : <Wrench className="mr-1 h-3 w-3" />}
              {t('Sanitize UTF-8')}
            </Button>
            {onOpenHistory && (
              <Button size="sm" variant="ghost" className="h-7 px-2 text-[11px]" disabled={busy} onClick={onOpenHistory}>
                <History className="mr-1 h-3 w-3" />
                {t('Restore from history')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export class PlanningCardErrorBoundary extends Component<
  { title?: string; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || translateGlobal('Render error') };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Isolated at card level so sibling sections remain usable.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-xs text-destructive">
          <p className="font-medium">{this.props.title ? translateGlobal('Could not render “{title}”', { title: this.props.title }) : translateGlobal('Could not render card')}</p>
          <p className="mt-1 opacity-85">{this.state.message}</p>
        </div>
      );
    }
    return this.props.children;
  }
}
