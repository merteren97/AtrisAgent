import { ChatQueuePanel, type ChatQueueItem } from '@/components/shared/ChatQueuePanel';
import type { ManualInboxItem, ManualQueuedPrompt } from '@/stores/manual-store';

export interface ManualQueuePanelProps {
  inbox?: ManualInboxItem[];
  queued?: ManualQueuedPrompt[];
  canSteer?: boolean;
  attention?: boolean;
  pendingActionId?: string | null;
  maxWidthClass?: string;
  onSteerInbox?: (inboxId: string) => void;
  onCancelInbox?: (inboxId: string) => void;
  onSteerQueued?: (item: ManualQueuedPrompt) => void;
  onRetryQueued?: (item: ManualQueuedPrompt) => void;
  onCancelQueued?: (itemId: string) => void;
}

export function ManualQueuePanel({
  inbox = [],
  queued = [],
  canSteer = false,
  attention = false,
  pendingActionId = null,
  maxWidthClass,
  onSteerInbox,
  onCancelInbox,
  onSteerQueued,
  onRetryQueued,
  onCancelQueued,
}: ManualQueuePanelProps) {
  const queuedByKey = new Map(queued.map((item) => [`queued:${item.id}`, item]));

  const items: ChatQueueItem[] = [
    ...inbox
      .filter((item) => item.delivery === 'queue')
      .map((item): ChatQueueItem => ({
        id: `inbox:${item.id}`,
        text: item.text,
        attachmentCount: 0,
        status: pendingActionId === item.id ? 'sending' : 'queued',
        canSteer: Boolean(canSteer && onSteerInbox),
      })),
    ...queued.map((item): ChatQueueItem => ({
      id: `queued:${item.id}`,
      text: item.text,
      attachmentCount: item.files.length,
      status:
        pendingActionId === item.id
          ? 'sending'
          : item.status === 'error'
            ? 'failed'
            : item.status,
      error: item.error,
      canSteer: Boolean(canSteer && onSteerQueued),
    })),
  ];

  return (
    <ChatQueuePanel
      items={items}
      busy={attention}
      maxWidthClass={maxWidthClass}
      onSteer={
        canSteer && (onSteerInbox || onSteerQueued)
          ? (key) => {
              if (key.startsWith('inbox:')) {
                onSteerInbox?.(key.slice(6));
              } else {
                const item = queuedByKey.get(key);
                if (item) onSteerQueued?.(item);
              }
            }
          : undefined
      }
      onRetry={
        onRetryQueued
          ? (key) => {
              const item = queuedByKey.get(key);
              if (item) onRetryQueued(item);
            }
          : undefined
      }
      onCancel={
        onCancelInbox || onCancelQueued
          ? (key) => {
              if (key.startsWith('inbox:')) {
                onCancelInbox?.(key.slice(6));
              } else if (key.startsWith('queued:')) {
                onCancelQueued?.(key.slice(7));
              }
            }
          : undefined
      }
    />
  );
}
