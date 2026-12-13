import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  BookOpen,
  Bot,
  File,
  Folder,
  Globe,
  Plug,
  Search,
  Settings,
  TerminalSquare,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { navigateToActivityTarget } from '@/lib/activity-navigation';
import type { ActivityMode } from '@/lib/activity-types';
import { useActivityStore } from '@/stores/activity-store';
import { useManualStore } from '@/stores/manual-store';
import { useMissionStore } from '@/stores/mission-store';
import { useRightDockStore } from '@/stores/right-dock-store';
import { useSettingsStore } from '@/stores/settings-store';
import { orderWorkspaces, useWorkspaceStore } from '@/stores/workspace-store';
import { useI18n } from '@/stores/language-store';

interface PaletteItem {
  id: string;
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  type: string;
  onSelect: () => void;
}

function modeIcon(mode: ActivityMode): LucideIcon {
  if (mode === 'manual') return TerminalSquare;
  if (mode === 'planning') return BookOpen;
  return Workflow;
}

function modeLabel(mode: ActivityMode): string {
  if (mode === 'manual') return 'Manual';
  if (mode === 'planning') return 'Plan';
  return 'Orchestrator';
}

export function CommandPalette() {
  const { t } = useI18n();
  const { commandPaletteOpen, setCommandPaletteOpen, setActiveView } = useSettingsStore(useShallow((state) => ({
    commandPaletteOpen: state.commandPaletteOpen,
    setCommandPaletteOpen: state.setCommandPaletteOpen,
    setActiveView: state.setActiveView,
  })));
  const { workspaces, workspaceOrder, pinnedWorkspaceIds, setActiveWorkspace } = useWorkspaceStore(useShallow((state) => ({
    workspaces: state.workspaces,
    workspaceOrder: state.workspaceOrder,
    pinnedWorkspaceIds: state.pinnedWorkspaceIds,
    setActiveWorkspace: state.setActiveWorkspace,
  })));
  const { missions, setActiveMission } = useMissionStore(useShallow((state) => ({
    missions: state.missions,
    setActiveMission: state.setActiveMission,
  })));
  const activityItems = useActivityStore((state) => state.items);

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commandPaletteOpen, setCommandPaletteOpen]);

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery('');
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [commandPaletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const activityMissionIds = new Set(
      activityItems
        .filter((item) => item.mode === 'orchestrator' && item.target.missionId)
        .map((item) => item.target.missionId!),
    );

    const staticItems: PaletteItem[] = [
      { id: 'view-chat', title: t('Go to Chat'), icon: Activity, type: t('View'), onSelect: () => setActiveView('chat') },
      { id: 'view-dashboard', title: t('Go to Insights'), icon: Activity, type: t('View'), onSelect: () => setActiveView('dashboard') },
      { id: 'view-agents', title: t('Go to Agents'), icon: Bot, type: t('View'), onSelect: () => setActiveView('agents') },
      { id: 'view-accounts', title: t('Go to Accounts & Models'), icon: Settings, type: t('View'), onSelect: () => setActiveView('accounts') },
      { id: 'view-integrations', title: t('Go to Integrations'), icon: Plug, type: t('View'), onSelect: () => setActiveView('integrations') },
      { id: 'view-settings', title: t('Go to Settings'), icon: Settings, type: t('View'), onSelect: () => setActiveView('settings') },
      { id: 'dock-activity', title: t('Toggle Activity'), icon: Activity, type: t('Panel'), onSelect: () => useRightDockStore.getState().toggleActivity() },
      { id: 'dock-browser', title: t('Toggle Browser'), icon: Globe, type: t('Panel'), onSelect: () => useRightDockStore.getState().toggleBrowser() },
    ];

    const orderedWorkspaces = orderWorkspaces(workspaces, workspaceOrder, pinnedWorkspaceIds);
    const workspaceItems: PaletteItem[] = orderedWorkspaces.map((ws) => ({
      id: `ws-${ws.id}`,
      title: t('Switch to {name}', { name: ws.name }),
      icon: Folder,
      type: t('Workspace'),
      onSelect: () => {
        setActiveWorkspace(ws.id);
        useManualStore.getState().setMode('choose');
        setActiveView('chat');
      },
    }));

    const unifiedActivityItems: PaletteItem[] = activityItems.map((item) => ({
      id: `activity-${item.itemKey}`,
      title: item.title,
      subtitle: item.workspaceName,
      icon: modeIcon(item.mode),
      type: t(modeLabel(item.mode)),
      onSelect: () => { void navigateToActivityTarget(item.target); },
    }));

    const fallbackMissionItems: PaletteItem[] = missions
      .filter((m) => !activityMissionIds.has(m.id))
      .map((m) => ({
        id: `mission-${m.id}`,
        title: m.title,
        icon: File,
        type: t('Orchestrator'),
        onSelect: () => {
          setActiveWorkspace(m.workspaceId);
          useManualStore.getState().setMode('orchestrator');
          setActiveMission(m.id);
          setActiveView('chat');
        },
      }));

    const lowered = query.trim().toLowerCase();
    const all = [...staticItems, ...workspaceItems, ...unifiedActivityItems, ...fallbackMissionItems];
    if (!lowered) return all;
    return all.filter((item) => (
      item.title.toLowerCase().includes(lowered)
      || item.type.toLowerCase().includes(lowered)
      || (item.subtitle && item.subtitle.toLowerCase().includes(lowered))
    ));
  }, [activityItems, missions, pinnedWorkspaceIds, query, setActiveMission, setActiveView, setActiveWorkspace, t, workspaceOrder, workspaces]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % Math.max(items.length, 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + items.length) % Math.max(items.length, 1));
    } else if (e.key === 'Enter' && items[selectedIndex]) {
      e.preventDefault();
      items[selectedIndex].onSelect();
      setCommandPaletteOpen(false);
    }
  };

  return (
    <Dialog open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen}>
      <DialogContent showCloseButton={false} className="p-0 overflow-hidden max-w-2xl bg-background border-border shadow-2xl">
        <div className="flex items-center px-4 py-3 border-b border-border">
          <Search className="w-5 h-5 text-muted-foreground mr-3" />
          <input
            ref={inputRef}
            className="flex-1 bg-transparent border-none outline-none text-base placeholder:text-muted-foreground text-foreground"
            placeholder={t('Type a command or search...')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
            <kbd className="bg-muted px-1.5 py-0.5 rounded border border-border font-sans">↑</kbd>
            <kbd className="bg-muted px-1.5 py-0.5 rounded border border-border font-sans">↓</kbd>
            <span className="ml-1">{t('to navigate')}</span>
            <kbd className="bg-muted px-1.5 py-0.5 rounded border border-border font-sans ml-2">↵</kbd>
            <span className="ml-1">{t('to select')}</span>
          </div>
        </div>
        <ScrollArea className="max-h-[350px]">
          {items.length === 0 ? (
            <div className="p-8 text-center text-sm text-muted-foreground">{t('No results found.')}</div>
          ) : (
            <div className="p-2 space-y-1">
              {items.map((item, index) => {
                const Icon = item.icon;
                const isSelected = index === selectedIndex;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      item.onSelect();
                      setCommandPaletteOpen(false);
                    }}
                    onMouseEnter={() => setSelectedIndex(index)}
                    className={`flex items-center w-full px-3 py-2.5 text-sm rounded-md transition-colors cursor-pointer ${
                      isSelected ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-muted'
                    }`}
                  >
                    <Icon className={`w-4 h-4 mr-3 shrink-0 ${isSelected ? 'text-primary' : 'text-muted-foreground'}`} />
                    <span className="flex-1 min-w-0 text-left truncate">
                      {item.title}
                      {item.subtitle ? <span className="ml-2 text-xs text-muted-foreground">{item.subtitle}</span> : null}
                    </span>
                    <span className="ml-2 shrink-0 text-[10px] text-muted-foreground px-2 py-0.5 rounded-full bg-muted/50 border border-border/50">
                      {item.type}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
