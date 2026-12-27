import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  FileAudio,
  FileCode2,
  FileImage,
  FilePlus2,
  FileText,
  Film,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Loader2,
  MoreHorizontal,
  Pencil,
  PlusCircle,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { BoardThumbnail } from './planning-board-content';
import { PlanningMedia } from './planning-media';
import {
  deletePlanFile,
  isSharedPlanningWorkspace,
  renamePlanFile,
  type PlanningCoverFit,
  type PlanningFile,
} from '@/stores/planning-store';
import { invalidatePlanningMediaGrant } from '@/lib/planning-media-cache';
import { useI18n } from '@/stores/language-store';

export interface PlanningFilesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  planId: string;
  files: PlanningFile[];
  readOnly?: boolean;
  pending?: boolean;
  sharedRevision?: number | null;
  onUploadFiles: (files: File[]) => void;
  onNewResearchNote?: () => void;
  onOpenDocument: (path: string) => void;
  onInsertAsset?: (file: PlanningFile) => void;
  onSetBranding?: (assetPath: string, fit: PlanningCoverFit) => void;
  onFilesMutated: (info?: {
    kind: 'rename' | 'delete';
    oldPath: string;
    newPath?: string;
    updatedBoard?: boolean;
    updatedDocuments?: string[];
  }) => void;
  onNotice?: (message: string) => void;
}

type FileFilterTab = 'all' | 'media' | 'documents';

const fileSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const basenameOf = (filePath: string) => filePath.split('/').pop() || filePath;

const folderOf = (filePath: string) => {
  const idx = filePath.lastIndexOf('/');
  return idx > 0 ? filePath.slice(0, idx) : '';
};

const isImageFile = (file: PlanningFile) =>
  file.mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.path);

const isVideoFile = (file: PlanningFile) =>
  file.mimeType.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.path);

const isAudioFile = (file: PlanningFile) =>
  file.mimeType.startsWith('audio/') || /\.(mp3|wav|ogg)$/i.test(file.path);

const isDocumentFile = (file: PlanningFile) =>
  file.path === 'plan.md' || (file.path.startsWith('research/') && /\.md$/i.test(file.path));

const extBadge = (filePath: string) => {
  const parts = filePath.split('.');
  return parts.length > 1 ? parts.pop()!.toUpperCase().slice(0, 6) : '';
};

function FileTypeIcon({ file, className = 'h-4 w-4' }: { file: PlanningFile; className?: string }) {
  if (isImageFile(file)) return <FileImage className={className} />;
  if (isVideoFile(file)) return <Film className={className} />;
  if (isAudioFile(file)) return <FileAudio className={className} />;
  if (/\.(json|csv|txt)$/i.test(file.path)) return <FileCode2 className={className} />;
  return <FileText className={className} />;
}

export function PlanningFilesDialog({
  open,
  onOpenChange,
  workspaceId,
  planId,
  files,
  readOnly = false,
  pending = false,
  sharedRevision,
  onUploadFiles,
  onNewResearchNote,
  onOpenDocument,
  onInsertAsset,
  onSetBranding,
  onFilesMutated,
  onNotice,
}: PlanningFilesDialogProps) {
  const { t } = useI18n();
  const isShared = isSharedPlanningWorkspace(workspaceId);
  const uploadInput = useRef<HTMLInputElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);

  const [filterTab, setFilterTab] = useState<FileFilterTab>('all');
  const [search, setSearch] = useState('');
  const [mediaLayout, setMediaLayout] = useState<'grid' | 'list'>('grid');
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  // Rename modal state
  const [renameTarget, setRenameTarget] = useState<PlanningFile | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState('');

  // Delete modal state
  const [deleteTarget, setDeleteTarget] = useState<PlanningFile | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  useEffect(() => {
    if (!open) {
      setPreviewPath(null);
      setSearch('');
      setDragging(false);
      setRenameTarget(null);
      setDeleteTarget(null);
      setRenameError('');
      setDeleteError('');
    }
  }, [open]);

  useEffect(() => {
    if (previewPath && !files.some((f) => f.path === previewPath)) {
      setPreviewPath(null);
    }
  }, [files, previewPath]);

  useEffect(() => {
    if (!renameTarget) return;
    const frame = requestAnimationFrame(() => {
      const input = renameInput.current;
      if (!input) return;
      input.focus();
      const dot = input.value.lastIndexOf('.');
      if (dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [renameTarget]);

  const { documentFiles, assetFiles } = useMemo(() => {
    const docs: PlanningFile[] = [];
    const assets: PlanningFile[] = [];
    for (const file of files) {
      if (isDocumentFile(file)) docs.push(file);
      else assets.push(file);
    }
    docs.sort((a, b) => (a.path === 'plan.md' ? -1 : b.path === 'plan.md' ? 1 : a.path.localeCompare(b.path)));
    assets.sort((a, b) => a.path.localeCompare(b.path));
    return { documentFiles: docs, assetFiles: assets };
  }, [files]);

  const normalizedSearch = search.trim().toLowerCase();
  const filteredDocs = useMemo(
    () =>
      normalizedSearch
        ? documentFiles.filter((f) => f.path.toLowerCase().includes(normalizedSearch))
        : documentFiles,
    [documentFiles, normalizedSearch],
  );
  const filteredAssets = useMemo(
    () =>
      normalizedSearch
        ? assetFiles.filter((f) => f.path.toLowerCase().includes(normalizedSearch))
        : assetFiles,
    [assetFiles, normalizedSearch],
  );

  const previewFile = useMemo(
    () => (previewPath ? files.find((f) => f.path === previewPath) ?? null : null),
    [files, previewPath],
  );

  const canModifyFile = (file: PlanningFile) => {
    if (readOnly || file.path === 'plan.md') return false;
    if (isShared && !file.path.startsWith('research/')) return false;
    return true;
  };

  const copyPath = (filePath: string) => {
    void navigator.clipboard?.writeText(filePath);
    setCopiedPath(filePath);
    onNotice?.(t('Copied {path}', { path: filePath }));
    setTimeout(() => {
      setCopiedPath((current) => (current === filePath ? null : current));
    }, 1800);
  };

  const openRename = (file: PlanningFile) => {
    setRenameTarget(file);
    setRenameValue(basenameOf(file.path));
    setRenameError('');
  };

  const submitRename = async () => {
    if (!renameTarget || renameBusy) return;
    const folder = folderOf(renameTarget.path);
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError(t('Enter a file name.'));
      return;
    }
    if (/[\\/:<>"|?*]/.test(trimmed) || trimmed.startsWith('.')) {
      setRenameError(t('File name contains unsupported characters.'));
      return;
    }
    let nextName = trimmed;
    if (renameTarget.path.startsWith('research/') && !/\.md$/i.test(nextName)) {
      nextName = `${nextName}.md`;
    }
    const nextPath = folder ? `${folder}/${nextName}` : nextName;
    if (nextPath === renameTarget.path) {
      setRenameTarget(null);
      return;
    }
    setRenameBusy(true);
    setRenameError('');
    try {
      const result = await renamePlanFile(workspaceId, planId, {
        fromPath: renameTarget.path,
        toPath: nextPath,
        ...(isShared && sharedRevision != null ? { expectedRevision: String(sharedRevision) } : {}),
      });
      invalidatePlanningMediaGrant(workspaceId, planId, renameTarget.path);
      if (previewPath === renameTarget.path) setPreviewPath(result.newPath);
      setRenameTarget(null);
      onFilesMutated({
        kind: 'rename',
        oldPath: result.oldPath,
        newPath: result.newPath,
        updatedBoard: result.updatedReferences?.board,
        updatedDocuments: result.updatedReferences?.documents,
      });
      onNotice?.(t('Renamed to {name}', { name: basenameOf(result.newPath) }));
    } catch (cause) {
      setRenameError(cause instanceof Error ? cause.message : t('Could not rename this file.'));
    } finally {
      setRenameBusy(false);
    }
  };

  const openDelete = (file: PlanningFile) => {
    setDeleteTarget(file);
    setDeleteError('');
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      const targetPath = deleteTarget.path;
      const result = await deletePlanFile(
        workspaceId,
        planId,
        targetPath,
        isShared && sharedRevision != null ? String(sharedRevision) : undefined,
      );
      invalidatePlanningMediaGrant(workspaceId, planId, targetPath);
      if (previewPath === targetPath) setPreviewPath(null);
      setDeleteTarget(null);
      onFilesMutated({
        kind: 'delete',
        oldPath: targetPath,
        updatedBoard: result.updatedBoard,
      });
      onNotice?.(t('Deleted {name}', { name: basenameOf(targetPath) }));
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : t('Could not delete this file.'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const renderFileMenu = (file: PlanningFile) => {
    const isAsset = file.path.startsWith('assets/');
    const isImage = isAsset && isImageFile(file);
    const editable = canModifyFile(file);
    const isCore = file.path === 'plan.md';

    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={t('File actions for {name}', { name: basenameOf(file.path) })}
            onClick={(event) => event.stopPropagation()}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48" onClick={(event) => event.stopPropagation()}>
          {isDocumentFile(file) ? (
            <DropdownMenuItem
              onSelect={() => {
                onOpenChange(false);
                onOpenDocument(file.path);
              }}
            >
              <Eye className="mr-2 h-3.5 w-3.5" />
              {t('Open document')}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => setPreviewPath(file.path)}>
              <Eye className="mr-2 h-3.5 w-3.5" />
              {t('Preview')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => copyPath(file.path)}>
            {copiedPath === file.path ? (
              <Check className="mr-2 h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="mr-2 h-3.5 w-3.5" />
            )}
            {t('Copy path')}
          </DropdownMenuItem>

          {isAsset && !readOnly && (
            <>
              <DropdownMenuSeparator />
              {isImage && onSetBranding && (
                <>
                  <DropdownMenuItem disabled={pending} onSelect={() => onSetBranding(file.path, 'cover')}>
                    <ImageIcon className="mr-2 h-3.5 w-3.5" />
                    {t('Set as cover')}
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={pending} onSelect={() => onSetBranding(file.path, 'logo')}>
                    <Sparkles className="mr-2 h-3.5 w-3.5" />
                    {t('Set as logo')}
                  </DropdownMenuItem>
                </>
              )}
              {onInsertAsset && (
                <DropdownMenuItem disabled={pending} onSelect={() => onInsertAsset(file)}>
                  <PlusCircle className="mr-2 h-3.5 w-3.5" />
                  {t('Insert in document')}
                </DropdownMenuItem>
              )}
            </>
          )}

          {!isCore && !readOnly && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!editable || pending} onSelect={() => openRename(file)}>
                <Pencil className="mr-2 h-3.5 w-3.5" />
                {t('Rename')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!editable || pending}
                className="text-destructive focus:text-destructive"
                onSelect={() => openDelete(file)}
              >
                <Trash2 className="mr-2 h-3.5 w-3.5" />
                {t('Delete')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const showDocs = filterTab === 'all' || filterTab === 'documents';
  const showMedia = filterTab === 'all' || filterTab === 'media';
  const hasVisibleResults =
    (showDocs && filteredDocs.length > 0) || (showMedia && filteredAssets.length > 0);

  return (
    <>
      <input
        ref={uploadInput}
        type="file"
        multiple
        className="hidden"
        aria-label={t('Import plan files')}
        accept=".md,.png,.jpg,.jpeg,.webp,.gif,.mp4,.webm,.mov,.mp3,.wav,.ogg,.pdf,.txt,.csv,.json"
        onChange={(event) => {
          const incoming = Array.from(event.target.files || []);
          if (incoming.length) onUploadFiles(incoming);
          event.target.value = '';
        }}
      />

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[86vh] w-[calc(100vw-2rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
          {/* Header */}
          <div className="flex flex-col gap-3 border-b border-border/80 px-5 py-4 pr-12 sm:flex-row sm:items-center sm:justify-between">
            <DialogHeader className="min-w-0 flex-1 space-y-0.5 text-left">
              <DialogTitle className="text-base font-semibold tracking-tight">
                {t('Files & research')}
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                {t("Upload references, write research notes and preview media. Everything stays in this plan's folder.")}
              </DialogDescription>
            </DialogHeader>
            {!readOnly && (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 rounded-lg text-xs"
                  disabled={pending}
                  onClick={() => uploadInput.current?.click()}
                >
                  <Upload className="h-3.5 w-3.5" />
                  {t('Add files')}
                </Button>
                {onNewResearchNote && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 gap-1.5 rounded-lg text-xs"
                    disabled={pending}
                    onClick={() => {
                      onOpenChange(false);
                      onNewResearchNote();
                    }}
                  >
                    <FilePlus2 className="h-3.5 w-3.5" />
                    {t('New research note')}
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Filter & Search Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border/60 bg-muted/20 px-5 py-2.5">
            <div role="tablist" aria-label={t('Filter plan files')} className="inline-flex rounded-lg bg-muted/70 p-0.5">
              {(
                [
                  { id: 'all', label: t('All'), count: files.length },
                  { id: 'media', label: t('Media'), count: assetFiles.length },
                  { id: 'documents', label: t('Documents'), count: documentFiles.length },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filterTab === tab.id}
                  onClick={() => setFilterTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    filterTab === tab.id
                      ? 'bg-background text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="rounded bg-muted/80 px-1 py-px text-[10px] tabular-nums text-muted-foreground">
                    {tab.count}
                  </span>
                </button>
              ))}
            </div>

            <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-initial">
              <div className="relative w-full max-w-[220px]">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t('Filter files…')}
                  aria-label={t('Filter files')}
                  className="h-7 rounded-lg pl-8 pr-7 text-xs"
                />
                {search && (
                  <button
                    type="button"
                    aria-label={t('Clear search')}
                    onClick={() => setSearch('')}
                    className="absolute right-2 top-1.5 rounded p-0.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              {showMedia && (
                <div className="inline-flex shrink-0 rounded-lg border border-border/70 bg-background p-0.5">
                  <button
                    type="button"
                    aria-label={t('Grid view')}
                    aria-pressed={mediaLayout === 'grid'}
                    onClick={() => setMediaLayout('grid')}
                    className={`rounded-md p-1 transition-colors ${
                      mediaLayout === 'grid'
                        ? 'bg-muted text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('List view')}
                    aria-pressed={mediaLayout === 'list'}
                    onClick={() => setMediaLayout('list')}
                    className={`rounded-md p-1 transition-colors ${
                      mediaLayout === 'list'
                        ? 'bg-muted text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <List className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Scrollable Body with Drag & Drop */}
          <div
            className="relative min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4"
            onDragOver={(event) => {
              if (!readOnly && event.dataTransfer.types.includes('Files')) {
                event.preventDefault();
                if (!dragging) setDragging(true);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragging(false);
              }
            }}
            onDrop={(event) => {
              setDragging(false);
              if (!readOnly && event.dataTransfer.files.length) {
                event.preventDefault();
                onUploadFiles(Array.from(event.dataTransfer.files));
              }
            }}
          >
            {dragging && (
              <div className="pointer-events-none absolute inset-3 z-20 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary bg-background/90 backdrop-blur-xs">
                <Upload className="h-7 w-7 text-primary" />
                <p className="text-sm font-medium text-foreground">{t('Drop files to add to this plan')}</p>
              </div>
            )}

            {/* Inline Media Preview Card */}
            {previewFile && (
              <div className="rounded-xl border border-primary/30 bg-card/90 p-3 shadow-xs">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <FileTypeIcon file={previewFile} className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-foreground" title={previewFile.path}>
                        {basenameOf(previewFile.path)}
                      </p>
                      <p className="truncate font-mono text-[10px] text-muted-foreground">
                        {previewFile.path} · {fileSize(previewFile.byteSize)}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 gap-1 px-2 text-[11px]"
                      onClick={() => copyPath(previewFile.path)}
                    >
                      {copiedPath === previewFile.path ? (
                        <Check className="h-3 w-3 text-emerald-500" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {t('Copy path')}
                    </Button>
                    {!readOnly && isImageFile(previewFile) && onSetBranding && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px]"
                          disabled={pending}
                          onClick={() => onSetBranding(previewFile.path, 'cover')}
                        >
                          {t('Set as cover')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px]"
                          disabled={pending}
                          onClick={() => onSetBranding(previewFile.path, 'logo')}
                        >
                          {t('Set as logo')}
                        </Button>
                      </>
                    )}
                    {!readOnly && onInsertAsset && previewFile.path.startsWith('assets/') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 px-2 text-[11px]"
                        disabled={pending}
                        onClick={() => onInsertAsset(previewFile)}
                      >
                        <PlusCircle className="h-3 w-3" />
                        {t('Insert in document')}
                      </Button>
                    )}
                    {canModifyFile(previewFile) && (
                      <>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          aria-label={t('Rename')}
                          title={t('Rename')}
                          onClick={() => openRename(previewFile)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          aria-label={t('Delete')}
                          title={t('Delete')}
                          onClick={() => openDelete(previewFile)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-7 w-7"
                      aria-label={t('Close preview')}
                      onClick={() => setPreviewPath(null)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                <div className="[&>figure]:my-0">
                  <PlanningMedia
                    key={previewFile.path}
                    workspaceId={workspaceId}
                    planId={planId}
                    path={previewFile.path}
                  />
                </div>
              </div>
            )}

            {/* Documents & Research Section */}
            {showDocs && filteredDocs.length > 0 && (
              <section aria-label={t('Documents')} className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('Documents & research')}
                  </h3>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {filteredDocs.length}
                  </span>
                </div>
                <div className="grid gap-1.5">
                  {filteredDocs.map((file) => {
                    const isCore = file.path === 'plan.md';
                    const editable = canModifyFile(file);
                    return (
                      <div
                        key={file.path}
                        className="group flex min-w-0 items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-3 py-2 transition-colors hover:border-border hover:bg-accent/25"
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => {
                            onOpenChange(false);
                            onOpenDocument(file.path);
                          }}
                        >
                          <span
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                              isCore ? 'bg-primary/10 text-primary' : 'bg-muted/80 text-muted-foreground'
                            }`}
                          >
                            <FileText className="h-4 w-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-xs font-medium text-foreground group-hover:text-primary">
                                {basenameOf(file.path)}
                              </span>
                              {isCore && (
                                <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium text-primary">
                                  {t('Core plan')}
                                </span>
                              )}
                            </div>
                            {!isCore && (
                              <span className="block truncate font-mono text-[10px] text-muted-foreground">
                                {file.path}
                              </span>
                            )}
                          </div>
                        </button>
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                          {fileSize(file.byteSize)}
                        </span>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {editable && (
                            <>
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground opacity-80 hover:text-foreground group-hover:opacity-100"
                                aria-label={t('Rename {name}', { name: basenameOf(file.path) })}
                                title={t('Rename')}
                                onClick={() => openRename(file)}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7 text-muted-foreground opacity-80 hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100"
                                aria-label={t('Delete {name}', { name: basenameOf(file.path) })}
                                title={t('Delete')}
                                onClick={() => openDelete(file)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </>
                          )}
                          {renderFileMenu(file)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Assets & Media Section */}
            {showMedia && (
              <section aria-label={t('Media & attachments')} className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('Media & attachments')}
                  </h3>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {filteredAssets.length}
                  </span>
                </div>

                {filteredAssets.length > 0 ? (
                  mediaLayout === 'grid' ? (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
                      {filteredAssets.map((file) => {
                        const isImage = isImageFile(file);
                        const selected = previewPath === file.path;
                        const editable = canModifyFile(file);
                        return (
                          <div
                            key={file.path}
                            className={`group flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors ${
                              selected
                                ? 'border-primary bg-primary/5 ring-1 ring-primary/30'
                                : 'border-border/75 bg-card/70 hover:border-border hover:bg-card'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setPreviewPath(selected ? null : file.path)}
                              className="relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              aria-label={t('Preview {name}', { name: basenameOf(file.path) })}
                            >
                              {isImage ? (
                                <BoardThumbnail
                                  workspaceId={workspaceId}
                                  planId={planId}
                                  path={file.path}
                                  eager
                                  className="h-full w-full"
                                />
                              ) : (
                                <div className="flex flex-col items-center gap-1.5 text-muted-foreground">
                                  <FileTypeIcon file={file} className="h-7 w-7" />
                                  <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] font-medium">
                                    {extBadge(file.path) || 'FILE'}
                                  </span>
                                </div>
                              )}
                              <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-background/85 via-background/30 to-transparent px-2.5 pb-1.5 pt-5 opacity-0 transition-opacity group-hover:opacity-100">
                                <span className="inline-flex items-center gap-1 rounded-md bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground shadow-xs">
                                  <Eye className="h-3 w-3" />
                                  {t('Preview')}
                                </span>
                                <span className="rounded bg-background/90 px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                                  {fileSize(file.byteSize)}
                                </span>
                              </span>
                            </button>

                            <div className="flex min-w-0 items-center gap-1.5 border-t border-border/60 px-2.5 py-2">
                              <div className="min-w-0 flex-1">
                                <p
                                  className="truncate text-xs font-medium text-foreground"
                                  title={file.path}
                                >
                                  {basenameOf(file.path)}
                                </p>
                                <p className="text-[10px] tabular-nums text-muted-foreground">
                                  {fileSize(file.byteSize)}
                                  {extBadge(file.path) ? ` · ${extBadge(file.path)}` : ''}
                                </p>
                              </div>
                              {editable && (
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  className="h-7 w-7 shrink-0 text-muted-foreground opacity-80 hover:text-foreground group-hover:opacity-100"
                                  aria-label={t('Rename {name}', { name: basenameOf(file.path) })}
                                  title={t('Rename')}
                                  onClick={() => openRename(file)}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </Button>
                              )}
                              {renderFileMenu(file)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid gap-1.5">
                      {filteredAssets.map((file) => {
                        const isImage = isImageFile(file);
                        const selected = previewPath === file.path;
                        const editable = canModifyFile(file);
                        return (
                          <div
                            key={file.path}
                            className={`group flex min-w-0 items-center gap-3 rounded-xl border px-3 py-2 transition-colors ${
                              selected
                                ? 'border-primary/50 bg-primary/5'
                                : 'border-border/70 bg-card/60 hover:border-border hover:bg-accent/25'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setPreviewPath(selected ? null : file.path)}
                              className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {isImage ? (
                                <BoardThumbnail
                                  workspaceId={workspaceId}
                                  planId={planId}
                                  path={file.path}
                                  eager
                                  className="h-10 w-10 shrink-0 rounded-lg border border-border/50"
                                />
                              ) : (
                                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted/80 text-muted-foreground">
                                  <FileTypeIcon file={file} className="h-4 w-4" />
                                </span>
                              )}
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-xs font-medium text-foreground group-hover:text-primary" title={file.path}>
                                  {basenameOf(file.path)}
                                </p>
                                <p className="truncate font-mono text-[10px] text-muted-foreground">
                                  {file.path}
                                </p>
                              </div>
                            </button>
                            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                              {fileSize(file.byteSize)}
                            </span>
                            <div className="flex shrink-0 items-center gap-0.5">
                              {editable && (
                                <>
                                  <Button
                                    type="button"
                                    size="icon"
                                    variant="ghost"
                                    className="h-7 w-7 text-muted-foreground opacity-80 hover:text-foreground group-hover:opacity-100"
                                    aria-label={t('Rename {name}', { name: basenameOf(file.path) })}
                                    title={t('Rename')}
                                    onClick={() => openRename(file)}
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button
                                    type="button"
                                    size="icon"
                                    variant="ghost"
                                    className="h-7 w-7 text-muted-foreground opacity-80 hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100"
                                    aria-label={t('Delete {name}', { name: basenameOf(file.path) })}
                                    title={t('Delete')}
                                    onClick={() => openDelete(file)}
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </Button>
                                </>
                              )}
                              {renderFileMenu(file)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )
                ) : (
                  !normalizedSearch && !readOnly && (
                    <button
                      type="button"
                      onClick={() => uploadInput.current?.click()}
                      className="flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-border px-4 py-8 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:bg-muted/20 hover:text-foreground"
                    >
                      <Upload className="h-6 w-6 text-primary/70" />
                      <span className="font-medium text-foreground">{t('Drop files here or click to upload')}</span>
                      <span>{t('Images, videos, documents and Markdown notes')}</span>
                    </button>
                  )
                )}
              </section>
            )}

            {!hasVisibleResults && normalizedSearch && (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-10 text-center">
                <Search className="mb-2 h-5 w-5 text-muted-foreground" />
                <p className="text-xs font-medium text-foreground">{t('No files match "{query}"', { query: search })}</p>
                <Button type="button" size="sm" variant="ghost" className="mt-2 h-7 text-xs" onClick={() => setSearch('')}>
                  {t('Clear search')}
                </Button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Rename File Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !renameBusy) {
            setRenameTarget(null);
            setRenameError('');
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('Rename file')}</DialogTitle>
            <DialogDescription>
              {t('Board covers, galleries, and document links referencing this file will update automatically.')}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submitRename();
            }}
          >
            <div className="space-y-2">
              <label htmlFor="planning-file-rename-input" className="block text-xs font-medium text-foreground">
                {t('File name')}
              </label>
              <div className="flex items-center gap-1.5">
                {renameTarget && folderOf(renameTarget.path) && (
                  <span className="shrink-0 rounded-md bg-muted px-2 py-2 font-mono text-[11px] text-muted-foreground">
                    {folderOf(renameTarget.path)}/
                  </span>
                )}
                <Input
                  ref={renameInput}
                  id="planning-file-rename-input"
                  value={renameValue}
                  maxLength={180}
                  onChange={(event) => {
                    setRenameValue(event.target.value);
                    if (renameError) setRenameError('');
                  }}
                  placeholder={t('e.g. moodboard-kitchen.jpg')}
                  className="min-w-0 flex-1 text-xs"
                />
              </div>
              {renameError && (
                <p role="alert" className="text-xs text-destructive">
                  {renameError}
                </p>
              )}
            </div>
            <DialogFooter className="mt-5">
              <Button
                type="button"
                variant="outline"
                disabled={renameBusy}
                onClick={() => {
                  setRenameTarget(null);
                  setRenameError('');
                }}
              >
                {t('Cancel')}
              </Button>
              <Button type="submit" disabled={!renameValue.trim() || renameBusy}>
                {renameBusy && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
                {t('Save name')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete File Confirmation Dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleteBusy) {
            setDeleteTarget(null);
            setDeleteError('');
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('Delete file permanently?')}</DialogTitle>
            <DialogDescription>
              {t('This file will be permanently removed from this plan. This action cannot be undone.')}
            </DialogDescription>
          </DialogHeader>
          {deleteTarget && (
            <div className="flex items-center gap-3 rounded-xl border border-border bg-muted/30 p-3">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-background text-muted-foreground">
                <FileTypeIcon file={deleteTarget} className="h-4 w-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-foreground">{basenameOf(deleteTarget.path)}</p>
                <p className="truncate font-mono text-[10px] text-muted-foreground">
                  {deleteTarget.path} · {fileSize(deleteTarget.byteSize)}
                </p>
              </div>
            </div>
          )}
          {deleteError && (
            <p role="alert" className="text-xs text-destructive">
              {deleteError}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button
              type="button"
              variant="outline"
              disabled={deleteBusy}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError('');
              }}
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteBusy}
              onClick={() => void confirmDelete()}
            >
              {deleteBusy ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <Trash2 className="mr-2 h-3.5 w-3.5" />}
              {t('Delete permanently')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
