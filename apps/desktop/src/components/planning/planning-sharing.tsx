import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Loader2, Lock, Mail, RefreshCw, Share2, Trash2, UserPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { apiRequest } from '@/lib/api-client';
import { useAuthSession } from '@/lib/auth-session';
import { getAuthToken } from '@/lib/token-provider';
import { publishPlanningMedia } from '@/lib/planning-share-media';
import {
  boardApi,
  planApi,
  sharedPlanningWorkspace,
  usePlanningStore,
  type DocumentVersion,
  type PlanningBoard,
  type PlanningBoardVersion,
  type PlanningFile,
} from '@/stores/planning-store';
import {
  boardAttachments,
  collectPlanReferencedAssets,
  extractMarkdownResearchPaths,
  matchLocalAssets,
  selectAssetsWithinSharedQuota,
} from './planning-asset-refs';
import { t as translateGlobal, useI18n } from '@/stores/language-store';

export type ShareAccess = 'viewer' | 'editor';
export type ShareRole = ShareAccess | 'owner';
type PlanStatus = 'draft' | 'ready';
type ResearchNote = { path: string; markdown: string };

export interface AtrisHubUser {
  id: string;
  email: string;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
}

export interface SharedPlanMember {
  email: string;
  role: ShareAccess;
  acceptedAt: string | null;
  status?: 'active' | 'pending';
  name?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
}

export interface SharedPlanSummary {
  id: string;
  title: string;
  status: PlanStatus;
  role: ShareRole;
  revision: number;
  pending: boolean;
  localPlanId?: string | null;
  memberCount?: number;
  memberPreview?: Array<{ email: string; name?: string | null; avatarUrl?: string | null }>;
}

interface SharedDoc {
  id: string;
  title: string;
  status: PlanStatus;
  role: ShareRole;
  revision: number;
  updatedAt?: string;
  markdown: string;
  research: ResearchNote[];
  board?: Omit<PlanningBoard, 'planId' | 'updatedAt'> | null;
  assets?: PlanningFile[];
  publicationPending?: boolean;
}

export interface LocalPlanSource {
  workspaceId: string;
  id: string;
  title: string;
  status: PlanStatus;
  updatedAt?: string;
}

const MAX_TEXT_BYTES = 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : translateGlobal('Shared planning is unavailable.');

function unwrapMembers(res: unknown): SharedPlanMember[] {
  if (Array.isArray(res)) return res as SharedPlanMember[];
  if (res && typeof res === 'object' && Array.isArray((res as { members?: unknown }).members)) {
    return (res as { members: SharedPlanMember[] }).members;
  }
  return [];
}

function shareRequest<T>(query: Record<string, string> = {}, method = 'GET', body?: unknown) {
  return apiRequest<T>('/planning-shares?' + new URLSearchParams(query), {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function portableBoard(board: PlanningBoard) {
  const { schemaVersion, title, summary, cover, coverFit, navLabel, appearance } = board;
  const sections = (entries: PlanningBoard['sections']): PlanningBoard['sections'] =>
    entries.map((section) => ({
      id: section.id,
      kind: section.kind,
      title: section.title,
      status: section.status,
      summary: section.summary,
      cover: section.cover,
      body: section.body,
      children: section.children && sections(section.children),
      items: section.items?.map(({ id, title, status, body, media, compare, prompt, source }) => ({
        id,
        title,
        status,
        body,
        media,
        compare,
        prompt,
        source,
      })),
    }));
  return { schemaVersion, title, summary, cover, coverFit, navLabel, appearance, sections: sections(board.sections) };
}

function textBytes(markdown: string, research: ResearchNote[]) {
  const encoder = new TextEncoder();
  return research.reduce((size, note) => size + encoder.encode(note.markdown).length, encoder.encode(markdown).length);
}

function initialsFor(name?: string | null, email?: string | null): string {
  const source = (name || email || '?').trim();
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

export function UserAvatar({
  name,
  email,
  avatarUrl,
  size = 'md',
  className = '',
}: {
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const dim = size === 'xs' ? 'h-5 w-5 text-[9px]' : size === 'sm' ? 'h-6 w-6 text-[10px]' : 'h-7 w-7 text-[11px]';
  if (avatarUrl && !failed) {
    return (
      <img
        src={avatarUrl}
        alt={name || email || t('User')}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={`${dim} shrink-0 rounded-full object-cover ring-1 ring-border/60 ${className}`}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${dim} inline-flex shrink-0 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground ring-1 ring-border/60 ${className}`}
    >
      {initialsFor(name, email)}
    </span>
  );
}

export function ShareTriggerButton({
  workspaceId,
  source,
  sharedPlanId,
  role = 'owner',
  origin = 'local',
  open: controlledOpen,
  onOpenChange: onOpenChangeProp,
  initialConfirmStop = false,
  memberPreview,
  memberCount,
  onShared,
  onSynced,
  onClosedAfterShare,
  onStoppedSharing,
  onLeftPlan,
}: {
  workspaceId: string;
  source?: LocalPlanSource;
  sharedPlanId?: string | null;
  role?: ShareRole;
  origin?: 'local' | 'shared';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  initialConfirmStop?: boolean;
  memberPreview?: Array<{ email: string; name?: string | null; avatarUrl?: string | null }>;
  memberCount?: number;
  onShared?: (sharedPlanId: string) => void;
  onSynced?: () => void;
  onClosedAfterShare?: (sharedPlanId: string) => void;
  onStoppedSharing?: () => void;
  onLeftPlan?: () => void;
}) {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(next);
      onOpenChangeProp?.(next);
    },
    [controlledOpen, onOpenChangeProp],
  );
  const [liveMembers, setLiveMembers] = useState<SharedPlanMember[] | null>(null);
  const newlySharedIdRef = useRef<string | null>(null);
  const userId = session.user?.id;

  useEffect(() => {
    if (!userId || !sharedPlanId || role !== 'owner') {
      setLiveMembers(null);
      return;
    }
    let cancelled = false;
    void shareRequest<SharedPlanMember[] | { members: SharedPlanMember[] }>({ id: sharedPlanId, action: 'members' })
      .then((res) => {
        if (!cancelled) setLiveMembers(unwrapMembers(res));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [userId, sharedPlanId, role, open]);

  if (!userId) return null;

  const avatars = liveMembers
    ? liveMembers.map((m) => ({ email: m.email, name: m.name, avatarUrl: m.avatarUrl }))
    : memberPreview ?? [];
  const totalCount = liveMembers ? liveMembers.length : memberCount ?? avatars.length;
  const visibleAvatars = avatars.slice(0, 3);
  const overflow = Math.max(0, totalCount - visibleAvatars.length);
  const tooltipText = sharedPlanId
    ? totalCount > 0
      ? totalCount === 1
        ? t('Private · Shared with {count} person', { count: totalCount })
        : t('Private · Shared with {count} people', { count: totalCount })
      : t('Private · Shared plan')
    : t('Share plan');

  return (
    <>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          {sharedPlanId && visibleAvatars.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('Share plan')}
              onClick={() => setOpen(true)}
              className="h-7 gap-1 rounded-full px-1.5 hover:bg-accent/70"
            >
              <span className="flex items-center -space-x-1.5">
                {visibleAvatars.map((person) => (
                  <UserAvatar
                    key={person.email}
                    name={person.name}
                    email={person.email}
                    avatarUrl={person.avatarUrl}
                    size="xs"
                    className="ring-2 ring-background"
                  />
                ))}
              </span>
              {overflow > 0 && (
                <span className="text-[10px] font-medium tabular-nums text-muted-foreground">+{overflow}</span>
              )}
            </Button>
          ) : (
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('Share plan')}
              onClick={() => setOpen(true)}
              className="h-7 w-7"
            >
              <Share2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom">{tooltipText}</TooltipContent>
      </Tooltip>

      <PlanShareDialog
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen && newlySharedIdRef.current) {
            const id = newlySharedIdRef.current;
            newlySharedIdRef.current = null;
            onClosedAfterShare?.(id);
          }
        }}
        workspaceId={workspaceId}
        source={source}
        sharedPlanId={sharedPlanId ?? null}
        role={role}
        origin={origin}
        initialConfirmStop={initialConfirmStop}
        onShared={(id) => {
          newlySharedIdRef.current = id;
          onShared?.(id);
        }}
        onSynced={onSynced}
        onStoppedSharing={() => {
          newlySharedIdRef.current = null;
          setOpen(false);
          onStoppedSharing?.();
        }}
        onLeftPlan={() => {
          newlySharedIdRef.current = null;
          setOpen(false);
          onLeftPlan?.();
        }}
      />
    </>
  );
}

export function PlanShareDialog({
  open,
  onOpenChange,
  workspaceId,
  source,
  sharedPlanId: initialSharedPlanId,
  role = 'owner',
  origin = 'local',
  initialConfirmStop = false,
  onShared,
  onSynced,
  onStoppedSharing,
  onLeftPlan,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  source?: LocalPlanSource;
  sharedPlanId: string | null;
  role?: ShareRole;
  origin?: 'local' | 'shared';
  initialConfirmStop?: boolean;
  onShared?: (sharedPlanId: string) => void;
  onSynced?: () => void;
  onStoppedSharing?: () => void;
  onLeftPlan?: () => void;
}) {
  const { t } = useI18n();
  const { session } = useAuthSession();
  const userId = session.user?.id;
  const userEmail = session.user?.email?.toLowerCase() ?? '';
  const token = session.token;

  const [sharedPlanId, setSharedPlanId] = useState<string | null>(initialSharedPlanId);
  const [members, setMembers] = useState<SharedPlanMember[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  // Local plan assets/board/notes for implicit sync on first invite
  const [localMarkdown, setLocalMarkdown] = useState<string | null>(null);
  const [localBoard, setLocalBoard] = useState<PlanningBoard | null>(null);
  const [localAssets, setLocalAssets] = useState<PlanningFile[]>([]);
  const [localResearch, setLocalResearch] = useState<PlanningFile[]>([]);
  const [includeBoard, setIncludeBoard] = useState(true);
  const [selectedAssets, setSelectedAssets] = useState<string[]>([]);
  const [selectedNotePaths, setSelectedNotePaths] = useState<string[]>([]);

  // People-picker combobox state
  const [query, setQuery] = useState('');
  const [inviteRole, setInviteRole] = useState<ShareAccess>('viewer');
  const [results, setResults] = useState<AtrisHubUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const [busy, setBusy] = useState(false);
  const [syncState, setSyncState] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [error, setError] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const comboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSharedPlanId(initialSharedPlanId);
  }, [initialSharedPlanId]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setResults([]);
      setDropdownOpen(false);
      setError('');
      setSyncState('idle');
      setConfirmStop(false);
      setConfirmLeave(false);
    } else if (initialConfirmStop && initialSharedPlanId && role === 'owner') {
      setConfirmStop(true);
    }
  }, [open, initialConfirmStop, initialSharedPlanId, role]);

  const loadMembers = useCallback(async (planId: string) => {
    setLoadingMembers(true);
    try {
      const res = await shareRequest<SharedPlanMember[] | { members: SharedPlanMember[] }>({
        id: planId,
        action: 'members',
      });
      setMembers(unwrapMembers(res));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMembers(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !sharedPlanId || role !== 'owner') {
      if (!sharedPlanId) setMembers([]);
      return;
    }
    void loadMembers(sharedPlanId);
  }, [open, sharedPlanId, role, loadMembers]);

  // Load local plan files if not yet shared
  useEffect(() => {
    if (!open || sharedPlanId || !source) return;
    let cancelled = false;
    const endpoint = planApi(source.workspaceId, source.id);
    void Promise.all([
      apiRequest<DocumentVersion>(endpoint + '/document?path=plan.md'),
      apiRequest<PlanningFile[]>(endpoint + '/files'),
      apiRequest<PlanningBoardVersion | null>(boardApi(source.workspaceId, source.id)),
    ])
      .then(async ([doc, files, boardVersion]) => {
        if (cancelled) return;
        setLocalMarkdown(doc.content);
        const board = boardVersion?.board ?? null;
        setLocalBoard(board);
        setIncludeBoard(Boolean(board));
        const assets = files.filter((f) => f.path.startsWith('assets/'));
        const notes = files.filter((f) => f.path.startsWith('research/') && /\.md$/i.test(f.path));
        setLocalAssets(assets);
        setLocalResearch(notes);

        // Pre-select research notes referenced in plan.md (within the 1 MiB text budget)
        const referencedNoteSet = new Set(extractMarkdownResearchPaths('plan.md', doc.content));
        const preselectedNotes: ResearchNote[] = [];
        const preselectedNotePaths: string[] = [];
        for (const note of notes.slice(0, 32)) {
          if (!referencedNoteSet.has(note.path)) continue;
          try {
            const loaded = await apiRequest<DocumentVersion>(
              endpoint + '/document?' + new URLSearchParams({ path: note.path }),
            );
            if (cancelled) return;
            const candidate = [...preselectedNotes, { path: note.path, markdown: loaded.content }];
            if (textBytes(doc.content, candidate) <= MAX_TEXT_BYTES) {
              preselectedNotes.push({ path: note.path, markdown: loaded.content });
              preselectedNotePaths.push(note.path);
            }
          } catch {
            // Skip unreadable local notes
          }
        }
        if (cancelled) return;

        // Pre-select all referenced assets from board, plan.md, and pre-selected research notes
        const referencedAssetPaths = collectPlanReferencedAssets(board, doc.content, preselectedNotes);
        const matchedAssets = matchLocalAssets(referencedAssetPaths, assets);
        const { eligible } = selectAssetsWithinSharedQuota(matchedAssets);
        setSelectedAssets(eligible.map((f) => f.path));
        setSelectedNotePaths(preselectedNotePaths);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [open, sharedPlanId, source]);

  // Debounced user search (250ms)
  useEffect(() => {
    if (!open || role !== 'owner') return;
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void shareRequest<{ users: AtrisHubUser[] }>({ action: 'users', q: trimmed })
        .then((res) => {
          if (!cancelled) {
            setResults(Array.isArray(res?.users) ? res.users : []);
            setActiveIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, role]);

  // Close dropdown on outside click
  useEffect(() => {
    if (!dropdownOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (comboRef.current && !comboRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [dropdownOpen]);

  const memberEmails = useMemo(() => new Set(members.map((m) => m.email.toLowerCase())), [members]);
  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const isValidEmail = EMAIL_RE.test(normalizedQuery);
  const exactMatchInResults = results.some((u) => u.email.toLowerCase() === normalizedQuery);
  const showFallbackInvite =
    isValidEmail &&
    !exactMatchInResults &&
    normalizedQuery !== userEmail &&
    !memberEmails.has(normalizedQuery);

  type ComboOption =
    | { kind: 'user'; user: AtrisHubUser; disabled: boolean; badge?: string }
    | { kind: 'email'; email: string; disabled: false };

  const comboOptions: ComboOption[] = useMemo(() => {
    const opts: ComboOption[] = results.map((user) => {
      const lower = user.email.toLowerCase();
      const isOwner = lower === userEmail;
      const already = memberEmails.has(lower);
      return {
        kind: 'user',
        user,
        disabled: isOwner || already,
        badge: isOwner ? t('Owner') : already ? t('Already invited') : undefined,
      };
    });
    if (showFallbackInvite) {
      opts.push({ kind: 'email', email: normalizedQuery, disabled: false });
    }
    return opts;
  }, [results, userEmail, memberEmails, showFallbackInvite, normalizedQuery, t]);

  const syncLocalToShared = async (targetPlanId: string): Promise<void> => {
    if (!source || !userId) return;
    if (getAuthToken() !== token) throw new Error(t('Your AtrisHub session changed.'));

    const endpoint = planApi(source.workspaceId, source.id);
    const [doc, files, boardVersion] = await Promise.all([
      apiRequest<DocumentVersion>(endpoint + '/document?path=plan.md'),
      apiRequest<PlanningFile[]>(endpoint + '/files'),
      apiRequest<PlanningBoardVersion | null>(boardApi(source.workspaceId, source.id)),
    ]);

    const markdown = doc.content;
    const board = boardVersion?.board ?? null;
    const assets = files.filter((f) => f.path.startsWith('assets/'));
    const localFileSet = new Set(files.map((f) => f.path));

    // Flush any pending outbox write before fetching the latest cloud revision
    const pending = await shareRequest<{ operationId: string } | null>({
      id: targetPlanId,
      action: 'pending',
    }).catch(() => null);
    if (pending) {
      await shareRequest({ id: targetPlanId, action: 'pending' }, 'POST');
    }

    let remote = await shareRequest<SharedDoc>({ id: targetPlanId });

    // Refresh any already-shared research notes from local disk when present
    const notes: ResearchNote[] = [];
    for (const existingNote of (remote.research ?? []).slice(0, 32)) {
      if (localFileSet.has(existingNote.path)) {
        try {
          const localNote = await apiRequest<DocumentVersion>(
            endpoint + '/document?' + new URLSearchParams({ path: existingNote.path }),
          );
          notes.push({ path: existingNote.path, markdown: localNote.content });
          continue;
        } catch {
          // Fall back to existing cloud note if local read fails
        }
      }
      notes.push(existingNote);
    }

    if (textBytes(markdown, notes) > MAX_TEXT_BYTES) {
      throw new Error(t('Shared Markdown is limited to 1 MiB per plan.'));
    }

    // Upload any missing assets referenced by board, plan.md, or research notes
    const remoteAssets = remote.assets ?? [];
    const existingRemotePaths = new Set(remoteAssets.map((a) => a.path));
    const referencedAssets = collectPlanReferencedAssets(board, markdown, notes);
    const missingMeta = matchLocalAssets(
      referencedAssets.filter((assetPath) => !existingRemotePaths.has(assetPath)),
      assets,
    ).filter((file) => !existingRemotePaths.has(file.path));
    if (missingMeta.length > 0) {
      if (missingMeta.some((f) => f.byteSize > 8 * 1024 * 1024)) {
        throw new Error(t('Each shared attachment can be up to 8 MiB.'));
      }
      const totalCount = remoteAssets.length + missingMeta.length;
      const totalBytes =
        remoteAssets.reduce((sum, f) => sum + f.byteSize, 0) + missingMeta.reduce((sum, f) => sum + f.byteSize, 0);
      if (totalCount > 64 || totalBytes > 32 * 1024 * 1024) {
        throw new Error(t('A shared plan can have up to 64 attachments and 32 MiB of files.'));
      }
      for (const file of missingMeta) {
        await publishPlanningMedia(targetPlanId, file.path, endpoint, token);
      }
      usePlanningStore.getState().bumpSharedMediaVersion(targetPlanId);
      remote = await shareRequest<SharedDoc>({ id: targetPlanId });
    }

    if (getAuthToken() !== token) throw new Error(t('Your AtrisHub session changed.'));

    await shareRequest({ id: targetPlanId }, 'PUT', {
      title: source.title,
      status: source.status,
      markdown,
      research: notes,
      ...(board ? { board: portableBoard(board) } : {}),
      baseRevision: remote.revision,
      operationId: crypto.randomUUID(),
    });

    onSynced?.();
  };

  const syncMissingLocalAssets = async (targetPlanId: string): Promise<void> => {
    if (!source || !userId) return;
    if (getAuthToken() !== token) throw new Error(t('Your AtrisHub session changed.'));
    const endpoint = planApi(source.workspaceId, source.id);
    const [remote, files] = await Promise.all([
      shareRequest<SharedDoc>({ id: targetPlanId }),
      apiRequest<PlanningFile[]>(endpoint + '/files'),
    ]);
    const localAssetFiles = files.filter((f) => f.path.startsWith('assets/'));
    const remoteAssets = remote.assets ?? [];
    const existingRemotePaths = new Set(remoteAssets.map((a) => a.path));
    const referencedAssets = collectPlanReferencedAssets(remote.board, remote.markdown, remote.research ?? []);
    const missingMeta = matchLocalAssets(
      referencedAssets.filter((assetPath) => !existingRemotePaths.has(assetPath)),
      localAssetFiles,
    ).filter((file) => !existingRemotePaths.has(file.path));

    if (missingMeta.length > 0) {
      const { eligible, skippedOversize, skippedQuota } = selectAssetsWithinSharedQuota(missingMeta, remoteAssets);
      for (const file of eligible) {
        await publishPlanningMedia(targetPlanId, file.path, endpoint, token);
      }
      if (eligible.length > 0) {
        usePlanningStore.getState().bumpSharedMediaVersion(targetPlanId);
      }
      if (skippedOversize.length > 0 && eligible.length === 0) {
        throw new Error(t('Each shared attachment can be up to 8 MiB.'));
      }
      if (skippedQuota.length > 0 && eligible.length === 0) {
        throw new Error(t('A shared plan can have up to 64 attachments and 32 MiB of files.'));
      }
    }
    onSynced?.();
  };

  const handleManualSync = async () => {
    if (!sharedPlanId || !source || busy || syncState === 'syncing') return;
    setSyncState('syncing');
    setError('');
    try {
      if (origin === 'shared') {
        await syncMissingLocalAssets(sharedPlanId);
      } else {
        await syncLocalToShared(sharedPlanId);
      }
      setSyncState('synced');
    } catch (cause) {
      setSyncState('error');
      setError(errorMessage(cause));
    }
  };

  const ensureSharedPlan = async (): Promise<string> => {
    if (sharedPlanId) return sharedPlanId;
    if (!source || !userId) throw new Error(t('Select a local plan to share.'));
    const markdown =
      localMarkdown ??
      (await apiRequest<DocumentVersion>(planApi(source.workspaceId, source.id) + '/document?path=plan.md')).content;
    const notes: ResearchNote[] = [];
    for (const notePath of selectedNotePaths.slice(0, 32)) {
      const doc = await apiRequest<DocumentVersion>(
        planApi(source.workspaceId, source.id) + '/document?' + new URLSearchParams({ path: notePath }),
      );
      notes.push({ path: notePath, markdown: doc.content });
    }
    if (textBytes(markdown, notes) > MAX_TEXT_BYTES) {
      throw new Error(t('Shared Markdown is limited to 1 MiB per plan.'));
    }
    const assetsToUpload = selectedAssets.filter((p) => localAssets.some((f) => f.path === p));
    if (localAssets.some((f) => assetsToUpload.includes(f.path) && f.byteSize > 8 * 1024 * 1024)) {
      throw new Error(t('Each shared attachment can be up to 8 MiB.'));
    }
    if (
      assetsToUpload.length > 64 ||
      localAssets.filter((f) => assetsToUpload.includes(f.path)).reduce((t, f) => t + f.byteSize, 0) >
        32 * 1024 * 1024
    ) {
      throw new Error(t('A shared plan can have up to 64 attachments and 32 MiB of files.'));
    }

    let plan = await shareRequest<SharedDoc>({}, 'POST', {
      operationId: crypto.randomUUID(),
      title: source.title,
      status: source.status,
      markdown,
      research: notes,
      prepare: Boolean((includeBoard && localBoard) || assetsToUpload.length > 0),
    });
    if (!plan?.id) throw new Error(t('AtrisHub did not return a shared plan.'));

    for (const assetPath of assetsToUpload) {
      if (!plan.assets?.some((a) => a.path === assetPath)) {
        await publishPlanningMedia(plan.id, assetPath, planApi(source.workspaceId, source.id), token);
      }
    }

    if (plan.publicationPending || (includeBoard && localBoard && !plan.board)) {
      if (getAuthToken() !== token) throw new Error(t('Your AtrisHub session changed.'));
      const pending = await shareRequest<{ operationId: string } | null>({ id: plan.id, action: 'pending' });
      if (pending) {
        await shareRequest({ id: plan.id, action: 'pending' }, 'POST');
        plan = await shareRequest<SharedDoc>({ id: plan.id });
      }
      if (plan.publicationPending || (includeBoard && localBoard && !plan.board)) {
        await shareRequest({ id: plan.id }, 'PUT', {
          title: plan.title,
          status: plan.status,
          markdown: plan.markdown,
          research: plan.research,
          ...(includeBoard && !plan.board && localBoard ? { board: portableBoard(localBoard) } : {}),
          finalize: true,
          baseRevision: plan.revision,
          operationId: crypto.randomUUID(),
        });
      }
    }

    // Persist localPlanId <-> sharedPlanId link in SQLite
    await apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), plan.id) + '/link', {
      method: 'POST',
      body: JSON.stringify({ localPlanId: source.id }),
    });

    setSharedPlanId(plan.id);
    onShared?.(plan.id);
    return plan.id;
  };

  const inviteEmail = async (email: string) => {
    const normalized = email.trim().toLowerCase();
    if (!EMAIL_RE.test(normalized)) {
      setError(t('Enter a valid email address.'));
      return;
    }
    if (normalized === userEmail) {
      setError(t('You already own this plan.'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const alreadyShared = Boolean(sharedPlanId);
      const targetPlanId = await ensureSharedPlan();
      if (alreadyShared && source && origin === 'local') {
        setSyncState('syncing');
        await syncLocalToShared(targetPlanId);
        setSyncState('synced');
      }
      await shareRequest({ id: targetPlanId, action: 'members' }, 'PUT', {
        email: normalized,
        role: inviteRole,
      });
      await loadMembers(targetPlanId);
      setQuery('');
      setResults([]);
      setDropdownOpen(false);
    } catch (cause) {
      setSyncState((prev) => (prev === 'syncing' ? 'error' : prev));
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const changeMemberRole = async (email: string, nextRole: ShareAccess) => {
    if (!sharedPlanId) return;
    setBusy(true);
    setError('');
    try {
      await shareRequest({ id: sharedPlanId, action: 'members' }, 'PUT', { email, role: nextRole });
      await loadMembers(sharedPlanId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (email: string) => {
    if (!sharedPlanId) return;
    setBusy(true);
    setError('');
    try {
      await shareRequest({ id: sharedPlanId, action: 'members' }, 'DELETE', { email });
      await loadMembers(sharedPlanId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const stopSharing = async () => {
    if (!sharedPlanId) return;
    setBusy(true);
    setError('');
    try {
      // Sync final content back to local plan if linked, without overwriting a newer diverged local copy
      if (source) {
        try {
          const latest = await shareRequest<SharedDoc>({ id: sharedPlanId });
          if (latest?.markdown !== undefined) {
            const localBase = planApi(source.workspaceId, source.id);
            const [localDoc, localBoardVer] = await Promise.all([
              apiRequest<DocumentVersion>(localBase + '/document?path=plan.md').catch(() => null),
              apiRequest<PlanningBoardVersion | null>(boardApi(source.workspaceId, source.id)).catch(() => null),
            ]);

            const cloudTime = latest.updatedAt ? Date.parse(latest.updatedAt) : NaN;
            const localCandidates = [
              source.updatedAt ? Date.parse(source.updatedAt) : NaN,
              localBoardVer?.board?.updatedAt ? Date.parse(localBoardVer.board.updatedAt) : NaN,
            ].filter((value) => Number.isFinite(value));
            const localTime = localCandidates.length > 0 ? Math.max(...localCandidates) : NaN;

            const shouldPullCloudToLocal =
              origin === 'shared'
                ? !(Number.isFinite(cloudTime) && Number.isFinite(localTime) && localTime > cloudTime)
                : Number.isFinite(cloudTime) && Number.isFinite(localTime) && cloudTime > localTime;

            if (shouldPullCloudToLocal) {
              if (localDoc?.content !== latest.markdown) {
                await apiRequest(localBase + '/document?path=plan.md', {
                  method: 'PUT',
                  body: JSON.stringify({ content: latest.markdown, expectedRevision: localDoc?.revision ?? null }),
                });
              }
              if (latest.board) {
                await apiRequest(boardApi(source.workspaceId, source.id), {
                  method: 'PUT',
                  body: JSON.stringify({
                    board: {
                      ...latest.board,
                      planId: source.id,
                      updatedAt: latest.updatedAt || new Date().toISOString(),
                    },
                    expectedRevision: localBoardVer?.revision ?? null,
                  }),
                });
              }
            }
          }
        } catch {
          // Best-effort sync back before ending share
        }
      }
      await shareRequest({ id: sharedPlanId }, 'DELETE');
      if (userId) {
        await apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), sharedPlanId) + '/link', {
          method: 'DELETE',
        }).catch(() => undefined);
      }
      setSharedPlanId(null);
      setMembers([]);
      onStoppedSharing?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const leavePlan = async () => {
    if (!sharedPlanId) return;
    setBusy(true);
    setError('');
    try {
      await shareRequest({ id: sharedPlanId, action: 'leave' }, 'POST');
      if (userId) {
        await apiRequest(planApi(sharedPlanningWorkspace(userId, workspaceId), sharedPlanId) + '/link', {
          method: 'DELETE',
        }).catch(() => undefined);
      }
      onLeftPlan?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!dropdownOpen || !comboOptions.length) {
      if (event.key === 'Enter' && isValidEmail) {
        event.preventDefault();
        void inviteEmail(normalizedQuery);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx) => (idx + 1) % comboOptions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((idx) => (idx - 1 + comboOptions.length) % comboOptions.length);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDropdownOpen(false);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = comboOptions[activeIndex];
      if (!option || option.disabled) return;
      if (option.kind === 'user') {
        void inviteEmail(option.user.email);
      } else {
        void inviteEmail(option.email);
      }
    }
  };

  const isOwner = role === 'owner';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('Share plan')}</DialogTitle>
          <DialogDescription className="sr-only">
            {t('Manage private email invitations for this plan.')}
          </DialogDescription>
        </DialogHeader>

        {/* Privacy banner */}
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <Lock className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span>
            <strong className="font-medium text-foreground">{t('Private')}</strong> — {t('Only people you invite by email can access this plan.')}
          </span>
        </div>

        {/* Manual sync bar for owners viewing an already-linked local or shared plan */}
        {isOwner && sharedPlanId && source && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background px-3 py-2 text-xs">
            <span className="min-w-0 text-muted-foreground">
              {syncState === 'syncing'
                ? origin === 'shared'
                  ? t('Syncing local attachments…')
                  : t('Syncing local changes…')
                : syncState === 'synced'
                  ? origin === 'shared'
                    ? t('Local attachments synced to AtrisHub.')
                    : t('Local changes synced to AtrisHub.')
                  : origin === 'shared'
                    ? t('Upload any missing local images referenced in this plan.')
                    : t('Local edits are not pushed automatically to the shared copy.')}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || syncState === 'syncing'}
              onClick={() => void handleManualSync()}
              className="h-7 shrink-0 gap-1.5 px-2.5 text-[11px]"
            >
              {syncState === 'syncing' ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : syncState === 'synced' ? (
                <Check className="h-3 w-3 text-emerald-500" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              {origin === 'shared' ? t('Sync local media') : t('Sync local changes now')}
            </Button>
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        {/* People-picker combobox for owners */}
        {isOwner && (
          <div className="space-y-3">
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (isValidEmail) void inviteEmail(normalizedQuery);
              }}
            >
              <div ref={comboRef} className="relative min-w-0 flex-1">
                <Input
                  ref={inputRef}
                  role="combobox"
                  aria-label={t('Search by name or email')}
                  aria-expanded={dropdownOpen && comboOptions.length > 0}
                  aria-autocomplete="list"
                  placeholder={t('Search by name or email…')}
                  value={query}
                  disabled={busy}
                  onFocus={() => setDropdownOpen(true)}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setDropdownOpen(true);
                    setError('');
                  }}
                  onKeyDown={handleKeyDown}
                  className="h-9 text-xs"
                />
                {searching && (
                  <Loader2 className="pointer-events-none absolute right-2.5 top-2.5 h-4 w-4 animate-spin text-muted-foreground" />
                )}
                {dropdownOpen && comboOptions.length > 0 && (
                  <div
                    role="listbox"
                    className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg"
                  >
                    {comboOptions.map((option, idx) => {
                      const highlighted = idx === activeIndex;
                      if (option.kind === 'user') {
                        return (
                          <button
                            key={option.user.id}
                            type="button"
                            role="option"
                            aria-selected={highlighted}
                            disabled={option.disabled || busy}
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => !option.disabled && void inviteEmail(option.user.email)}
                            className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                              option.disabled
                                ? 'cursor-not-allowed opacity-55'
                                : highlighted
                                  ? 'bg-accent text-accent-foreground'
                                  : 'hover:bg-accent/60'
                            }`}
                          >
                            <UserAvatar
                              name={option.user.name}
                              email={option.user.email}
                              avatarUrl={option.user.avatarUrl}
                              size="md"
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-foreground">
                                {option.user.name || option.user.username || option.user.email}
                              </span>
                              <span className="block truncate text-[11px] text-muted-foreground">
                                {option.user.email}
                              </span>
                            </span>
                            {option.badge && (
                              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                {option.badge}
                              </span>
                            )}
                          </button>
                        );
                      }
                      return (
                        <button
                          key={option.email}
                          type="button"
                          role="option"
                          aria-selected={highlighted}
                          disabled={busy}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => void inviteEmail(option.email)}
                          className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                            highlighted ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60'
                          }`}
                        >
                          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                            <Mail className="h-3.5 w-3.5" />
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {t('Invite “{email}” by email', { email: option.email })}
                          </span>
                          <span className="shrink-0 text-[10px] text-muted-foreground">{t('Pending')}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <select
                aria-label={t('Invitation permission')}
                value={inviteRole}
                disabled={busy}
                onChange={(event) => setInviteRole(event.target.value as ShareAccess)}
                className="h-9 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="viewer">{t('Can view')}</option>
                <option value="editor">{t('Can edit')}</option>
              </select>

              <Button size="sm" type="submit" disabled={busy || !isValidEmail} className="h-9 px-3 text-xs">
                {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <UserPlus className="mr-1.5 h-3.5 w-3.5" />}
                {t('Invite')}
              </Button>
            </form>

            {/* Optional collapsed disclosure for included files before first share */}
            {!sharedPlanId && source && (localBoard || localAssets.length > 0 || localResearch.length > 0) && (
              <details className="rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-foreground">
                  <ChevronRight className="h-3.5 w-3.5 transition-transform [[open]>&]:rotate-90" />
                  {t('Included files ({summary})', {
                    summary:
                      [
                        includeBoard && localBoard ? t('Board') : null,
                        selectedAssets.length > 0
                          ? selectedAssets.length === 1
                            ? t('{count} file', { count: selectedAssets.length })
                            : t('{count} files', { count: selectedAssets.length })
                          : null,
                        selectedNotePaths.length > 0
                          ? selectedNotePaths.length === 1
                            ? t('{count} note', { count: selectedNotePaths.length })
                            : t('{count} notes', { count: selectedNotePaths.length })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(', ') || t('plan.md only'),
                  })}
                </summary>
                <div className="mt-2.5 space-y-2 border-t border-border/50 pt-2.5">
                  {localBoard && (
                    <label className="flex items-center gap-2 text-foreground">
                      <input
                        type="checkbox"
                        checked={includeBoard}
                        disabled={busy}
                        onChange={(event) => {
                          setIncludeBoard(event.target.checked);
                          if (event.target.checked) {
                            setSelectedAssets((cur) => [...new Set([...cur, ...boardAttachments(localBoard)])]);
                          }
                        }}
                      />
                      {t('Include Board')}
                    </label>
                  )}
                  {localAssets.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-[11px] font-medium text-muted-foreground">{t('Attachments')}</p>
                      <div className="max-h-28 space-y-1 overflow-y-auto">
                        {localAssets.map((file) => (
                          <label key={file.path} className="flex items-center gap-2 break-all text-foreground">
                            <input
                              type="checkbox"
                              checked={selectedAssets.includes(file.path)}
                              disabled={busy}
                              onChange={(event) =>
                                setSelectedAssets((cur) =>
                                  event.target.checked ? [...cur, file.path] : cur.filter((p) => p !== file.path),
                                )
                              }
                            />
                            {file.path}
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  {localResearch.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-[11px] font-medium text-muted-foreground">{t('Research notes')}</p>
                      <div className="max-h-28 space-y-1 overflow-y-auto">
                        {localResearch.map((file) => (
                          <label key={file.path} className="flex items-center gap-2 break-all text-foreground">
                            <input
                              type="checkbox"
                              checked={selectedNotePaths.includes(file.path)}
                              disabled={busy}
                              onChange={(event) =>
                                setSelectedNotePaths((cur) =>
                                  event.target.checked ? [...cur, file.path] : cur.filter((p) => p !== file.path),
                                )
                              }
                            />
                            {file.path}
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </details>
            )}
          </div>
        )}

        {/* People with access */}
        <section aria-label={t('People with access')} className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">{t('People with access')}</h3>
          <div className="max-h-60 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border/70">
            {/* Owner row */}
            {isOwner && session.user && (
              <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  <UserAvatar
                    name={session.user.name}
                    email={session.user.email}
                    avatarUrl={session.user.avatarUrl}
                    size="md"
                  />
                  <div className="min-w-0">
                    <p className="truncate font-medium text-foreground">
                      {session.user.name || session.user.email} <span className="text-muted-foreground">({t('you')})</span>
                    </p>
                    {session.user.name && (
                      <p className="truncate text-[11px] text-muted-foreground">{session.user.email}</p>
                    )}
                  </div>
                </div>
                <span className="shrink-0 text-[11px] text-muted-foreground">{t('Owner')}</span>
              </div>
            )}

            {loadingMembers && !members.length && (
              <p className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('Loading people…')}
              </p>
            )}

            {members.map((member) => (
              <div key={member.email} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  <UserAvatar
                    name={member.name}
                    email={member.email}
                    avatarUrl={member.avatarUrl}
                    size="md"
                  />
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 truncate font-medium text-foreground">
                      <span className="truncate">{member.name || member.email}</span>
                      {!member.acceptedAt && (
                        <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                          {t('Pending')}
                        </span>
                      )}
                    </p>
                    {member.name && <p className="truncate text-[11px] text-muted-foreground">{member.email}</p>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isOwner ? (
                    <>
                      <select
                        aria-label={t('Permission for {email}', { email: member.email })}
                        value={member.role}
                        disabled={busy}
                        onChange={(event) => void changeMemberRole(member.email, event.target.value as ShareAccess)}
                        className="h-7 rounded-md border border-input bg-background px-2 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <option value="viewer">{t('Can view')}</option>
                        <option value="editor">{t('Can edit')}</option>
                      </select>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        aria-label={t('Remove {email}', { email: member.email })}
                        onClick={() => void removeMember(member.email)}
                        className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      >
                        {t('Remove')}
                      </Button>
                    </>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">
                      {member.role === 'editor' ? t('Can edit') : t('Can view')}
                    </span>
                  )}
                </div>
              </div>
            ))}

            {!loadingMembers && !members.length && !isOwner && (
              <p className="px-3 py-3 text-xs text-muted-foreground">{t('Only invited people can access this plan.')}</p>
            )}
          </div>
        </section>

        <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
          <div>
            {isOwner && sharedPlanId && (
              confirmStop ? (
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => void stopSharing()} className="h-8 text-xs">
                    {t('Confirm stop sharing')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmStop(false)} className="h-8 text-xs">
                    {t('Cancel')}
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmStop(true)}
                  className="h-8 gap-1.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('Stop sharing')}
                </Button>
              )
            )}
            {!isOwner && sharedPlanId && (
              confirmLeave ? (
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => void leavePlan()} className="h-8 text-xs">
                    {t('Confirm leave')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmLeave(false)} className="h-8 text-xs">
                    {t('Cancel')}
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmLeave(true)}
                  className="h-8 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {t('Leave plan')}
                </Button>
              )
            )}
          </div>
          <Button size="sm" onClick={() => onOpenChange(false)} className="h-8 text-xs">
            {t('Done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
