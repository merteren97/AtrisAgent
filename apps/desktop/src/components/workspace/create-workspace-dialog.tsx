import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { useWorkspaceStore } from '../../stores/workspace-store';
import { useManualStore } from '@/stores/manual-store';
import { useSettingsStore } from '@/stores/settings-store';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { FolderOpen, Loader2, GitBranch, AlertCircle, CheckCircle2, Pencil } from 'lucide-react';
import { useI18n, t as translateGlobal } from '@/stores/language-store';

interface CreateWorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface WorkspaceInspection {
  path: string;
  name: string;
  isGit: boolean;
  gitRoot?: string | null;
  branch?: string | null;
  dirty: boolean;
  projectTypes: string[];
}

function folderName(value: string): string {
  const clean = value.trim().replace(/[/\\]+$/, '');
  return clean.split(/[/\\]/).pop() || translateGlobal('Workspace');
}

export function CreateWorkspaceDialog({ open, onOpenChange }: CreateWorkspaceDialogProps) {
  const { t } = useI18n();
  const createWorkspace = useWorkspaceStore(state => state.createWorkspace);
  const [path, setPath] = useState('');
  const [inspection, setInspection] = useState<WorkspaceInspection | null>(null);
  const [customName, setCustomName] = useState('');
  const [editingName, setEditingName] = useState(false);
  const [isInspecting, setIsInspecting] = useState(false);
  const [isOpening, setIsOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Native picker and inspect calls can finish after the path or dialog changes.
  const requestId = useRef(0);

  const reset = useCallback(() => {
    requestId.current += 1;
    setPath('');
    setInspection(null);
    setCustomName('');
    setEditingName(false);
    setError(null);
    setIsInspecting(false);
    setIsOpening(false);
  }, []);

  useLayoutEffect(() => {
    if (!open) reset();
    return () => { requestId.current += 1; };
  }, [open, reset]);

  const handleOpenChange = (value: boolean) => {
    if (!value) reset();
    onOpenChange(value);
  };

  const inspectPath = async (candidate: string, request?: number) => {
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const current = request ?? ++requestId.current;
    setPath(trimmed);
    setInspection(null);
    setEditingName(false);
    setIsInspecting(true);
    setError(null);
    try {
      const result = await invoke<WorkspaceInspection>('inspect_workspace_path', { path: trimmed });
      if (current !== requestId.current) return;
      setInspection(result);
      setPath(result.path);
      setCustomName(result.name);
    } catch (err: any) {
      if (current !== requestId.current) return;
      setCustomName(folderName(trimmed));
      setError(typeof err === 'string' ? err : err?.message || t('Could not inspect this project folder.'));
    } finally {
      if (current === requestId.current) setIsInspecting(false);
    }
  };

  const handleSelectFolder = async () => {
    const current = ++requestId.current;
    setIsInspecting(true);
    setError(null);
    try {
      const selected = await openDialog({ directory: true, multiple: false, title: t('Open project folder') });
      if (current !== requestId.current || !selected) return;
      const selectedPath = Array.isArray(selected) ? selected[0] : selected;
      if (selectedPath) await inspectPath(String(selectedPath), current);
    } catch (err: any) {
      if (current === requestId.current) setError(err?.message || t('The native folder picker could not be opened.'));
    } finally {
      if (current === requestId.current) setIsInspecting(false);
    }
  };

  const handleOpen = async () => {
    if (!inspection) {
      await inspectPath(path);
      return;
    }
    const current = ++requestId.current;
    setIsOpening(true);
    setError(null);
    try {
      const workspace = await createWorkspace(
        (customName || inspection.name).trim(),
        inspection.path,
        inspection.isGit,
      );
      if (current !== requestId.current) return;
      if (!workspace) throw new Error(useWorkspaceStore.getState().error || t('Workspace could not be opened.'));
      useManualStore.setState({ creating: false, mode: 'choose' });
      useSettingsStore.getState().setActiveView('chat');
      handleOpenChange(false);
    } catch (err: any) {
      if (current === requestId.current) setError(err?.message || t('Workspace could not be opened.'));
    } finally {
      if (current === requestId.current) setIsOpening(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
    >
      <DialogContent className="sm:max-w-[520px] border-border bg-card shadow-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-semibold">
            <FolderOpen className="h-4 w-4 text-primary" />
            {t('Open project')}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {t('Choose a local project folder. AtrisAgent will inspect the repository and remember it as a workspace.')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          <button
            type="button"
            onClick={() => void handleSelectFolder()}
            disabled={isOpening}
            className="flex w-full items-center gap-3 rounded-xl border border-dashed border-border bg-muted/15 p-4 text-left transition-colors hover:border-primary/50 hover:bg-primary/[0.03]"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
              {isInspecting ? <Loader2 className="h-4 w-4 animate-spin text-primary" /> : <FolderOpen className="h-4 w-4 text-primary" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{inspection ? t('Choose a different folder') : t('Choose project folder')}</span>
              <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                {inspection?.path || path || t('Browse your local filesystem')}
              </span>
            </span>
          </button>

          {!inspection && (
            <div className="flex items-center gap-2">
              <Input
                value={path}
                onChange={(event) => {
                  requestId.current += 1;
                  setPath(event.target.value);
                  setIsInspecting(false);
                  setError(null);
                }}
                onKeyDown={(event) => { if (event.key === 'Enter') void inspectPath(path); }}
                placeholder={t('Or paste an absolute project path…')}
                className="h-9 bg-background font-mono text-[11px]"
              />
              <Button variant="outline" size="sm" className="h-9" disabled={!path.trim() || isInspecting} onClick={() => void inspectPath(path)}>
                {t('Inspect')}
              </Button>
            </div>
          )}

          {inspection && (
            <div className="overflow-hidden rounded-xl border border-border bg-background/60">
              <div className="flex items-start gap-3 border-b border-border px-4 py-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                  <FolderOpen className="h-4 w-4 text-primary" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {editingName ? (
                      <Input
                        autoFocus
                        value={customName}
                        onChange={(event) => setCustomName(event.target.value)}
                        onBlur={() => setEditingName(false)}
                        onKeyDown={(event) => { if (event.key === 'Enter') setEditingName(false); }}
                        className="h-7 max-w-[260px] text-xs font-semibold"
                      />
                    ) : (
                      <span className="truncate text-sm font-semibold">{customName || inspection.name}</span>
                    )}
                    {!editingName && (
                      <Button variant="ghost" size="icon" className="h-6 w-6 text-muted-foreground" onClick={() => setEditingName(true)}>
                        <Pencil className="h-3 w-3" />
                      </Button>
                    )}
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">{inspection.path}</p>
                </div>
              </div>

              <div className="space-y-2 px-4 py-3 text-[11px]">
                <div className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2 text-muted-foreground"><GitBranch className="h-3.5 w-3.5" />Git</span>
                  {inspection.isGit ? (
                    <span className="flex items-center gap-2">
                      <Badge variant="outline" className="h-5 px-1.5 text-[9px]">{inspection.branch || t('detached HEAD')}</Badge>
                      <span className={inspection.dirty ? 'text-amber-400' : 'text-emerald-400'}>{inspection.dirty ? t('Changes present') : t('Clean')}</span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{t('Not a Git repository')}</span>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{t('Detected stack')}</span>
                  <div className="flex flex-wrap justify-end gap-1">
                    {inspection.projectTypes.length > 0
                      ? inspection.projectTypes.map((type) => <Badge key={type} variant="secondary" className="h-5 px-1.5 text-[9px]">{type}</Badge>)
                      : <span className="text-muted-foreground">{t('Generic project')}</span>}
                  </div>
                </div>

                {inspection.isGit && inspection.gitRoot && inspection.gitRoot !== inspection.path && (
                  <div className="rounded-md bg-muted/30 px-2.5 py-2 text-[10px] text-muted-foreground">
                    <CheckCircle2 className="mr-1 inline h-3 w-3 text-emerald-400" />
                    {t('This folder is inside the Git repository at')}{' '}<span className="font-mono">{inspection.gitRoot}</span>.
                  </div>
                )}
              </div>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => handleOpenChange(false)} disabled={isOpening}>{t('Cancel')}</Button>
          <Button size="sm" onClick={() => void handleOpen()} disabled={isOpening || isInspecting || (!inspection && !path.trim())}>
            {isOpening && <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />}
            {inspection ? t('Open workspace') : t('Inspect folder')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
