import { Check, FolderCheck, Loader2, ShieldAlert, Terminal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/stores/language-store';

export interface WorkspaceTrustCardProps {
  runtimeType: 'antigravity' | 'codex' | string;
  folderPath: string;
  busy?: boolean;
  error?: string;
  onTrust: () => void | Promise<void>;
  onDecline?: () => void | Promise<void>;
  onViewCode?: () => void;
}

function runtimeDisplayName(runtimeType: string): string {
  if (runtimeType === 'antigravity') return 'Antigravity CLI';
  if (runtimeType === 'codex') return 'Codex CLI';
  if (runtimeType === 'opencode') return 'OpenCode';
  if (runtimeType === 'claude_code') return 'Claude Code';
  return runtimeType;
}

export function WorkspaceTrustCard({
  runtimeType,
  folderPath,
  busy = false,
  error,
  onTrust,
  onDecline,
  onViewCode,
}: WorkspaceTrustCardProps) {
  const { t } = useI18n();
  const cli = runtimeDisplayName(runtimeType);

  return (
    <div
      role="region"
      aria-label={t('Folder trust required')}
      data-workspace-trust-card
      className="mb-2.5 rounded-xl border border-amber-500/35 bg-amber-500/[0.06] px-3.5 py-3 text-xs shadow-xs dark:border-amber-400/30 dark:bg-amber-500/[0.08]"
    >
      <div className="flex items-start gap-2.5">
        <span
          aria-hidden="true"
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400"
        >
          <ShieldAlert className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold text-foreground">{t('Folder trust required')}</p>
            <span className="rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {cli}
            </span>
          </div>
          <p className="leading-5 text-muted-foreground">
            {t('{cli} needs your permission to read, edit, and run commands in this workspace.', { cli })}
          </p>
          {folderPath && (
            <div
              className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/85 px-2.5 py-1.5 font-mono text-[11px] text-foreground"
              title={folderPath}
            >
              <FolderCheck aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 break-all">{folderPath}</span>
            </div>
          )}
          {error && (
            <p role="alert" className="text-[11px] text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void onTrust()}
              className="h-7.5 gap-1.5 px-3 text-xs"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              {t('Yes, trust this folder')}
            </Button>
            {onDecline && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void onDecline()}
                className="h-7.5 px-2.5 text-xs"
              >
                {t('Decline')}
              </Button>
            )}
            {onViewCode && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={onViewCode}
                className="ml-auto h-7.5 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <Terminal className="h-3.5 w-3.5" />
                {t('View Code')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
