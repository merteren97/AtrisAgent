import { Paperclip, RotateCcw, SendHorizontal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useI18n } from '@/stores/language-store';

export interface ChatQueueItem {
  id: string;
  text: string;
  attachmentCount?: number;
  status: 'queued' | 'sending' | 'steering' | 'failed';
  error?: string | null;
  canSteer?: boolean;
}

export interface ChatQueuePanelProps {
  items: ChatQueueItem[];
  onSteer?: (id: string) => void;
  onRetry?: (id: string) => void;
  onCancel?: (id: string) => void;
  busy?: boolean;
  className?: string;
  maxWidthClass?: string;
}

export function ChatQueuePanel({
  items,
  onSteer,
  onRetry,
  onCancel,
  busy = false,
  className,
  maxWidthClass = 'atris-chat-composer-column',
}: ChatQueuePanelProps) {
  const { t } = useI18n();
  if (!items.length) return null;

  return (
    <TooltipProvider delayDuration={450}>
      <div aria-label={t('Queued messages')} className={cn('shrink-0 px-5 pt-2 sm:px-8', className)}>
        <div className={cn('mx-auto max-h-36 w-full space-y-1.5 overflow-y-auto overscroll-contain', maxWidthClass)}>
          {items.map((item) => {
            const inProgress = item.status === 'sending' || item.status === 'steering';
            const badge =
              item.status === 'steering'
                ? t('Steering…')
                : item.status === 'sending'
                  ? t('Sending…')
                  : item.status === 'failed'
                    ? t('Failed')
                    : t('Queued');
            const badgeClass =
              item.status === 'failed'
                ? 'bg-destructive/15 text-destructive'
                : 'bg-muted text-muted-foreground';
            const fileCount = item.attachmentCount ?? 0;

            return (
              <div
                key={item.id}
                className="flex items-start justify-between gap-2 rounded-xl border border-border/80 bg-muted/30 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cn('inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium', badgeClass)}>
                      {badge}
                    </span>
                    {fileCount > 0 && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        <Paperclip className="h-2.5 w-2.5" />
                        {fileCount === 1 ? t('{count} file', { count: fileCount }) : t('{count} files', { count: fileCount })}
                      </span>
                    )}
                  </div>
                  {item.text.trim() ? (
                    <p className="line-clamp-2 break-words text-foreground/90">{item.text.trim()}</p>
                  ) : (
                    <p className="italic text-muted-foreground">{t('Attachment-only message')}</p>
                  )}
                  {item.error && (
                    <p role="alert" className="break-words text-[11px] text-destructive">
                      {item.error}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {item.status === 'failed' && onRetry ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-muted-foreground hover:text-foreground"
                            aria-label={t('Retry')}
                            disabled={inProgress || busy}
                            onClick={() => onRetry(item.id)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="top">{t('Retry')}</TooltipContent>
                    </Tooltip>
                  ) : item.canSteer && onSteer ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-muted-foreground hover:text-foreground"
                            aria-label={t('Steer')}
                            disabled={inProgress || busy}
                            onClick={() => onSteer(item.id)}
                          >
                            <SendHorizontal className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="top">{t('Steer')}</TooltipContent>
                    </Tooltip>
                  ) : null}
                  {onCancel && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 text-muted-foreground hover:text-destructive"
                            aria-label={t('Remove')}
                            disabled={inProgress}
                            onClick={() => onCancel(item.id)}
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="top">{t('Remove')}</TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </TooltipProvider>
  );
}
