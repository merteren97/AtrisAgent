import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, FileText, History, ImagePlus, Loader2, Maximize2, Minimize2, MoreHorizontal, Plus, RefreshCw, RotateCcw, Sparkles, Square, Trash2, Unplug, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MarkdownContent } from '@/components/chat/markdown-content';
import { CHAT_HISTORY_PAGE_SIZE, LatestMessagesButton, LoadOlderMessages, useChatHistoryScroll } from '@/components/chat/chat-history';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { PlanningStatusDock } from './planning-status-dock';
import { ManualComposer, addManualFiles } from '@/components/manual/manual-composer';
import { invalidRequest } from '../shared/chat-context';
import { ChatContextControl } from '@/components/shared/ChatContextControl';
import { ArtifactPreviewDialog, AssistantTurnProcess, findMatchingArtifact } from '@/components/manual/manual-chat-content';
import type { SharedToolArtifact } from '@/components/shared/ArtifactPreviewDialog';
import { isMarkdownFilePath, loadLocalMarkdownPreview, markdownPreviewTitle } from '@/lib/markdown-file-preview';
import { ManualQuestionCard } from '@/components/manual/manual-question';
import { WorkspaceTrustCard } from '@/components/shared/workspace-trust-card';
import { PermissionModeSelector } from '@/components/shared/PermissionModeSelector';
import { ChatQueuePanel } from '@/components/shared/ChatQueuePanel';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { t as translateGlobal, useI18n } from '@/stores/language-store';
import { ApiError, apiRequest, getApiBaseUrl, runtimeHeaders } from '@/lib/api-client';
import { getAuthToken } from '@/lib/token-provider';
import { useAccountStore, type DiscoveredModel } from '@/stores/account-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import type { PlanningBoardVersion } from '@/stores/planning-store';
import type { ManualToolArtifact, ManualToolItem } from '@/stores/manual-store';
import { ExternalMcpChat } from '../manual/external-mcp';
import { McpSetup, useMcpLinks, type McpLink } from '../manual/mcp-connections';
import { PlanningCliSetup, planningCliName } from './planning-cli-setup';
import { PlanningDiffView } from './planning-diff-view';
import { PlanningMedia, usePlanningMediaUrl } from './planning-media';
import { flattenBoard } from './planning-board-model';
import { extractChatImages, extractEmbeddedMarkdownImagePaths, extractPlanningAssetPath, ChatImageGallery, normalizeImagePath } from '@/components/chat/chat-image-preview';
import { codexModeToUnifiedPermissionMode } from '@atris-agent-code/domain';
import {
  EMPTY_PLANNING_CHAT, planningChatDisplayText, planningChatKey, usePlanningChatStore,
   type PlanningChatProposal, type PlanningChatState, type PlanningConversation, type PlanningChatInput, type PlanningChatMessage,
} from '@/stores/planning-chat-store';

export interface PlanningChatProps {
  workspaceId: string; planId: string; onDocumentChange: (path: string) => void;
  onClose?: () => void; onExpand?: () => void; expanded?: boolean;
  readOnly?: boolean;
}
type Review = { proposal: PlanningChatProposal; document?: { content: string; revision: string | null }; error?: string };
const suggestions = ['Create a plan and organize its board from the project context', 'Update the board from this plan and research', 'Find risks and open questions'];
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const EMPTY_FILES: File[] = [];

const MAX_PLANNING_CHAT_CACHE = 15;
const planningChatCache = new Map<string, PlanningChatState>();
const PLANNING_UPDATE_FAILURE_RE = /document update|atris-plan-update|board update|board edit|document patch|valid JSON|Invalid document path|Duplicate atris-plan-update|Duplicate update block|Too many atris-plan-update|Too many patches|Too many document update|Invalid mode|Unsupported mode|exceeds the \d+|exceeded the \d+|"content" for "|Cannot patch "|Expected 1[-–]64|Target (?:section|item)|not found in the current document|no longer exists|cannot be cleared|bodyAppend must be/i;

export function isPlanningUpdateFailure(failed: boolean, error?: string): boolean {
  return Boolean(failed && error && PLANNING_UPDATE_FAILURE_RE.test(error));
}

const MCP_REPAIR = 'Recover the previous plan edit using atris_workspace tools. Read current content with board_read or plan_read first. Compare it with the original request and apply only missing changes with board_edit or plan_patch using the latest expectedRevision. Preserve unrelated edits. Verify the result and report any unresolved changes. Do not emit update blocks.';
const LEGACY_REPAIR = 'The previous atris-plan-update block was incomplete or invalid, so no document/board changes were applied. Without redoing the research, emit only the corrected, complete ```atris-plan-update JSON block(s) (prefer mode:"patch" for large markdown files and mode:"edits" for board.json) and close every fence cleanly.';

function isRepairRequest(message: PlanningChatMessage) {
  return message.role === 'user' && [MCP_REPAIR, LEGACY_REPAIR].some(prompt =>
    message.content === prompt || message.content.startsWith(prompt + '\n\nValidation error: '));
}

export function buildPlanningUpdateRepairPrompt(error?: string, useMcp = true): string {
  const basePrompt = useMcp ? MCP_REPAIR : LEGACY_REPAIR;
  const trimmedError = error?.trim();
  if (!trimmedError) return basePrompt;
  return `${basePrompt}\n\nValidation error: ${trimmedError.slice(0, 500)}`;
}

export function planningComposerStatusText({
  running,
  busy,
  status,
  updateFailure,
}: {
  running: boolean;
  busy: boolean;
  status?: string;
  updateFailure: boolean;
}): string {
  if (running) return translateGlobal('Working · settings apply next reply');
  if (busy) return translateGlobal('Saving…');
  if (status === 'cancelled') return translateGlobal('Stopped · partial response kept');
  if (status === 'failed' || status === 'interrupted') {
    return updateFailure ? translateGlobal('Update validation failed · reply kept') : translateGlobal('Response stopped · partial reply kept');
  }
  return translateGlobal('Ready · @ for integrations');
}

export function computePlanningHistoryWindow(
  messages: ReadonlyArray<Pick<PlanningChatMessage, 'id' | 'role' | 'turnId'>>,
  anchorId: string | undefined,
  pageSize = CHAT_HISTORY_PAGE_SIZE,
): { historyStart: number; hiddenTurns: number; prevPageAnchorId?: string } {
  if (!messages.length) return { historyStart: 0, hiddenTurns: 0 };
  const spans: Array<{ start: number; end: number }> = [];
  let activeStart = -1;
  let activeTurnId: string | undefined;

  const flush = (end: number) => {
    if (activeStart >= 0) {
      spans.push({ start: activeStart, end });
      activeStart = -1;
      activeTurnId = undefined;
    }
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === 'user') {
      flush(i);
      spans.push({ start: i, end: i + 1 });
      continue;
    }
    if (activeStart >= 0 && activeTurnId && msg.turnId && activeTurnId !== msg.turnId) {
      flush(i);
    }
    if (activeStart < 0) {
      activeStart = i;
      activeTurnId = msg.turnId;
    } else if (!activeTurnId && msg.turnId) {
      activeTurnId = msg.turnId;
    }
  }
  flush(messages.length);

  const tailTurnStart = Math.max(0, spans.length - pageSize);
  const anchorMsgIdx = anchorId ? messages.findIndex((msg) => msg.id === anchorId) : -1;
  const anchorTurnIdx = anchorMsgIdx >= 0
    ? spans.findIndex((span) => anchorMsgIdx >= span.start && anchorMsgIdx < span.end)
    : -1;
  const startTurnIdx = anchorTurnIdx < 0 ? tailTurnStart : Math.min(anchorTurnIdx, tailTurnStart);
  const historyStart = startTurnIdx < spans.length ? spans[startTurnIdx].start : messages.length;
  const prevTurnIdx = Math.max(0, startTurnIdx - pageSize);
  const prevPageAnchorId = startTurnIdx > 0 ? messages[spans[prevTurnIdx].start]?.id : undefined;
  return { historyStart, hiddenTurns: startTurnIdx, prevPageAnchorId };
}

export function isRejectedPlanUpdateMessage(
  message: Pick<PlanningChatMessage, 'role' | 'turnId' | 'content'>,
  failedUpdateTurnId?: string,
): boolean {
  return Boolean(
    failedUpdateTurnId
    && message.role === 'assistant'
    && message.turnId === failedUpdateTurnId
    && /```atris-plan-update/i.test(message.content),
  );
}

function getCachedPlanningChat(cacheKey: string): PlanningChatState | undefined {
  return planningChatCache.get(cacheKey);
}

function touchCachedPlanningChat(cacheKey: string, state: PlanningChatState): void {
  planningChatCache.delete(cacheKey);
  planningChatCache.set(cacheKey, state);
  if (planningChatCache.size > MAX_PLANNING_CHAT_CACHE) {
    const oldest = planningChatCache.keys().next().value;
    if (oldest !== undefined) planningChatCache.delete(oldest);
  }
}

function shareUnchangedMessages(
  previous: PlanningChatMessage[] | undefined,
  next: PlanningChatMessage[],
): PlanningChatMessage[] {
  if (!previous?.length || !next.length) return next;
  const prevById = new Map<string, PlanningChatMessage>();
  for (const msg of previous) prevById.set(msg.id, msg);
  let reusedAny = false;
  const merged = next.map((msg) => {
    const prev = prevById.get(msg.id);
    if (
      prev
      && prev.role === msg.role
      && prev.content === msg.content
      && prev.partial === msg.partial
      && prev.turnId === msg.turnId
      && prev.thinking === msg.thinking
      && prev.thinkingTokens === msg.thinkingTokens
      && (prev.tools?.length || 0) === (msg.tools?.length || 0)
      && (prev.attachmentPaths?.length || 0) === (msg.attachmentPaths?.length || 0)
      && (!prev.tools?.length || JSON.stringify(prev.tools) === JSON.stringify(msg.tools))
      && (!prev.attachmentPaths?.length || JSON.stringify(prev.attachmentPaths) === JSON.stringify(msg.attachmentPaths))
    ) {
      reusedAny = true;
      return prev;
    }
    return msg;
  });
  if (reusedAny && merged.length === previous.length && merged.every((m, i) => m === previous[i])) {
    return previous;
  }
  return reusedAny ? merged : next;
}

function boardEditReview(version: PlanningBoardVersion, content: string): string {
  const nodes = new Map(flattenBoard(version.board.sections).map(({ section, item }) => [
    item ? 'item:' + item.id : 'section:' + section.id, item ?? section,
  ]));
  const edits = JSON.parse(content) as Array<{ op?: string; target?: 'board' | 'section' | 'item'; id?: string; changes?: Record<string, unknown>; sectionId?: string; parentId?: string }>;
  return JSON.stringify(edits.map((edit) => {
    const { op, target, id, changes } = edit;
    if (op && op !== 'update') {
      return { op, ...(target ? { target } : {}), ...(id ? { id } : {}), ...(edit.sectionId ? { sectionId: edit.sectionId } : {}), ...(edit.parentId ? { parentId: edit.parentId } : {}) };
    }
    const node = target === 'board' ? version.board : nodes.get(target + ':' + id);
    const values = node as unknown as Record<string, unknown> | undefined;
    return { target, id, ...(values && changes
      ? { fields: Object.fromEntries(Object.keys(changes).map(field => [field, values[field] ?? null])) }
      : { missing: true }) };
  }), null, 2);
}
const fileMime = (file: File) => ({ md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', pdf: 'application/pdf' }[file.name.split('.').pop()?.toLowerCase() || ''] || file.type);

export const PlanningMessageRow = memo(function PlanningMessageRow({
  message,
  showAuthor,
  proposals,
  running,
  activeTurnId,
  failedUpdateTurnId,
  busy,
  workspaceId,
  planId,
  workspacePath,
  allTools,
  openArtifact,
  onOpenArtifact,
  onPreviewAttachment,
  onDocumentChange,
  onLoadReview,
  onResolveArtifact,
  onOpenSubagent,
}: {
  message: PlanningChatMessage;
  showAuthor: boolean;
  proposals: PlanningChatProposal[];
  running: boolean;
  activeTurnId: string | null;
  failedUpdateTurnId?: string;
  busy: boolean;
  workspaceId: string;
  planId: string;
  workspacePath: string;
  allTools: ManualToolItem[] | undefined;
  openArtifact: ManualToolArtifact | null;
  onOpenArtifact: (artifact: ManualToolArtifact | null) => void;
  onPreviewAttachment: (path: string) => void;
  onDocumentChange: (path: string) => void;
  onLoadReview: (proposal: PlanningChatProposal) => void;
  onOpenSubagent?: (conversationId:string,label?:string)=>void;
  onResolveArtifact: (messageTools: ManualToolItem[] | undefined, path: string) => void;
}) {
  const { t } = useI18n();
  const rejectedUpdateBlock = isRejectedPlanUpdateMessage(message, failedUpdateTurnId);
  const text = useMemo(
    () => (message.role === 'assistant' ? planningChatDisplayText(message.content) : message.content),
    [message.role, message.content],
  );
  const { images, galleryImages } = useMemo(() => {
    if (message.role !== 'assistant') return { images: [], galleryImages: [] };
    const all = extractChatImages(text);
    if (!all.length) return { images: all, galleryImages: all };
    const embedded = extractEmbeddedMarkdownImagePaths(text);
    const filtered = embedded.size
      ? all.filter(img => {
          const lower = img.path.toLowerCase();
          if (embedded.has(lower)) return false;
          const planningPath = extractPlanningAssetPath(img.path)?.toLowerCase();
          return !planningPath || !embedded.has(planningPath);
        })
      : all;
    return { images: all, galleryImages: filtered };
  }, [message.role, text]);
  const hasProcess = message.role === 'assistant' && Boolean(message.thinking?.trim() || message.tools?.length);
  const handleFileLink = useCallback(
    (path: string) => onResolveArtifact(message.tools, path),
    [message.tools, onResolveArtifact],
  );
  const handleImageLink = useCallback(
    (path: string) => {
      const clean = normalizeImagePath(path);
      const target = images.find(image => image.path === path || image.path === clean || normalizeImagePath(image.path) === clean);
      if (target && /^assets[/\\]/i.test(target.path)) {
        onPreviewAttachment(target.path.replace(/\\/g, '/'));
      }
    },
    [images, onPreviewAttachment],
  );
  void allTools;
  if (isRepairRequest(message)) return <details data-chat-message className="rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground">
    <summary className="cursor-pointer font-medium">{t('Plan repair request')}</summary>
    <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{message.content}</p>
  </details>;
  return (
    <article data-chat-message className={message.role === 'user' ? 'ml-auto max-w-[90%] rounded-xl bg-secondary px-4 py-3' : `min-w-0 space-y-2${showAuthor ? '' : ' !mt-3'}`}>
      {showAuthor && <p className={`text-[11px] font-medium text-muted-foreground ${message.role === 'user' ? 'mb-2' : ''}`}>{message.role === 'user' ? t('You') : message.role === 'assistant' ? t('Assistant') : t('Activity')}{message.partial && running && message.turnId === activeTurnId ? ` · ${t('Writing')}` : ''}</p>}
      {hasProcess && <AssistantTurnProcess onOpenSubagent={onOpenSubagent} thinking={message.thinking} thinkingTokens={message.thinkingTokens} tools={message.tools} cwd={workspacePath} openArtifact={openArtifact} onOpenArtifact={onOpenArtifact} />}
      {text && (message.role === 'assistant' ? <div className="atris-chat-prose min-w-0 [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
        <MarkdownContent content={text} cwd={workspacePath} workspaceId={workspaceId} planId={planId} onLocalImageLink={images.length ? handleImageLink : undefined} onLocalFileLink={handleFileLink} />
        {galleryImages.length > 0 && <ChatImageGallery images={galleryImages} workspaceId={workspaceId} planId={planId} />}
      </div> : <p className={`whitespace-pre-wrap [overflow-wrap:anywhere] ${message.role === 'user' ? 'atris-chat-prose' : 'text-xs leading-relaxed text-muted-foreground'}`}>{text}</p>)}
      {!!message.attachmentPaths?.length && (
        <div aria-label={t('Sent attachments')} className={`flex flex-wrap gap-2 ${message.role === 'user' ? 'mt-2' : ''}`}>
          {message.attachmentPaths.map(path => {
            const isImage = /\.(png|jpe?g|webp|gif|svg)$/i.test(path);
            if (isImage) {
              return (
                <SentPlanningImageThumb
                  key={path}
                  workspaceId={workspaceId}
                  planId={planId}
                  path={path}
                  onPreview={() => onPreviewAttachment(path)}
                />
              );
            }
            return (
              <button
                type="button"
                key={path}
                onClick={() => onPreviewAttachment(path)}
                className="flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileText className="h-3 w-3 shrink-0" />
                <span className="truncate">{path.split('/').pop()}</span>
              </button>
            );
          })}
        </div>
      )}
      {message.role === 'assistant' && !text && !hasProcess && message.partial && running && <p className="text-xs text-muted-foreground">{t('Preparing document update…')}</p>}
      {rejectedUpdateBlock && (
        <p className="inline-flex items-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1 text-xs text-destructive">
          {t('Document update block rejected — see error details below')}
        </p>
      )}
      {message.role === 'assistant' && proposals.map(proposal => <div key={proposal.id} className="min-w-0 rounded-lg border border-border bg-card p-3">
        <div className="flex items-center gap-2"><FileText className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 break-all text-xs font-medium">{proposal.path}</span>{proposal.status === 'applied' && <Check className="size-3.5 shrink-0 text-primary" />}</div>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{proposal.status === 'applied' ? proposal.path === 'board.json' ? t('Board updated') : t('Document updated') : proposal.status === 'conflict' ? t('Changed while the assistant was working. Compare before applying.') : t('Update pending')}</p>
        <div className="mt-2 flex flex-wrap gap-2"><Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => onDocumentChange(proposal.path)}>{proposal.path === 'board.json' ? t('Show board') : t('Show in document')}</Button>{proposal.status !== 'applied' && <Button variant="outline" size="sm" className="h-7 px-2" disabled={running || busy} onClick={() => onLoadReview(proposal)}>{t('Review update')}</Button>}</div>
      </div>)}
    </article>
  );
});

function SentPlanningImageThumb({
  workspaceId,
  planId,
  path,
  onPreview,
}: {
  workspaceId: string;
  planId: string;
  path: string;
  onPreview: () => void;
}) {
  const { t } = useI18n();
  const { url } = usePlanningMediaUrl(workspaceId, planId, path);
  const name = path.split('/').pop() || path;
  return (
    <button
      type="button"
      onClick={onPreview}
      aria-label={t('Preview {name}', { name })}
      title={name}
      className="group relative block overflow-hidden rounded-xl border border-border/80 bg-card/80 transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {url ? (
        <img
          src={url}
          alt={name}
          loading="lazy"
          decoding="async"
          className="h-24 w-auto max-w-[180px] object-cover transition-transform duration-150 group-hover:scale-[1.02]"
        />
      ) : (
        <span className="flex h-20 w-24 items-center justify-center bg-muted/40 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
        </span>
      )}
      <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-md bg-background/85 p-1 text-foreground opacity-0 shadow-xs transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
        <Maximize2 className="h-3 w-3" />
      </span>
    </button>
  );
}

function samePlanningChatState(a: PlanningChatState | undefined, b: PlanningChatState): boolean {
  if (!a) return false;
  return a.revision === b.revision
    && a.status === b.status
    && a.turnId === b.turnId
    && a.activity === b.activity
    && a.error === b.error
    && (a.queue?.length || 0) === (b.queue?.length || 0)
    && (a.approvals?.length || 0) === (b.approvals?.length || 0)
    && (a.questions?.length || 0) === (b.questions?.length || 0)
    && (a.modifiedPaths?.length || 0) === (b.modifiedPaths?.length || 0)
    && (!a.queue?.length || JSON.stringify(a.queue) === JSON.stringify(b.queue))
    && (!a.approvals?.length || JSON.stringify(a.approvals) === JSON.stringify(b.approvals))
    && (!a.questions?.length || JSON.stringify(a.questions) === JSON.stringify(b.questions))
    && (!a.modifiedPaths?.length || JSON.stringify(a.modifiedPaths) === JSON.stringify(b.modifiedPaths));
}

/** Keying the session isolates in-flight responses, scroll position, and review dialogs. */
export function PlanningChat(props: PlanningChatProps) {
  return <PlanningChatTabs key={planningChatKey(props.workspaceId, props.planId)} {...props} />;
}

function readHiddenLinks(key: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

function PlanningChatTabs({ workspaceId, planId, onDocumentChange, onClose, onExpand, expanded, readOnly = false }: PlanningChatProps) {
  const { t } = useI18n();
  const planKey = planningChatKey(workspaceId, planId);
  const selectedId = usePlanningChatStore(state => state.activeByPlan[planKey]);
  const {isTurkish: tr} = useI18n();
  const [deleting,setDeleting] = useState<{id:string;title:string;external:boolean}>();
  const [deleteError,setDeleteError] = useState('');
  const [conversations, setConversations] = useState<PlanningConversation[]>([]);
  const [loading, setLoading] = useState(true); const [error, setError] = useState('');
  const [adding, setAdding] = useState(false); const [pending, setPending] = useState(false);
  const [closing, setClosing] = useState<PlanningConversation>(); const [renaming, setRenaming] = useState<PlanningConversation>(); const [title, setTitle] = useState('');
  const [statuses, setStatuses] = useState<Record<string, string>>({});
  const alive = useRef(true); const busy = useRef(false); const latestRequest = useRef(0);
  const base = `/planning/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/chat/conversations`;
  const open = conversations.filter(item => !item.closedAt);
  const openIds = open.map(item => item.id).join(',');
  const closed = conversations.filter(item => item.closedAt);
  // Persist visibility separately from authorization. Closing a tab keeps shared connections alive.
  const hiddenKey = 'atris-planning-mcp-hidden:' + planKey;
  const [hidden, setHidden] = useState(() => readHiddenLinks(hiddenKey));
  const mcpLinks = useMcpLinks(workspaceId)
    .filter(link => link.kind === 'planning' && link.workspaceId === workspaceId && link.planId === planId)
    .map(link => ({ id: 'mcp:' + link.id, title: link.title, link }));
  const openTabs = [...open, ...mcpLinks.filter(item => !hidden.includes(item.id))];
  const removedKey = 'atris-planning-mcp-removed:' + planKey;
  const [removed,setRemoved] = useState(()=>readHiddenLinks(removedKey));
  const closedTabs = [...closed, ...mcpLinks.filter(item => hidden.includes(item.id) && !removed.includes(item.id))];
  const tab = openTabs.find(item => item.id === selectedId) ?? openTabs[0];
  const selected = tab && 'runtimeType' in tab ? tab : undefined;
  const external = tab && 'link' in tab ? tab.link : undefined;
  const draftKey = planningChatKey(workspaceId, planId, tab?.id);
  const externalDraft = usePlanningChatStore(state => external ? state.plans[draftKey]?.draft : undefined);
  const selectTab = (id: string) => usePlanningChatStore.getState().select(planKey, id);
  const setHiddenLinks = (ids: string[]) => {
    setHidden(ids);
    try { localStorage.setItem(hiddenKey, JSON.stringify(ids)); } catch { /* Session-only visibility. */ }
  };
  const showLink = (link: McpLink) => {
    if (!alive.current || link.kind !== 'planning' || link.workspaceId !== workspaceId || link.planId !== planId) return;
    const id = 'mcp:' + link.id;
    const store = usePlanningChatStore.getState();
    const initial = store.plans[planKey];
    if (!tab && !hidden.includes(id) && initial?.draft) {
      store.update(planningChatKey(workspaceId, planId, id), { draft: initial.draft, editContext: initial.editContext });
    }
    if (removed.includes(id)) {
      const next = removed.filter(value=>value!==id);
      setRemoved(next);
      try { localStorage.setItem(removedKey,JSON.stringify(next)); } catch { /* Session only */ }
    }
    setHiddenLinks(hidden.filter(value => value !== id));
    selectTab(id);
    setAdding(false);
  };
  const hideLink = (id: string) => {
    setHiddenLinks([...hidden, id]);
    if (tab?.id === id) selectTab(openTabs.find(item => item.id !== id)?.id ?? '');
  };
  const externalSetup = (cancel: () => void) => (
    <McpSetup workspaceId={workspaceId} kind="planning" planId={planId} onCreated={showLink} onCancel={cancel} />
  );
  const onMcpCompleted = useCallback((name: string, path?: string) => {
    if (name === 'board_edit') onDocumentChange('board.json');
    if (name === 'plan_patch' || name === 'plan_repair') onDocumentChange(path || 'plan.md');
  }, [onDocumentChange]);
  const refresh = useCallback(async () => {
    const generation = ++latestRequest.current;
    try { const result = await apiRequest<PlanningConversation[]>(base, { cache: 'no-store' }); if (alive.current && generation === latestRequest.current) { setConversations(result); setLoading(false); setError(''); } }
    catch (cause) { if (alive.current && generation === latestRequest.current) { setError(errorText(cause)); setLoading(false); } }
  }, [base]);
  useEffect(() => { alive.current = true; void refresh(); const tick = () => { if (document.visibilityState === 'visible') void refresh(); }; const timer = setInterval(tick, 8_000); window.addEventListener('focus', tick); return () => { alive.current = false; latestRequest.current++; clearInterval(timer); window.removeEventListener('focus', tick); }; }, [refresh]);
  useEffect(() => {
    const ids = openIds.split(',').filter(id => id && id !== selected?.id && statuses[id] === 'running');
    if (!ids.length) return;
    let disposed = false; let polling = false; const controller = new AbortController();
    const poll = async () => {
      if (polling || document.visibilityState === 'hidden') return;
      polling = true;
      try { await Promise.all(ids.map(async id => { try { const state = await apiRequest<PlanningChatState>(`${base}/${encodeURIComponent(id)}`, { signal: controller.signal, cache: 'no-store' }); if (!disposed) setStatuses(previous => previous[id] === state.status ? previous : { ...previous, [id]: state.status }); } catch { /* Preserve the last observed state until the runtime reconnects. */ } })); }
      finally { polling = false; }
    };
    void poll(); const timer = setInterval(() => void poll(), 1_500);
    return () => { disposed = true; controller.abort(); clearInterval(timer); };
  }, [base, openIds, selected?.id, statuses]);
  useEffect(() => {
    // The independent MCP and native lists may finish in either order.
    if (tab && !loading && !selectedId?.startsWith('mcp:') && tab.id !== selectedId) usePlanningChatStore.getState().select(planKey, tab.id);
  }, [tab?.id, selectedId, planKey, loading]);
  useEffect(() => {
    if (tab) document.getElementById('planning-tab-' + tab.id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab?.id]);
  useEffect(() => { if (selected && selected.id !== 'default') usePlanningChatStore.getState().update(planKey, { catalogId: selected.catalogId, reasoning: selected.reasoning || '' }); }, [selected?.id, selected?.catalogId, selected?.reasoning, planKey]);
  const merge = useCallback((conversation: PlanningConversation) => { latestRequest.current++; setConversations(items => [...items.filter(item => item.id !== conversation.id), conversation].sort((a, b) => a.createdAt.localeCompare(b.createdAt))); }, []);
  const create = async (model: DiscoveredModel, reasoning?: string) => {
    const fingerprint = JSON.stringify([workspaceId, planId, model.catalogId, reasoning]);
    const id = usePlanningChatStore.getState().prepareCreation(fingerprint);
    const conversation = await apiRequest<PlanningConversation>(base, { method: 'POST', body: JSON.stringify({ id, catalogId: model.catalogId, ...(reasoning ? { reasoning } : {}), title: `${planningCliName(model.runtimeType)} chat` }) });
    if (!alive.current) return;
    const initial = usePlanningChatStore.getState().plans[planKey];
    if (!tab && initial?.draft) usePlanningChatStore.getState().update(planningChatKey(workspaceId, planId, conversation.id), { draft: initial.draft, editContext: initial.editContext });
    merge(conversation); usePlanningChatStore.getState().select(planKey, conversation.id); usePlanningChatStore.getState().acknowledgeCreation(fingerprint, id); setAdding(false);
  };
  const patch = async (conversation: PlanningConversation, values: Record<string, unknown>) => {
    const result = await apiRequest<PlanningConversation>(`${base}/${encodeURIComponent(conversation.id)}`, { method: 'PATCH', body: JSON.stringify(values) });
    if (alive.current) merge(result);
    return result;
  };
  const deleteClosed = async () => {
    if (!deleting || busy.current) return;
    busy.current = true;
    setPending(true);
    setDeleteError('');
    try {
      if (deleting.external) {
        const next = [...removed,deleting.id];
        localStorage.setItem(removedKey,JSON.stringify(next));
        setRemoved(next);
      } else {
        await apiRequest(`${base}/${encodeURIComponent(deleting.id)}`,{method:'DELETE'});
        if (!alive.current) return;
        latestRequest.current++;
        setConversations(items=>items.filter(item=>item.id!==deleting.id));
        const key = planningChatKey(workspaceId,planId,deleting.id);
        usePlanningChatStore.setState(state=>{
          const plans = {...state.plans}, files = {...state.files}, staged = {...state.staged};
          delete plans[key]; delete files[key]; delete staged[key];
          return {plans,files,staged};
        });
      }
      setDeleting(undefined);
    } catch (cause) {
      if (alive.current) setDeleteError(errorText(cause));
    } finally {
      busy.current=false;
      if (alive.current) setPending(false);
    }
  };
  const close = async (conversation: PlanningConversation, stopFirst = false) => {
    if (busy.current) return;
    busy.current = true; setPending(true); setError('');
    try {
      if (stopFirst) await apiRequest(`${base}/${encodeURIComponent(conversation.id)}/stop`, { method: 'POST', body: '{}' });
      await patch(conversation, { closed: true }); if (alive.current) setClosing(undefined);
    } catch (cause) { if (alive.current) { if (cause instanceof ApiError && cause.status === 409) setClosing(conversation); else setError(errorText(cause)); } }
    finally { busy.current = false; if (alive.current) setPending(false); }
  };
  const onState = useCallback((id: string, status: string) => setStatuses(previous => previous[id] === status ? previous : { ...previous, [id]: status }), []);
  return <aside aria-label={t('Planning assistant')} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl bg-background text-foreground">
    <header className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border/70 px-4">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Sparkles className="h-3.5 w-3.5" /></span>
      <h2 className="min-w-0 flex-1 truncate text-xs font-semibold">{t('Plan assistant')}</h2>
      {readOnly && (
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
          {t('Read-only')}
        </span>
      )}
      <span className="text-[10px] tabular-nums text-muted-foreground">{openTabs.length ? (openTabs.length === 1 ? t('{count} chat', { count: openTabs.length }) : t('{count} chats', { count: openTabs.length })) : t('Choose an agent')}</span>
      {(selected || closed.length > 0) && <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('Chat actions')}><MoreHorizontal className="h-3.5 w-3.5" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end" className="max-h-80 w-60 overflow-y-auto">{selected && <DropdownMenuItem onSelect={() => { setRenaming(selected); setTitle(selected.title); }}>{t('Rename chat')}</DropdownMenuItem>}{closed.length > 0 && <><DropdownMenuSeparator /><DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t('Closed chats · history is kept')}</DropdownMenuLabel>{closed.map(item => <DropdownMenuItem key={item.id} onSelect={() => { void patch(item, { closed: false }).then(() => usePlanningChatStore.getState().select(planKey, item.id)).catch(cause => setError(errorText(cause))); }}><History className="h-3.5 w-3.5" /><span className="truncate">{item.title}</span></DropdownMenuItem>)}</>}</DropdownMenuContent></DropdownMenu>}
      {onExpand && <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={expanded ? t('Collapse assistant') : t('Expand assistant')} onClick={onExpand}>{expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}</Button>}
      {onClose && <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={t('Close assistant')} onClick={onClose}><X className="h-3.5 w-3.5" /></Button>}
    </header>
    {(openTabs.length > 0 || closedTabs.length > 0) && (
      <div className="flex shrink-0 items-end gap-1 border-b border-border bg-muted/35 px-2 pt-2">
        <div role="tablist" aria-label={t('Planning chats')} className="flex min-w-0 flex-1 items-end gap-1 overflow-x-auto">
          {openTabs.map((conversation, index) => (
            <div
              key={conversation.id}
              className={`group relative flex min-w-24 max-w-44 shrink-0 items-center rounded-t-xl border border-b-0 ${
                tab?.id === conversation.id
                  ? 'border-border bg-background text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-muted/70'
              }`}
            >
              <button
                type="button"
                role="tab"
                id={`planning-tab-${conversation.id}`}
                aria-selected={tab?.id === conversation.id}
                aria-controls={`planning-chat-${conversation.id}`}
                tabIndex={tab?.id === conversation.id ? 0 : -1}
                title={'link' in conversation ? `${conversation.title} · MCP · ${conversation.link.connected ? t('Connected') : conversation.link.status}` : `${conversation.title} · ${planningCliName(conversation.runtimeType)} · ${t('Double click to rename')}`}
                className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-tl-xl pl-3 pr-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => selectTab(conversation.id)}
                onDoubleClick={() => {
                  if ('link' in conversation) return;
                  setRenaming(conversation);
                  setTitle(conversation.title);
                }}
                onKeyDown={event => {
                  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    const nextIndex =
                      event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                        ? openTabs.length - 1
                        : (index + (event.key === 'ArrowRight' ? 1 : -1) + openTabs.length) % openTabs.length;
                    selectTab(openTabs[nextIndex].id);
                    document.getElementById(`planning-tab-${openTabs[nextIndex].id}`)?.focus();
                  }
                }}
              >
                {'link' in conversation
                  ? <Unplug aria-label={t('External MCP')} className={`size-3.5 shrink-0 ${conversation.link.connected ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}`} />
                  : <RuntimeBrandIcon runtimeId={conversation.runtimeType} className="h-3.5 w-3.5 shrink-0" />}
                <span className="truncate">{conversation.title}</span>
                {statuses[conversation.id] === 'running' && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />}
              </button>
              <button
                type="button"
                aria-label={t('Close {title}', { title: conversation.title })}
                disabled={pending}
                title={'link' in conversation ? t('Close tab · connection stays available in Integrations') : t('Close tab · history is kept')}
                className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md opacity-60 transition-opacity hover:bg-accent hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => 'link' in conversation ? hideLink(conversation.id) : void close(conversation)}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          {!openTabs.length && (
            <span className="pb-2 text-xs text-muted-foreground">{t('All chats closed. Reopen below or add a new chat.')}</span>
          )}
        </div>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="mb-0.5 h-8 w-8 shrink-0 rounded-lg"
          aria-label={t('New planning chat')}
          title={t('New chat · choose an agent')}
          onClick={() => setAdding(true)}
        >
          <Plus className="h-4 w-4" />
        </Button>
        {closedTabs.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mb-0.5 h-8 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                aria-label={t('Reopen closed chat')}
                title={t('Reopen closed chat')}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t('Closed ({count})', { count: closedTabs.length })}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t('Reopen closed chat')}</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {closedTabs.map(item => <div className="flex items-center gap-1" key={item.id}>
                <DropdownMenuItem className="min-w-0 flex-1" disabled={pending}
                  onSelect={() => {
                    if ('link' in item) showLink(item.link);
                    else void patch(item,{closed:false}).then(()=>selectTab(item.id)).catch(cause=>setError(errorText(cause)));
                  }}>
                  {'link' in item ? <Unplug className="size-3.5 shrink-0" /> : <RuntimeBrandIcon runtimeId={item.runtimeType} className="size-3.5 shrink-0" />}
                  <span className="flex-1 truncate">{item.title}</span>
                  <RotateCcw className="size-3 shrink-0 opacity-70" />
                </DropdownMenuItem>
                <DropdownMenuItem disabled={pending} className="size-8 shrink-0 justify-center text-muted-foreground focus:text-destructive"
                  aria-label={('link' in item ? (tr?'Listeden kaldır':'Remove from list') : (tr?'Sohbeti sil':'Delete chat'))+' · '+item.title}
                  onSelect={()=>{setDeleteError('');setDeleting({id:item.id,title:item.title,external:'link' in item});}}>
                  <Trash2 className="size-3.5" />
                </DropdownMenuItem>
              </div>)}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    )}
    {error && (
      <div role="alert" className="flex shrink-0 items-start justify-between gap-2 border-b border-border bg-destructive/5 px-4 py-2 text-xs leading-5 text-destructive">
        <span>{error}</span>
        <button type="button" aria-label={t('Retry loading chats')} onClick={() => void refresh()}>
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>
    )}
    {external ? (
      <div role="tabpanel" id={'planning-chat-' + tab.id} aria-labelledby={'planning-tab-' + tab.id} className="flex min-h-0 flex-1">
        <ExternalMcpChat key={external.id} id={external.id} title={external.title} mode={external.mode}
          compact onCompleted={onMcpCompleted} externalDraft={externalDraft}
          onDraftAccepted={() => {
            const store = usePlanningChatStore.getState();
            if (store.plans[draftKey]?.draft === externalDraft) store.update(draftKey, { draft: '', editContext: undefined });
          }} />
      </div>
    ) : loading ? (
      <div role="status" className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />{t('Loading your chats…')}
      </div>
    ) : selected ? (
      <PlanningChatSession
        key={planningChatKey(workspaceId, planId, selected.id)}
        workspaceId={workspaceId}
        planId={planId}
        readOnly={readOnly}
        conversation={selected}
        conversations={open}
        onDocumentChange={onDocumentChange}
        onPatch={values => patch(selected, values)}
        onIndependent={create}
        onState={onState}
      />
    ) : (
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
        {closed.length > 0 && (
          <div className="mb-6 rounded-xl border border-border bg-card p-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold">{t('Closed chats')}</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {closed.length === 1
                    ? t('{count} closed conversation preserved. Reopen anytime to continue.', { count: closed.length })
                    : t('{count} closed conversations preserved. Reopen anytime to continue.', { count: closed.length })}
                </p>
              </div>
            </div>
            <div className="mt-3 divide-y divide-border/60">
              {closed.map(item => (
                <div key={item.id} className="flex items-center justify-between py-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <RuntimeBrandIcon runtimeId={item.runtimeType} className="h-4 w-4 shrink-0" />
                    <span className="truncate font-medium">{item.title}</span>
                    <span className="text-[10px] text-muted-foreground">({planningCliName(item.runtimeType)})</span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1.5 px-2.5 text-xs"
                    onClick={() => {
                      void patch(item, { closed: false })
                        .then(() => usePlanningChatStore.getState().select(planKey, item.id))
                        .catch(cause => setError(errorText(cause)));
                    }}
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t('Reopen')}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="mb-6">
          <h3 className="text-base font-semibold tracking-tight">{t('Start with your preferred agent.')}</h3>
          <p className="mt-2 text-xs leading-6 text-muted-foreground">{t('Each agent has its own chat history alongside your plan and research.')}</p>
        </div>
        <PlanningCliSetup onCreate={create} externalSetup={externalSetup} />
      </div>
    )}
    <Dialog open={adding} onOpenChange={setAdding}><DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-lg"><DialogHeader><DialogTitle>{t('New planning chat')}</DialogTitle><DialogDescription>{t('Choose a model or connect an external agent to this plan.')}</DialogDescription></DialogHeader><div className="min-h-0 overflow-y-auto"><PlanningCliSetup onCreate={create} externalSetup={externalSetup} onCancel={() => setAdding(false)} initialRuntime={selected?.runtimeType} /></div></DialogContent></Dialog>
    <Dialog open={!!deleting} onOpenChange={value=>{if (!value && !pending) setDeleting(undefined);}}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{deleting?.external ? (tr?'Listeden kaldırılsın mı?':'Remove from list?') : (tr?'Kapalı sohbet silinsin mi?':'Delete closed chat?')}</DialogTitle>
          <DialogDescription className="break-words">
            <strong>{deleting?.title}</strong> · {deleting?.external
              ? (tr?'MCP bağlantısı ve geçmişi korunur.':'The MCP connection and its history will be kept.')
              : (tr?'Sohbet geçmişi kalıcı olarak silinir. Plan belgeleri korunur.':'This permanently deletes chat history. Plan documents are kept.')}
          </DialogDescription>
        </DialogHeader>
        {deleteError && <p role="alert" className="text-xs text-destructive">{deleteError}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={()=>setDeleting(undefined)}>{t('Cancel')}</Button>
          <Button variant="destructive" disabled={pending} onClick={()=>void deleteClosed()}>
            {deleting?.external ? (tr?'Kaldır':'Remove') : (tr?'Sil':'Delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(closing)} onOpenChange={value => { if (!value && !pending) setClosing(undefined); }}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{t('Stop and close this chat?')}</DialogTitle><DialogDescription>{t('{title} is still working. Stopping keeps its conversation and any completed document updates.', { title: closing?.title ?? '' })}</DialogDescription></DialogHeader><DialogFooter><Button variant="outline" disabled={pending} onClick={() => setClosing(undefined)}>{t('Keep working')}</Button><Button disabled={pending} onClick={() => closing && void close(closing, true)}>{pending && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}{t('Stop and close')}</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={Boolean(renaming)} onOpenChange={value => { if (!value && !pending) setRenaming(undefined); }}><DialogContent className="sm:max-w-md"><DialogHeader><DialogTitle>{t('Rename chat')}</DialogTitle><DialogDescription>{t('Keep this conversation easy to find.')}</DialogDescription></DialogHeader><form onSubmit={event => { event.preventDefault(); if (!renaming || !title.trim() || busy.current) return; busy.current = true; setPending(true); void patch(renaming, { title: title.trim() }).then(() => setRenaming(undefined)).catch(cause => setError(errorText(cause))).finally(() => { busy.current = false; setPending(false); }); }}><Input aria-label={t('Chat name')} value={title} onChange={event => setTitle(event.target.value)} maxLength={200} autoFocus /><DialogFooter className="mt-4"><Button type="submit" disabled={pending || !title.trim()}>{t('Save name')}</Button></DialogFooter></form></DialogContent></Dialog>
  </aside>;
}

interface PlanningChatSessionProps extends Pick<PlanningChatProps, 'workspaceId' | 'planId' | 'onDocumentChange' | 'readOnly'> {
  conversation: PlanningConversation; conversations: PlanningConversation[];
  onPatch: (patch: Record<string, unknown>) => Promise<PlanningConversation>;
  onIndependent: (model: DiscoveredModel, reasoning?: string) => Promise<void>;
  onState: (id: string, status: string) => void;
}
function PlanningChatSession({ workspaceId, planId, onDocumentChange, readOnly = false, conversation, conversations, onPatch, onIndependent, onState }: PlanningChatSessionProps) {
  const { t } = useI18n();
  const key = planningChatKey(workspaceId, planId, conversation.id);
  const preferences = usePlanningChatStore(state => state.plans[key] || EMPTY_PLANNING_CHAT);
  const update = usePlanningChatStore(state => state.update);
  const models = useAccountStore(state => state.discoveredModels);
  const availableModels = models.filter(model => model.available && model.availability === 'available'
    && model.source !== 'cached' && ['codex', 'claude_code', 'opencode', 'antigravity'].includes(model.runtimeType));
  const model = availableModels.find(item => item.catalogId === conversation.catalogId);
  const reasoning = conversation.reasoning;
  const files = usePlanningChatStore(state => state.files[key] || EMPTY_FILES);
  const [chat, setChat] = useState<PlanningChatState | undefined>(() => getCachedPlanningChat(key));
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [workspaceTrusted, setWorkspaceTrusted] = useState<boolean>(true);
  const [trustCheckPath, setTrustCheckPath] = useState<string>('');
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState<string>();
  const [review, setReview] = useState<Review>();
  const [attachmentPreview, setAttachmentPreview] = useState<string>();
  const [openArtifact, setOpenArtifact] = useState<SharedToolArtifact | null>(null);
  const [artifactHistory, setArtifactHistory] = useState<SharedToolArtifact[]>([]);

  const [workerTarget,setWorkerTarget] = useState<{conversationId:string;label:string}>();
  const openWorker = useCallback((conversationId:string,label?:string)=>{
    setWorkerTarget({conversationId,label:label || 'Worker'});
  },[]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  const artifactLookup = useRef(0);
  const workspacePath = useWorkspaceStore(state => state.workspaces.find(w => w.id === workspaceId)?.path || '');
  const [historyAnchor, setHistoryAnchor] = useState<string>();
  const root = useRef<HTMLElement>(null);
  const scroll = useChatHistoryScroll(key);
  const alive = useRef(true);
  const actionBusy = useRef(false);
  const reviewLoad = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const latest = useRef<PlanningChatState | undefined>(getCachedPlanningChat(key));
  const onChange = useRef(onDocumentChange);
  onChange.current = onDocumentChange;
  const base = `/planning/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/chat/conversations/${encodeURIComponent(conversation.id)}`;
  const running = chat?.status === 'running';
  const canSend = Boolean(chat && model && (preferences.draft.trim() || files.length) && !busy);

  useEffect(() => {
    update(key, { catalogId: conversation.catalogId, reasoning: conversation.reasoning || '' });
  }, [key, conversation.catalogId, conversation.reasoning, update]);
  useEffect(() => { if (chat) onState(conversation.id, chat.status); }, [chat?.status, conversation.id, onState]);

  const trustableRuntime = conversation.runtimeType === 'antigravity' || conversation.runtimeType === 'codex'
    ? conversation.runtimeType
    : null;
  useEffect(() => {
    if (!trustableRuntime || !workspaceId) {
      setWorkspaceTrusted(true);
      setTrustCheckPath('');
      return;
    }
    let cancelled = false;
    void apiRequest<{ trusted: boolean; path: string }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/trust?runtimeType=${encodeURIComponent(trustableRuntime)}`,
      { cache: 'no-store' },
    )
      .then((res) => {
        if (cancelled) return;
        setWorkspaceTrusted(Boolean(res?.trusted));
        setTrustCheckPath(res?.path || workspacePath);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceTrusted(true);
      });
    return () => { cancelled = true; };
  }, [workspaceId, trustableRuntime, workspacePath]);

  useEffect(() => {
    alive.current = true;
    const pending = controllers.current;
    return () => { alive.current = false; pending.forEach(controller => controller.abort()); pending.clear(); };
  }, []);

  const accept = useCallback((state: PlanningChatState) => {
    if (!alive.current || (latest.current && state.revision < latest.current.revision)) return;
    if (samePlanningChatState(latest.current, state)) {
      setLoadError(undefined);
      return;
    }
    const previous = latest.current;
    const sharedMessages = shareUnchangedMessages(previous?.messages, state.messages);
    const nextState = sharedMessages === state.messages ? state : { ...state, messages: sharedMessages };
    latest.current = nextState;
    touchCachedPlanningChat(key, nextState);
    setChat(nextState);
    setLoadError(undefined);
    const store = usePlanningChatStore.getState();
    for (const input of store.plans[key]?.attempts || []) {
      if (!state.messages.some(message => message.clientMessageId === input.id)) continue;
      const sentFiles = (store.staged[key] || []).filter(item => input.attachmentPaths?.includes(item.path)).map(item => item.file);
      store.acknowledge(key, input); store.clearSentFiles(key, sentFiles);
    }
    if (previous) {
      const notified = new Set<string>();
      for (const proposal of state.proposals) {
        if (proposal.status === 'applied' && !previous.proposals.some(item => item.id === proposal.id && item.revision === proposal.revision && item.status === 'applied')) {
          notified.add(proposal.path);
          onChange.current(proposal.path);
        }
      }
      if (state.status !== 'running' && state.modifiedPaths?.length && (previous.turnId !== state.turnId || previous.status !== state.status)) {
        for (const modifiedPath of state.modifiedPaths) {
          if (!notified.has(modifiedPath)) onChange.current(modifiedPath);
        }
      }
    }
  }, [key]);

  const request = useCallback(async <T,>(path: string, body?: unknown, method?: string) => {
    const controller = new AbortController();
    controllers.current.add(controller);
    try {
      return await apiRequest<T>(path, { signal: controller.signal, cache: 'no-store',
        ...(method ? { method } : {}),
        ...(body !== undefined ? { method: method || 'POST', body: JSON.stringify(body) } : {}),
      });
    } finally { controllers.current.delete(controller); }
  }, []);

  // Poll only while this selected pane is actually visible. Never overlap polls.
  useEffect(() => {
    let disposed = false;
    let inView = typeof IntersectionObserver === 'undefined';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let pollController: AbortController | undefined;
    const poll = async () => {
      if (disposed || polling || !inView || document.visibilityState === 'hidden') return;
      polling = true;
      pollController = new AbortController();
      try {
        const pollUrl = latest.current?.revision !== undefined
          ? `${base}?known=${encodeURIComponent(String(latest.current.revision))}`
          : base;
        const response = await apiRequest<PlanningChatState | { unchanged: true; revision: number }>(pollUrl, { signal: pollController.signal, cache: 'no-store' });
        if (!disposed) {
          if (response && 'unchanged' in response && response.unchanged) {
            setLoadError(undefined);
          } else {
            accept(response as PlanningChatState);
          }
        }
      } catch (error) {
        if (!disposed && !pollController.signal.aborted) setLoadError(errorText(error));
      } finally {
        polling = false;
        if (!disposed) timer = setTimeout(() => void poll(), latest.current?.status === 'running' ? 800 : 4000);
      }
    };
    const wake = () => {
      clearTimeout(timer);
      if (!inView || document.visibilityState === 'hidden') pollController?.abort();
      else void poll();
    };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
      inView = entries.some(entry => entry.isIntersecting); wake();
    });
    if (root.current) observer?.observe(root.current);
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => { disposed = true; clearTimeout(timer); pollController?.abort(); observer?.disconnect(); document.removeEventListener('visibilitychange', wake); };
  }, [base, accept]);

   const send = async (retry?: PlanningChatMessage, overrideText?: string) => {
    const trimmedOverride = overrideText?.trim() || (retry && isRepairRequest(retry)
      ? buildPlanningUpdateRepairPrompt(chat?.error, conversation.runtimeType !== 'openai_compatible')
      : undefined);
    if ((!retry && !trimmedOverride && !canSend) || !chat || !model || actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    const sentFiles = retry || trimmedOverride ? [] : [...files];
    const text = trimmedOverride || retry?.content || preferences.draft.trim() || 'Review the attached files in the context of this plan.';
    try {
      const store = usePlanningChatStore.getState();
      const recovered = !sentFiles.length ? store.plans[key]?.attempts.find(item => item.text === text && item.catalogId === model.catalogId && item.reasoning === reasoning && (!retry || JSON.stringify(item.attachmentPaths || []) === JSON.stringify(retry.attachmentPaths || []))) : undefined;
      const paths: string[] = retry?.attachmentPaths ? [...retry.attachmentPaths] : [];
      if (!recovered && sentFiles.length) {
        const uploadedPaths = new Array<string>(sentFiles.length);
        const concurrency = Math.min(3, sentFiles.length);
        let cursor = 0;
        await Promise.all(Array.from({ length: concurrency }, async () => {
          while (cursor < sentFiles.length) {
            const index = cursor++;
            const file = sentFiles[index];
            let path = usePlanningChatStore.getState().staged[key]?.find(item => item.file === file)?.path;
            if (!path) {
              const headers = runtimeHeaders({ 'Content-Type': 'application/octet-stream' });
              const token = getAuthToken(); if (token) headers.set('Authorization', `Bearer ${token}`);
              const response = await fetch(`${getApiBaseUrl()}/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/assets?filename=${encodeURIComponent(file.name)}&mimeType=${encodeURIComponent(fileMime(file))}`, { method: 'POST', headers, body: file });
              const result = await response.json(); if (!response.ok) throw new Error(result.error || t('Could not attach file.'));
              path = result.path; if (!path) throw new Error(t('The attachment did not return a saved path.'));
              usePlanningChatStore.getState().stageFile(key, file, path);
            }
            uploadedPaths[index] = path;
          }
        }));
        paths.push(...uploadedPaths);
      }
      const input: PlanningChatInput = recovered || usePlanningChatStore.getState().prepare(key, text, model.catalogId, reasoning, paths);
      const state = await request<PlanningChatState>(`${base}/messages`, input);
      // This is deliberately keyed even if the user switched plans during send.
      usePlanningChatStore.getState().acknowledge(key, input);
      usePlanningChatStore.getState().clearSentFiles(key, sentFiles);
      if (alive.current) {
        accept(state);
        if (!state.queued) scroll.jumpToLatest();
      }
    } catch (error) {
      if (alive.current) setActionError(t('{error} Your draft is kept. Retry with the same text and model to safely check this send.', { error: errorText(error) }));
    } finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const steerQueued = async (itemId: string) => {
    if (actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    try {
      const state = await request<PlanningChatState>(`${base}/queue/${encodeURIComponent(itemId)}/steer`, {});
      if (alive.current) { accept(state); scroll.jumpToLatest(); }
    } catch (error) {
      if (alive.current) setActionError(errorText(error));
    } finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const cancelQueued = async (itemId: string) => {
    if (actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    try {
      const state = await request<PlanningChatState>(`${base}/queue/${encodeURIComponent(itemId)}`, undefined, 'DELETE');
      if (alive.current) accept(state);
    } catch (error) {
      if (alive.current) setActionError(errorText(error));
    } finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const retryQueued = async (itemId: string) => {
    if (actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    try {
      const state = await request<PlanningChatState>(`${base}/queue/${encodeURIComponent(itemId)}/retry`, {});
      if (alive.current) accept(state);
    } catch (error) {
      if (alive.current) setActionError(errorText(error));
    } finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const applyModel = async (next: DiscoveredModel, independent: boolean, level?: string): Promise<boolean> => {
    setActionError(undefined);
    try {
      if (independent) await onIndependent(next, level);
      else await onPatch({ catalogId: next.catalogId, ...(level ? { reasoning: level } : {}) });
      return true;
    } catch (cause) { if (alive.current) setActionError(errorText(cause)); return false; }
  };
  // The preview has no planningScope input. Match the CLI's explicit workspace write grant.
  const permissions = <PermissionModeSelector key={key} scopeKey={key} scopeType="thread"
    runtimeType={conversation.runtimeType} role={readOnly || conversation.runtimeType === 'openai_compatible' ? 'researcher' : 'builder'} scope="planning" workspaceId={workspaceId} sessionId={conversation.id}
    planningRevision={conversation.policyRevision ?? 1} compactTrigger align="start"
    transport={conversation.runtimeType === 'codex' ? 'app-server' : conversation.runtimeType === 'opencode' ? 'http-session' : 'print'}
    initialMode={readOnly ? 'read_only' : conversation.runtimeType === 'codex' ? codexModeToUnifiedPermissionMode(conversation.codexPermissionMode)
      : conversation.permissionMode ?? (conversation.openCodeAutoApprove ? 'auto_safe' : 'supervised')}
    live={running} liveMode={readOnly ? 'read_only' : chat?.activePermissionMode} disabled={busy || readOnly} liveControlAvailable={false}
    liveControlReason={readOnly ? t('This shared plan is read-only. You can ask questions, but edits are disabled.') : t('Permission changes take effect on the next planning turn.')}
    onApplyMode={async (mode, context) => {
      if (readOnly) return;
      await onPatch({ permissionMode: mode, fullAccessConfirmation: context.fullAccessConfirmation });
    }} />;
  const replyApproval = async (id: string, turnId: string, decision: 'allow' | 'deny') => {
    if (actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    try { accept(await request<PlanningChatState>(`${base}/approvals/${encodeURIComponent(id)}/reply`, { decision, turnId })); }
    catch (cause) { if (alive.current) setActionError(errorText(cause)); }
    finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const stop = async () => {
    if (!chat?.turnId || actionBusy.current) return;
    actionBusy.current = true; setBusy(true); setActionError(undefined);
    try { accept(await request<PlanningChatState>(`${base}/stop`, { turnId: chat.turnId })); }
    catch (error) { if (alive.current) setActionError(errorText(error)); }
    finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const loadReview = async (proposal: PlanningChatProposal) => {
    const generation = ++reviewLoad.current;
    setReview({ proposal });
    try {
      let document;
      try {
        if (proposal.path === 'board.json') {
          const version = await request<PlanningBoardVersion | null>(`/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/board`);
          document = { content: version ? proposal.mode === 'edits'
            ? boardEditReview(version, proposal.content) : JSON.stringify(version.board, null, 2) : '', revision: version?.revision ?? null };
        } else document = await request<{ content: string; revision: string }>(`/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(planId)}/document?path=${encodeURIComponent(proposal.path)}`);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        document = { content: '', revision: null };
      }
      if (alive.current && reviewLoad.current === generation) setReview(current => current?.proposal.id === proposal.id ? { ...current, document } : current);
    } catch (error) {
      if (alive.current && reviewLoad.current === generation) setReview(current => current?.proposal.id === proposal.id ? { ...current, error: errorText(error) } : current);
    }
  };

  const apply = async () => {
    if (!review?.document || running || actionBusy.current) return;
    actionBusy.current = true; setBusy(true);
    const selected = review;
    try {
      const state = await request<PlanningChatState>(`${base}/updates/${encodeURIComponent(selected.proposal.id)}/apply`, { expectedRevision: selected.document!.revision });
      accept(state);
      if (alive.current) setReview(undefined);
    } catch (error) {
      if (alive.current) {
        // Invalidate the reviewed revision: a second click cannot blindly retry it.
        if (error instanceof ApiError && error.status === 409) {
          const state = (error.details as { state?: PlanningChatState } | undefined)?.state;
          if (state) accept(state);
        }
        setReview({ proposal: selected.proposal, error: t('{error} Reload the latest document and compare again before applying.', { error: errorText(error) }) });
      }
    } finally { actionBusy.current = false; if (alive.current) setBusy(false); }
  };

  const controlAgent = { ...conversation, name: planningCliName(conversation.runtimeType) };
  const dismissed = !!chat?.turnId && preferences.dismissedErrorTurn === chat.turnId;
  const failed = !dismissed && (chat?.status === 'failed' || chat?.status === 'interrupted');
  const retryMessage = failed ? [...(chat?.messages || [])].reverse().find(message => message.role === 'user' && message.turnId === chat?.turnId) : undefined;
  const updateFailure = isPlanningUpdateFailure(failed, chat?.error);
  const failedUpdateTurnId = updateFailure ? (chat?.turnId ?? undefined) : undefined;
  const trustErrorActive = Boolean(!dismissed && chat?.error && /^Folder trust is required for (Antigravity CLI|Codex CLI) in this workspace\./i.test(chat.error.trim()));
  useEffect(() => {
    if (trustErrorActive) setWorkspaceTrusted(false);
  }, [trustErrorActive]);
  const needsWorkspaceTrust = Boolean(trustableRuntime && !workspaceTrusted);
  const trustCardRuntime = trustableRuntime || 'antigravity';
  const trustCardPath = trustCheckPath || workspacePath;
  const visibleChatError = !dismissed && !trustErrorActive ? chat?.error : undefined;
  const visibleErrorText = [loadError, actionError, visibleChatError].filter(Boolean).join('\n');
  const { historyStart, hiddenTurns, prevPageAnchorId } = useMemo(
    () => computePlanningHistoryWindow(chat?.messages ?? [], historyAnchor, CHAT_HISTORY_PAGE_SIZE),
    [chat?.messages, historyAnchor],
  );
  const allTools = useMemo(() => chat?.messages.flatMap(item => item.tools || []), [chat?.messages]);
  const proposalsByTurn = useMemo(() => {
    const map = new Map<string, PlanningChatProposal[]>();
    for (const proposal of chat?.proposals || []) {
      const list = map.get(proposal.turnId);
      if (list) list.push(proposal);
      else map.set(proposal.turnId, [proposal]);
    }
    return map;
  }, [chat?.proposals]);
  const EMPTY_PROPOSALS = useRef<PlanningChatProposal[]>([]).current;
  const resolveArtifact = useCallback((messageTools: ManualToolItem[] | undefined, path: string, fromDialog = false) => {
    const lookup = ++artifactLookup.current;
    const matched = findMatchingArtifact(messageTools, path) ?? findMatchingArtifact(allTools, path);
    if (matched) {
      if (fromDialog && openArtifact && !openArtifact.loading) {
        setArtifactHistory(prev => [...prev, openArtifact]);
      } else if (!fromDialog) {
        setArtifactHistory([]);
      }
      setOpenArtifact(matched);
      return;
    }
    if (isMarkdownFilePath(path)) {
      const title = markdownPreviewTitle(path);
      if (fromDialog && openArtifact && !openArtifact.loading) {
        setArtifactHistory(prev => [...prev, openArtifact]);
      } else if (!fromDialog) {
        setArtifactHistory([]);
      }
      setOpenArtifact({ title, path, loading: true });
      void loadLocalMarkdownPreview({ cwd: workspacePath, path })
        .then(doc => {
          if (artifactLookup.current === lookup) {
            setOpenArtifact({ title: doc.title, path: doc.path, content: doc.content });
          }
        })
        .catch((error: unknown) => {
          if (artifactLookup.current === lookup) {
            setOpenArtifact({
              title,
              path,
              error: error instanceof Error ? error.message : t('Unable to load document.'),
            });
          }
        });
    }
  }, [allTools, openArtifact, workspacePath, t]);
  const handleDocumentChange = useCallback((path: string) => onChange.current(path), []);
  const handleLoadReview = useCallback((proposal: PlanningChatProposal) => { void loadReview(proposal); }, [workspaceId, planId, request]);
  const activity = useMemo(() => {
    const messages = chat?.messages ?? [];
    const prompt = [...messages].reverse().find(message => message.role === 'user');
    const turnId = prompt?.turnId;
    const rows = messages.filter(message => turnId && message.turnId === turnId && message.role === 'assistant');
    const hasRunningTool = rows.some(row => row.tools?.some(tool => !tool.artifact && tool.status === 'running'));
    return {turnId, hasRunningTool, steps:rows.map(({id,thinking,thinkingTokens,tools}) => ({id,thinking,thinkingTokens,tools}))};
  }, [chat?.messages]);
  const visibleMessages = useMemo(() => chat?.messages.slice(historyStart) || [], [chat?.messages, historyStart]);
  const addIncomingFiles = (incoming: File[]) => {
    if (!incoming.length) return;
    try {
      usePlanningChatStore.getState().updateFiles(key, current => addManualFiles(current, incoming));
      setActionError(undefined);
    } catch (cause) {
      setActionError(errorText(cause));
    }
  };
  return <section
    ref={root}
    data-command-scope="planning"
    role="tabpanel"
    id={`planning-chat-${conversation.id}`}
    aria-labelledby={`planning-tab-${conversation.id}`}
    className="relative flex min-h-0 w-full min-w-0 flex-1 flex-col bg-background text-foreground"
    onDragEnter={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); dragDepth.current++; setDraggingFiles(true); }}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
    onDragLeave={event => { if (!event.dataTransfer.types.includes('Files')) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDraggingFiles(false); }}
    onDrop={event => { if (!event.dataTransfer.files.length) return; event.preventDefault(); dragDepth.current = 0; setDraggingFiles(false); addIncomingFiles(Array.from(event.dataTransfer.files)); }}
  >
    {draggingFiles && (
      <div role="status" className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary bg-background/90 backdrop-blur-sm">
        <div className="flex flex-col items-center gap-2 rounded-2xl bg-primary/10 px-10 py-8 text-center text-primary shadow-lg">
          <ImagePlus className="h-9 w-9" />
          <span className="text-base font-semibold">{t('Drop files into this chat')}</span>
          <span className="text-xs text-muted-foreground">{t('Images and documents · preview before sending')}</span>
        </div>
      </div>
    )}
    {(running || failed || !chat) && <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-4 text-[11px]"><span className="flex min-w-0 items-center gap-2 text-muted-foreground"><span className={`h-1.5 w-1.5 shrink-0 rounded-full ${running ? 'animate-pulse bg-primary' : failed ? 'bg-amber-500' : chat ? 'bg-emerald-500' : 'bg-muted-foreground/50'}`} /><span className="truncate">{planningCliName(conversation.runtimeType)}</span></span>{running ? <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[10px]" disabled={busy} aria-label={t('Stop response')} onClick={() => void stop()}><Square className="mr-1 h-2.5 w-2.5" />{t('Interrupt')}</Button> : <span className="shrink-0 text-[10px] text-muted-foreground">{t('Plan + board')}</span>}</div>}
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div data-chat-viewport="planning" ref={scroll.viewport} style={{ overflowAnchor: scroll.detached ? 'auto' : 'none' }} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain select-text" onScroll={() => {
      scroll.onScroll();
      if (!scroll.following.current && !historyAnchor) setHistoryAnchor(chat?.messages[historyStart]?.id);
    }}>
      <div className="px-4 py-5 sm:px-6">
      <div ref={scroll.content} className="atris-chat-column space-y-6">
        {!chat && !loadError && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />{t('Loading conversation…')}</p>}
        {chat?.messages.length === 0 && <div className="py-5">
          <h3 className="text-sm font-medium">{t('Think it through together')}</h3>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t('Explore the project, clarify decisions, and refine this plan. Plan and research documents are included as context.')}</p>
           <div className="mt-4 flex flex-col items-start gap-2">{suggestions.map(suggestion => <button key={suggestion} type="button" onClick={() => { update(key, { draft: t(suggestion) }); root.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus(); }} className="max-w-full rounded-lg border border-border px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t(suggestion)}</button>)}</div>
        </div>}
        {chat && hiddenTurns > 0 && <LoadOlderMessages remaining={hiddenTurns} onLoad={() => {
          scroll.preservePosition();
          if (prevPageAnchorId) setHistoryAnchor(prevPageAnchorId);
        }} />}
        {visibleMessages.map((message, index) => (
          <PlanningMessageRow
            key={message.id}
            message={message.role === 'assistant' && activity.turnId && message.turnId === activity.turnId
              ? {...message,thinking:undefined,tools:message.tools?.filter(tool=>tool.artifact)} : message}
            showAuthor={index === 0 || visibleMessages[index - 1].role !== message.role}
            proposals={proposalsByTurn.get(message.turnId) || EMPTY_PROPOSALS}
            running={running}
            activeTurnId={chat?.turnId ?? null}
            failedUpdateTurnId={failedUpdateTurnId}
            busy={busy}
            workspaceId={workspaceId}
            planId={planId}
            workspacePath={workspacePath}
            allTools={allTools}
            openArtifact={openArtifact?.content && openArtifact.path ? (openArtifact as ManualToolArtifact) : null}
            onOpenArtifact={artifact => {
              artifactLookup.current++;
              setArtifactHistory([]);
              setOpenArtifact(artifact);
            }}
            onPreviewAttachment={setAttachmentPreview}
            onDocumentChange={handleDocumentChange}
            onLoadReview={handleLoadReview}
            onOpenSubagent={openWorker}
            onResolveArtifact={resolveArtifact}
          />
        ))}
        {running && !activity.hasRunningTool && !chat?.questions?.length && !chat?.approvals?.length && (
          <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
            <span className="truncate">{chat?.activity || t('Thinking…')}</span>
          </div>
        )}
      </div>
      </div>
    </div>
    </div>
    {scroll.detached && (
      <div className="flex shrink-0 justify-center pb-1">
        <LatestMessagesButton onClick={() => {
          setHistoryAnchor(undefined);
          scroll.jumpToLatest();
        }} />
      </div>
    )}
    <PlanningStatusDock
      key={base}
      base={base}
      turnKey={key + ':' + activity.turnId}
      hasMessages={Boolean(chat?.messages.length)}
      steps={activity.steps}
      settled={!running}
      running={running}
      tools={allTools}
      workerTarget={workerTarget}
      onOpenSubagent={openWorker}
      contextControl={chat?.messages.length ? <ChatContextControl entries={chat.messages} error={chat.error ?? undefined}
        disabled={busy || running} prepare={text=>update(key,{draft:preferences.draft ? preferences.draft+'\n\n'+text : text})}/> : undefined}
    />
    <div className="max-h-[45%] shrink-0 overflow-y-auto">
      <div className="px-4 sm:px-6">
      <div className="atris-chat-composer-column">
        {needsWorkspaceTrust && (
          <WorkspaceTrustCard
            runtimeType={trustCardRuntime}
            folderPath={trustCardPath}
            busy={trustBusy}
            error={trustError}
            onTrust={async () => {
              if (trustBusy) return;
              setTrustBusy(true);
              setTrustError(undefined);
              try {
                await apiRequest(`/workspaces/${encodeURIComponent(workspaceId)}/trust`, {
                  method: 'POST',
                  body: JSON.stringify({ runtimeType: trustCardRuntime }),
                });
                setWorkspaceTrusted(true);
                if (chat?.turnId && trustErrorActive) {
                  update(key, { dismissedErrorTurn: chat.turnId });
                  if (retryMessage && !busy && model && !loadError) {
                    void send(retryMessage);
                  }
                }
              } catch (cause) {
                setTrustError(cause instanceof Error ? cause.message : t('Could not save folder trust.'));
              } finally {
                setTrustBusy(false);
              }
            }}
          />
        )}
        {retryMessage && !trustErrorActive && !invalidRequest(chat?.error ?? '') && (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {updateFailure && (
              <Button
                size="sm"
                variant="secondary"
                className="h-7 text-xs"
                disabled={busy || !model || Boolean(loadError)}
                onClick={() => void send(undefined, buildPlanningUpdateRepairPrompt(chat?.error, conversation.runtimeType !== 'openai_compatible'))}
              >
                <Sparkles className="mr-1.5 size-3" />{t('Fix & apply update')}
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy || !model || Boolean(loadError)} onClick={() => void send(retryMessage)}><RotateCcw className="mr-1.5 size-3" />{t('Retry last message')}</Button>
            <span className="text-[11px] text-muted-foreground">{t('Uses the current model and saved context.')}</span>
          </div>
        )}
        {visibleErrorText && (
          <div role="alert" className="mb-2 flex items-start justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs leading-relaxed text-destructive">
            <span className="max-h-28 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{visibleErrorText}</span>
            <button
              type="button"
              aria-label={t('Dismiss error')}
              className="shrink-0 rounded p-0.5 text-destructive/70 hover:bg-destructive/10 hover:text-destructive"
              onClick={() => { setLoadError(undefined); setActionError(undefined); if (chat?.turnId && visibleChatError) update(key, { dismissedErrorTurn: chat.turnId }); }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {!model && <p className="mb-2 text-xs leading-5 text-muted-foreground">{t('This model is unavailable. Choose another verified model using Model & CLI below.')}</p>}
        {chat?.approvals?.map(approval => <div key={approval.id} className="mb-3 rounded-xl border border-primary/25 bg-primary/5 p-3"><p className="text-xs font-semibold">{approval.id.startsWith('mcp-') ? 'MCP' : t('OpenCode needs your approval')}</p><p className="mt-2 break-words text-xs leading-5 text-muted-foreground">{approval.description}</p>{approval.command && <pre className="mt-2 max-h-44 overflow-auto rounded-lg bg-background p-2 text-[11px]">{approval.command}</pre>}{approval.error && <p role="alert" className="mt-2 text-xs text-destructive">{approval.error}</p>}<div className="mt-3 flex gap-2"><Button size="sm" variant="outline" disabled={busy || approval.status === 'replying'} onClick={() => void replyApproval(approval.id, approval.turnId, 'deny')}>{t('Deny')}</Button><Button size="sm" disabled={busy || approval.status === 'replying'} onClick={() => void replyApproval(approval.id, approval.turnId, 'allow')}>{t('Allow once')}</Button></div></div>)}
        {chat?.questions?.map(question => (
          <div key={question.id} className="mb-3">
            <ManualQuestionCard
              draftScope={`planning:${key}`}
              request={question}
              onReply={!busy && Boolean(model) ? async answers => {
                const formatted = question.questions.map((q, idx) => `${idx + 1}. ${q.question}\n${(answers[idx] || []).join(', ')}`).join('\n\n');
                await send(undefined, formatted);
              } : undefined}
            />
          </div>
        ))}
      </div>
      </div>
        <ChatQueuePanel
          items={(chat?.queue || []).map(item => ({
            id: item.id,
            text: item.text,
            attachmentCount: item.attachmentCount,
            status: item.status,
            error: item.error,
            canSteer: true,
          }))}
          busy={busy}
          onSteer={itemId => void steerQueued(itemId)}
          onRetry={itemId => void retryQueued(itemId)}
          onCancel={itemId => void cancelQueued(itemId)}
        />
        <ManualComposer key={conversation.id} surface="planning" agent={controlAgent} agents={conversations} native live={Boolean(chat) && !loadError} pending={busy} sendDisabled={!model} draft={preferences.draft} files={files} onDraft={value => update(key, { draft: value })} onAddFiles={addIncomingFiles} onRemoveFile={file => usePlanningChatStore.getState().updateFiles(key, current => current.filter(item => item !== file))} onSend={() => void send()} onApply={applyModel} permissionControl={permissions} statusText={planningComposerStatusText({ running, busy, status: dismissed ? undefined : chat?.status, updateFailure })} />
    </div>
    <Dialog open={!!review} onOpenChange={open => { if (!open && !busy) setReview(undefined); }}>
      <DialogContent className="min-w-0 sm:max-w-3xl">
        <DialogHeader><DialogTitle>{review?.proposal.mode === 'edits' ? t('Review board edits') : t('Review document update')}</DialogTitle><DialogDescription className="break-all">{review?.proposal.path} · {review?.proposal.mode === 'edits' ? t('Compare the affected fields with the proposed changes.') : t('Compare the latest saved document with the proposed replacement.')} {t('Unsaved editor drafts stay in the editor.')}</DialogDescription></DialogHeader>
        {review?.error && <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{review.error}</p>}
        {review?.document ? <PlanningDiffView before={review.document.content} after={review.proposal.content} beforeLabel={review.document.revision === null ? t('Latest document · not created') : review.proposal.mode === 'edits' ? t('Latest saved fields') : t('Latest saved document')} afterLabel={review.proposal.mode === 'edits' ? t('Proposed field changes') : t('Proposed replacement')} maxHeightClass="max-h-[45vh]" /> : !review?.error && <p role="status" className="text-sm text-muted-foreground">{t('Loading the latest document…')}</p>}
        <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>{t('Cancel')}</Button>{review?.error && <Button variant="secondary" disabled={busy} onClick={() => void loadReview(review.proposal)}><RefreshCw />{t('Reload comparison')}</Button>}<Button disabled={readOnly || !review?.document || busy || running} onClick={() => void apply()}>{busy && <Loader2 className="animate-spin" />}{t('Apply replacement')}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(attachmentPreview)} onOpenChange={open => { if (!open) setAttachmentPreview(undefined); }}><DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl"><DialogHeader><DialogTitle className="break-all text-sm">{attachmentPreview?.split('/').pop()}</DialogTitle><DialogDescription>{t('Saved with this plan.')}</DialogDescription></DialogHeader>{attachmentPreview && <PlanningMedia workspaceId={workspaceId} planId={planId} path={attachmentPreview} />}</DialogContent></Dialog>
    <ArtifactPreviewDialog
      artifact={openArtifact}
      cwd={workspacePath}
      canGoBack={artifactHistory.length > 0}
      onBack={() => {
        artifactLookup.current++;
        setArtifactHistory(prev => {
          if (!prev.length) return prev;
          setOpenArtifact(prev[prev.length - 1]);
          return prev.slice(0, -1);
        });
      }}
      onClose={() => { artifactLookup.current++; setArtifactHistory([]); setOpenArtifact(null); }}
      onLocalFileLink={path => resolveArtifact(allTools, path, true)}
    />
  </section>;
}
