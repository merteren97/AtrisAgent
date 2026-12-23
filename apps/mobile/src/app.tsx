import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  Clock3,
  FolderOpen,
  Layers3,
  Monitor,
  Pin,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  UserRound,
  WifiOff,
} from 'lucide-react';
import {
  api,
  connectDesktop,
  disconnectDesktop,
  hasSavedPairing,
  type Agent,
  type Model,
  type Session,
  type Workspace,
  type WorkspaceItem,
} from './api';
import { connectionManager, type ConnectionState } from './connection-manager';
import { clearHubSession, loginHub, restoreHubSession, type HubAccount } from './hub-auth';
import { useI18n } from './i18n';
import { useTheme, type ThemeMode } from './theme';
import logo from '../../desktop/public/logo.svg';
import { AgentControls } from './agent-controls';
import { decodeQrFromImageFile, LiveQrScanner } from './qr-scanner';
import { ActivityView } from './components/ActivityView';
import { ChatView } from './components/ChatView';
import { ConnectionBanner } from './components/ConnectionBanner';
import { MissionView } from './components/MissionView';
import { MobileUpdateBanner, MobileUpdatesCard } from './components/MobileUpdateSection';
import { NewConversationScreen, type NewConversationMode } from './components/NewConversationScreen';
import { PlanningView } from './components/PlanningView';
import { Sheet } from './components/Sheet';
import { checkMobileUpdate, type MobileUpdateInfo } from './mobile-updater';

type AppScreen = 'home' | 'workspace' | 'activity' | 'chat' | 'plan' | 'mission' | 'new';

const statusLabel: Record<Agent['status'], string> = {
  working: 'Working',
  waiting: 'Needs input',
  idle: 'Ready',
  offline: 'Offline',
  error: 'Needs attention',
  unknown: 'Open · status unavailable',
};

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">
        <img src={logo} alt="AtrisAgent logo" />
      </span>
      <span>
        Atris<span>Agent</span>
      </span>
    </div>
  );
}

function Status({ status }: { status: Agent['status'] }) {
  return (
    <span className={`status status-${status}`}>
      <i />
      {statusLabel[status]}
    </span>
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="avatar" aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

function orderMobileWorkspaces(list: Workspace[]): Workspace[] {
  if (list.length <= 1) return list;
  const indexed = list.map((item, idx) => ({
    item,
    idx,
    order: typeof item.orderIndex === 'number' && Number.isFinite(item.orderIndex) ? item.orderIndex : idx,
  }));
  const pinned = indexed.filter((entry) => entry.item.pinned === true);
  const unpinned = indexed.filter((entry) => entry.item.pinned !== true);
  const byOrder = (a: (typeof indexed)[number], b: (typeof indexed)[number]) =>
    a.order !== b.order ? a.order - b.order : a.idx - b.idx;
  pinned.sort(byOrder);
  unpinned.sort(byOrder);
  return [...pinned, ...unpinned].map((entry) => entry.item);
}

function summarizeWorkspaceActivity(workspace: Workspace) {
  const working = workspace.agents.filter((a) => a.status === 'working');
  const waiting = workspace.agents.filter((a) => a.status === 'waiting');
  const error = workspace.agents.filter((a) => a.status === 'error');
  const activeAgents = [...working, ...waiting, ...error];
  const primaryTone: 'working' | 'waiting' | 'error' | null =
    working.length > 0 ? 'working' : waiting.length > 0 ? 'waiting' : error.length > 0 ? 'error' : null;
  return {
    workingCount: working.length,
    waitingCount: waiting.length,
    errorCount: error.length,
    activeAgents,
    primaryTone,
  };
}

export function App() {
  const { t, locale, setLocale } = useI18n();
  const { theme, palette, setTheme, setPalette, palettes } = useTheme();

  const [session, setSession] = useState<Session>({ connected: false });
  const [connectionState, setConnectionState] = useState<ConnectionState>('unpaired');
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<Record<string, string>>({});
  const [selectedPlan, setSelectedPlan] = useState<WorkspaceItem | null>(null);
  const [selectedMission, setSelectedMission] = useState<WorkspaceItem | null>(null);
  const [screen, setScreen] = useState<AppScreen>('home');
  const [newChatMode, setNewChatMode] = useState<NewConversationMode>('manual');
  const [newChatReturnScreen, setNewChatReturnScreen] = useState<'home' | 'workspace'>('home');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  const [models, setModels] = useState<Model[]>([]);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState('');
  const [account, setAccount] = useState<HubAccount | null>(null);
  const [panel, setPanel] = useState<'account' | 'connect' | 'models' | 'controls' | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [restoringAccount, setRestoringAccount] = useState(true);
  const [code, setCode] = useState('');
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [updateInfo, setUpdateInfo] = useState<MobileUpdateInfo | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateError, setUpdateError] = useState('');
  const [updateDismissed, setUpdateDismissed] = useState(false);

  const connectionEpoch = useRef(0);
  const refreshing = useRef<number | undefined>(undefined);

  const workspace = workspaces.find((item) => item.id === workspaceId);
  const agent = workspace?.agents.find((item) => item.id === agentId);
  const closePanel = useCallback(() => {
    setPanel(null);
    setPassword('');
  }, []);

  useEffect(() => {
    let active = true;
    void restoreHubSession()
      .then((result) => {
        if (!active) return;
        setAccount(result.account);
        if (result.reason === 'unauthorized') {
          setAccountError('Saved session expired. Sign in again.');
        }
      })
      .catch(() => {
        if (active) setAccountError('Saved session could not be restored. Sign in again.');
      })
      .finally(() => {
        if (active) setRestoringAccount(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const epoch = connectionEpoch.current;
    if (refreshing.current === epoch) return;
    refreshing.current = epoch;
    try {
      const next = await connectionManager.checkAndReconnect();
      const projects = next.connected ? await api.workspaces() : undefined;
      if (epoch !== connectionEpoch.current) return;
      setSession(next);
      setCapabilities(Array.isArray(next.capabilities) ? next.capabilities : []);
      if (projects) setWorkspaces(projects);
      setError(connectionManager.getSnapshot().error);
    } catch (cause) {
      if (epoch === connectionEpoch.current) {
        setSession({ connected: false });
        setCapabilities([]);
        setError(cause instanceof Error ? cause.message : 'Desktop is unavailable.');
      }
    } finally {
      if (refreshing.current === epoch) refreshing.current = undefined;
    }
  }, []);

  useEffect(() => {
    const stopManager = connectionManager.start({
      onAccountRestored: (restored) => {
        setAccount(restored);
        setAccountError('');
      },
    });
    const unsubscribe = connectionManager.subscribe((snapshot) => {
      setSession(snapshot.session);
      setConnectionState(snapshot.state);
      setCapabilities(Array.isArray(snapshot.session.capabilities) ? snapshot.session.capabilities : []);
      setError(snapshot.error);
    });
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 4000);
    return () => {
      window.clearInterval(timer);
      unsubscribe();
      stopManager();
    };
  }, [refresh]);

  const runUpdateCheck = useCallback(async (manual = false) => {
    setUpdateChecking(true);
    if (manual) setUpdateError('');
    try {
      const result = await checkMobileUpdate();
      setUpdateInfo(result);
      if (manual) setUpdateError('');
    } catch {
      if (manual) setUpdateError(t('updates.checkError'));
    } finally {
      setUpdateChecking(false);
    }
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    void checkMobileUpdate(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setUpdateInfo(result);
      })
      .catch(() => {
        // Silent background check on launch.
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (account) void refresh();
  }, [account, refresh]);

  useEffect(() => {
    if (
      (screen === 'workspace' || screen === 'plan' || screen === 'mission') &&
      session.connected &&
      !workspace
    ) {
      setWorkspaceId('');
      setSelectedPlan(null);
      setSelectedMission(null);
      setScreen('home');
    }
  }, [screen, session.connected, workspace]);

  const openAgent = (item: Agent, project = workspaceId) => {
    setWorkspaceId(project);
    setAgentId(item.id);
    setScreen('chat');
  };

  const openPlan = (projectId: string, item: WorkspaceItem) => {
    setWorkspaceId(projectId);
    setSelectedPlan(item);
    setScreen('plan');
  };

  const openMission = (projectId: string, item: WorkspaceItem) => {
    setWorkspaceId(projectId);
    setSelectedMission(item);
    setScreen('mission');
  };

  const openNewConversation = (
    mode: NewConversationMode = 'manual',
    targetWorkspaceId?: string,
    returnTo: 'home' | 'workspace' = 'home',
  ) => {
    setNewChatMode(mode);
    setNewChatReturnScreen(returnTo);
    if (targetWorkspaceId) {
      setWorkspaceId(targetWorkspaceId);
    }
    setScreen('new');
  };

  const handleOpenAgentById = async (targetId: string) => {
    const currentWs = workspaces.find((w) => w.id === workspaceId);
    const localMatch = currentWs?.agents.find(
      (a) => a.id === targetId || a.conversationId === targetId,
    );
    if (localMatch) {
      openAgent(localMatch, currentWs?.id);
      return;
    }
    try {
      const updated = await api.workspaces();
      setWorkspaces(updated);
      for (const ws of updated) {
        const match = ws.agents.find((a) => a.id === targetId || a.conversationId === targetId);
        if (match) {
          openAgent(match, ws.id);
          return;
        }
      }
    } catch {
      /* ignore */
    }
    setAgentId(targetId);
    setScreen('chat');
  };

  const beginPair = () => {
    setConnectError('');
    setPanel(account ? 'connect' : 'account');
  };

  const pair = async (pairingCode = code) => {
    connectionEpoch.current++;
    setSession({ connected: false });
    setConnectBusy(true);
    setConnectError('');
    try {
      await connectDesktop(pairingCode);
      await refresh();
      setCode('');
      setPanel(null);
      setScreen('home');
    } catch (cause) {
      setConnectError(cause instanceof Error ? cause.message : 'Connection failed.');
    } finally {
      setConnectBusy(false);
    }
  };

  const scanImage = async (file: File | undefined) => {
    if (!file || connectBusy) return;
    setConnectError('');
    try {
      const data = await decodeQrFromImageFile(file);
      await pair(data);
    } catch (cause) {
      setConnectError(cause instanceof Error ? cause.message : 'Could not scan the QR code.');
    }
  };

  const signIn = async () => {
    if (restoringAccount || accountBusy) return;
    setAccountBusy(true);
    setAccountError('');
    try {
      setAccount(await loginHub(email, password));
      setPassword('');
    } catch (cause) {
      setAccountError(cause instanceof Error ? cause.message : 'Could not sign in.');
    } finally {
      setAccountBusy(false);
    }
  };

  const unpair = () => {
    connectionEpoch.current++;
    disconnectDesktop();
    connectionManager.reset();
    setSession({ connected: false });
    setCapabilities([]);
    setWorkspaces([]);
    setUnconfirmed({});
    setScreen('home');
  };

  const signOut = async () => {
    try {
      await clearHubSession();
      unpair();
      setAccount(null);
      setEmail('');
      setScreen('home');
    } catch {
      setAccountError('Could not clear the saved session. Please try again.');
    }
  };

  const openModels = async () => {
    if (!agent) return;
    setModels([]);
    setModelError('');
    setPanel('models');
    try {
      setModels(await api.models(agent.id));
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : 'Could not load models.');
    }
  };

  const selectModel = async (model: Model, reasoning?: string) => {
    if (!agent || modelBusy) return;
    setModelBusy(true);
    setModelError('');
    try {
      await api.setModel(agent, model.id, reasoning);
      await refresh();
      setPanel(null);
    } catch (cause) {
      setModelError(cause instanceof Error ? cause.message : 'Could not change the model.');
    } finally {
      setModelBusy(false);
    }
  };

  const orderedWorkspaces = useMemo(() => orderMobileWorkspaces(workspaces), [workspaces]);
  const filteredWorkspaces = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return orderedWorkspaces;
    return orderedWorkspaces.filter((item) => item.name.toLowerCase().includes(q));
  }, [orderedWorkspaces, query]);
  const pinnedWorkspaces = useMemo(
    () => filteredWorkspaces.filter((item) => item.pinned === true),
    [filteredWorkspaces],
  );
  const unpinnedWorkspaces = useMemo(
    () => filteredWorkspaces.filter((item) => item.pinned !== true),
    [filteredWorkspaces],
  );

  const renderWorkspaceCard = (item: Workspace) => {
    const activity = summarizeWorkspaceActivity(item);
    const hasActive = activity.activeAgents.length > 0;
    const previewNames = activity.activeAgents
      .slice(0, 2)
      .map((a) => a.name)
      .join(' · ');
    const extraCount = Math.max(0, activity.activeAgents.length - 2);

    return (
      <button
        className={`workspace-card ${item.pinned ? 'workspace-card--pinned' : ''} ${hasActive ? `workspace-card--active workspace-card--${activity.primaryTone}` : ''}`}
        key={item.id}
        data-workspace-id={item.id}
        data-pinned={item.pinned ? 'true' : 'false'}
        onClick={() => {
          setWorkspaceId(item.id);
          setScreen('workspace');
        }}
      >
        <span className={`workspace-icon ${item.pinned ? 'workspace-icon--pinned' : ''}`}>
          <FolderOpen size={20} />
          {activity.primaryTone && (
            <span
              className={`workspace-icon-live workspace-icon-live--${activity.primaryTone}`}
              aria-hidden="true"
            />
          )}
        </span>
        <span className="workspace-info">
          <span className="workspace-title-row">
            <strong>{item.name}</strong>
            {item.pinned && (
              <span className="workspace-pin-badge" title={t('workspace.pinnedBadge')}>
                <Pin size={11} aria-hidden="true" />
                <span>{t('workspace.pinnedBadge')}</span>
              </span>
            )}
          </span>
          <small>{formatWorkspaceSubtitle(item)}</small>
          {hasActive && (
            <span className="workspace-active-row">
              {activity.workingCount > 0 && (
                <span className="ws-agent-pill ws-agent-pill--working">
                  <i aria-hidden="true" />
                  {t('workspace.workingCount').replace('{n}', String(activity.workingCount))}
                </span>
              )}
              {activity.waitingCount > 0 && (
                <span className="ws-agent-pill ws-agent-pill--waiting">
                  <i aria-hidden="true" />
                  {t('workspace.waitingCount').replace('{n}', String(activity.waitingCount))}
                </span>
              )}
              {activity.errorCount > 0 && (
                <span className="ws-agent-pill ws-agent-pill--error">
                  <i aria-hidden="true" />
                  {t('workspace.errorCount').replace('{n}', String(activity.errorCount))}
                </span>
              )}
              <span className="ws-active-names">
                {previewNames}
                {extraCount > 0 ? ` +${extraCount}` : ''}
              </span>
            </span>
          )}
        </span>
        <ChevronRight size={18} />
      </button>
    );
  };

  const formatWorkspaceSubtitle = (item: Workspace) => {
    const parts = [`${item.agents.length} agents`];
    if (item.plans && item.plans.length > 0) parts.push(`${item.plans.length} plans`);
    if (item.missions && item.missions.length > 0) parts.push(`${item.missions.length} missions`);
    return parts.join(' · ');
  };

  const renderWorkspaceDetail = (project: Workspace) => (
    <>
      <div className="agent-list">
        {project.agents.map((item) => (
          <button
            className="agent-card"
            key={item.id}
            onClick={() => openAgent(item, project.id)}
          >
            <div className="agent-card-top">
              <Avatar name={item.name} />
              <div className="agent-title">
                <strong>{item.name}</strong>
                <span>
                  {item.runtime} · {item.model}
                </span>
              </div>
              <ChevronRight size={18} />
            </div>
            <p>{item.summary || 'Open this conversation to continue your work.'}</p>
            <div className="agent-card-bottom">
              <Status status={item.status} />
              <span>Open conversation</span>
            </div>
          </button>
        ))}
        {!project.agents.length && (
          <p className="empty-state">
            No agents in this workspace yet. Open an agent on desktop.
          </p>
        )}
      </div>

      <div className="workspace-extra">
        <section>
          <div className="section-heading">
            <h2>
              Orchestrator <span>{project.missions?.length ?? ''}</span>
            </h2>
            <button
              type="button"
              className="section-add"
              aria-label={`${t('new.open')} (${t('new.mode.orchestrator')})`}
              onClick={() => openNewConversation('orchestrator', project.id, 'workspace')}
            >
              <Plus size={16} />
            </button>
          </div>
          {project.missions == null ? (
            <p className="empty-state">Unavailable from this desktop.</p>
          ) : project.missions.length ? (
            <div className="workspace-items">
              {project.missions.map((item) => (
                <button
                  className="workspace-item"
                  key={item.id}
                  onClick={() => openMission(project.id, item)}
                >
                  <strong>{item.title}</strong>
                  <span>{item.status.replaceAll('_', ' ')}</span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </div>
          ) : (
            <p className="empty-state">No orchestrator items yet.</p>
          )}
        </section>

        <section>
          <div className="section-heading">
            <h2>
              Planning <span>{project.plans?.length ?? ''}</span>
            </h2>
            <button
              type="button"
              className="section-add"
              aria-label={`${t('new.open')} (${t('new.mode.planning')})`}
              onClick={() => openNewConversation('planning', project.id, 'workspace')}
            >
              <Plus size={16} />
            </button>
          </div>
          {project.plans == null ? (
            <p className="empty-state">Unavailable from this desktop.</p>
          ) : project.plans.length ? (
            <div className="workspace-items">
              {project.plans.map((item) => (
                <button
                  className="workspace-item"
                  key={item.id}
                  onClick={() => openPlan(project.id, item)}
                >
                  <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {item.pinned && (
                      <Pin size={13} aria-label="Pinned plan" style={{ flexShrink: 0 }} />
                    )}
                    <span>{item.title}</span>
                  </strong>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    {item.boardSummary && item.boardSummary.totalItems > 0 && (
                      <span
                        className="status-badge status-badge--in-progress"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {item.boardSummary.doneItems}/{item.boardSummary.totalItems}
                      </span>
                    )}
                    <span>{item.status.replaceAll('_', ' ')}</span>
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </div>
          ) : (
            <p className="empty-state">No planning items yet.</p>
          )}
        </section>
      </div>
    </>
  );

  const isStandaloneScreen =
    screen === 'new' ||
    (screen === 'chat' && Boolean(agent && workspace)) ||
    (screen === 'plan' && Boolean(selectedPlan && workspace)) ||
    (screen === 'mission' && Boolean(selectedMission && workspace));

  const appearanceSection = (
    <div style={{ display: 'grid', gap: 14, marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border-hairline)' }}>
      <div>
        <span className="subtle-label">{t('settings.theme')}</span>
        <div className="seg-tabs" style={{ marginTop: 8 }} role="group" aria-label={t('settings.theme')}>
          {(
            [
              { id: 'dark', label: t('settings.themeDark') },
              { id: 'light', label: t('settings.themeLight') },
              { id: 'system', label: t('settings.themeSystem') },
            ] as Array<{ id: ThemeMode; label: string }>
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              className={`seg-tab ${theme === option.id ? 'is-active' : ''}`}
              onClick={() => setTheme(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="subtle-label">{t('settings.palette')}</span>
        <div className="palette-grid" role="group" aria-label={t('settings.palette')}>
          {palettes.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`palette-swatch ${palette === option.id ? 'is-active' : ''}`}
              aria-pressed={palette === option.id}
              onClick={() => setPalette(option.id)}
            >
              <span className="palette-dot" style={{ background: option.swatch }} aria-hidden="true" />
              <span>{option.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="subtle-label">{t('settings.language')}</span>
        <div className="seg-tabs" style={{ marginTop: 8 }} role="group" aria-label={t('settings.language')}>
          <button
            type="button"
            className={`seg-tab ${locale === 'en' ? 'is-active' : ''}`}
            onClick={() => setLocale('en')}
          >
            English
          </button>
          <button
            type="button"
            className={`seg-tab ${locale === 'tr' ? 'is-active' : ''}`}
            onClick={() => setLocale('tr')}
          >
            Türkçe
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <main className={`app-shell ${isStandaloneScreen ? 'chat-shell' : ''}`}>
      {screen === 'chat' && agent && workspace ? (
        <ChatView
          unconfirmedPrompt={unconfirmed[agent.id]}
          onPromptHandled={(id) => setUnconfirmed(current => {
            const { [id]: _handled, ...rest } = current;
            return rest;
          })}
          workspaceId={workspace.id}
          agent={agent}
          capabilities={capabilities}
          connectionState={connectionState}
          onReconnect={() => void connectionManager.reconnectNow().then(() => refresh())}
          onBack={() => setScreen('workspace')}
          onOpenModels={() => void openModels()}
          onOpenControls={() => setPanel('controls')}
          controlsOpen={panel === 'controls'}
          onAgentUpdated={() => void refresh()}
        />
      ) : screen === 'plan' && selectedPlan && workspace ? (
        <PlanningView
          workspaceId={workspace.id}
          plan={selectedPlan}
          capabilities={capabilities}
          connectionState={connectionState}
          onReconnect={() => void connectionManager.reconnectNow().then(() => refresh())}
          onBack={() => setScreen('workspace')}
          onOpenAgent={(targetId) => void handleOpenAgentById(targetId)}
        />
      ) : screen === 'mission' && selectedMission && workspace ? (
        <MissionView
          workspaceId={workspace.id}
          mission={selectedMission}
          capabilities={capabilities}
          connectionState={connectionState}
          onReconnect={() => void connectionManager.reconnectNow().then(() => refresh())}
          onBack={() => setScreen('workspace')}
        />
      ) : screen === 'new' ? (
        <NewConversationScreen
          workspaces={orderedWorkspaces}
          initialWorkspaceId={workspaceId || orderedWorkspaces[0]?.id || ''}
          initialMode={newChatMode}
          canCreate={capabilities.includes('createConversation')}
          onBack={() => setScreen(newChatReturnScreen)}
          onCreatedManual={(res, unsentPrompt) => {
            void (async () => {
              let nextWorkspaces = workspaces;
              try {
                nextWorkspaces = await api.workspaces();
                setWorkspaces(nextWorkspaces);
              } catch {
                /* keep existing workspaces if refresh fails */
              }
              const targetWs = nextWorkspaces.find((w) => w.id === res.workspaceId);
              const matched = targetWs?.agents.find(
                (a) => a.id === res.agentId || a.conversationId === res.conversationId,
              );
              if (!matched) {
                const synthetic: Agent = {
                  id: res.agentId,
                  conversationId: res.conversationId,
                  name: res.title || 'New session',
                  model: res.model || '',
                  runtime: res.runtime || '',
                  status: 'idle',
                };
                setWorkspaces((prev) =>
                  prev.map((w) =>
                    w.id === res.workspaceId ? { ...w, agents: [synthetic, ...w.agents] } : w,
                  ),
                );
              }
              setWorkspaceId(res.workspaceId);
              const targetId = matched?.id ?? res.agentId;
              if (unsentPrompt) setUnconfirmed(current => ({ ...current, [targetId]: unsentPrompt }));
              setAgentId(targetId);
              setScreen('chat');
            })();
          }}
          onCreatedMission={(res) => {
            void (async () => {
              let nextWorkspaces = workspaces;
              try {
                nextWorkspaces = await api.workspaces();
                setWorkspaces(nextWorkspaces);
              } catch {
                /* keep existing workspaces */
              }
              const targetWs = nextWorkspaces.find((w) => w.id === res.workspaceId);
              const matched = targetWs?.missions?.find((m) => m.id === res.missionId) ?? {
                id: res.missionId,
                title: res.title || 'Mission',
                status: res.status || 'running',
              };
              setWorkspaceId(res.workspaceId);
              setSelectedMission(matched);
              setScreen('mission');
            })();
          }}
          onCreatedPlan={(res) => {
            void (async () => {
              let nextWorkspaces = workspaces;
              try {
                nextWorkspaces = await api.workspaces();
                setWorkspaces(nextWorkspaces);
              } catch {
                /* keep existing workspaces */
              }
              const targetWs = nextWorkspaces.find((w) => w.id === res.workspaceId);
              const matched = targetWs?.plans?.find((p) => p.id === res.planId) ?? {
                id: res.planId,
                title: res.title,
                status: 'draft',
              };
              setWorkspaceId(res.workspaceId);
              setSelectedPlan(matched);
              setScreen('plan');
            })();
          }}
        />
      ) : (
        <>
          <header className="topbar">
            <Brand />
            <div className="header-actions">
              <button
                className="account-button"
                aria-label={account ? 'AtrisHub account' : 'Sign in to AtrisHub'}
                onClick={() => setPanel('account')}
              >
                <UserRound size={17} />
                <span>{account?.username || 'Sign in'}</span>
              </button>
              <button
                className="desktop-pill"
                aria-label="Refresh desktop connection"
                onClick={() => void connectionManager.reconnectNow().then(() => refresh())}
              >
                <i className={session.connected ? 'online' : ''} />
                {session.connected
                  ? t('connection.connected')
                  : session.pendingApproval
                    ? 'Approval'
                    : 'Offline'}
              </button>
            </div>
          </header>

          {!session.connected ? (
            <div className="offline-state">
              <div className="offline-graphic">
                <Monitor size={30} />
                <span>
                  <WifiOff size={18} />
                </span>
              </div>
              <span className="eyebrow">YOUR WORKSPACE, WHEREVER YOU ARE</span>
              <h1>
                Stay close to
                <br />
                your work.
              </h1>
              <p>
                Connect to your desktop to follow agents and continue conversations, even on a
                different network.
              </p>
              <div className="offline-notice">
                <CircleAlert size={18} />
                <div>
                  <strong>
                    {session.pendingApproval
                      ? 'Approve your phone on desktop'
                      : 'Desktop not connected'}
                  </strong>
                  <p>
                    {session.pendingApproval
                      ? 'In desktop Settings → Mobile access, choose Approve phone.'
                      : error || 'Sign in, then scan the QR code in desktop Settings → Mobile access.'}
                  </p>
                </div>
              </div>
              <button className="primary-button" onClick={beginPair}>
                {account ? 'Connect desktop' : 'Sign in to get started'}
              </button>
              <p className="offline-caption">Both devices must use the same AtrisHub account.</p>
            </div>
          ) : (
            <section className="page">
              <ConnectionBanner
                connectionState={connectionState}
                error={error}
                onReconnect={() => void connectionManager.reconnectNow().then(() => refresh())}
              />

              {screen === 'home' ? (
                <>
                  <div className="page-heading">
                    <span className="eyebrow">YOUR DESKTOP, IN YOUR POCKET</span>
                    <h1>
                      Your workspaces<span className="accent">.</span>
                    </h1>
                    <p>Pick up where you left off.</p>
                  </div>
                  <div className="connection-card">
                    <span className="connection-icon">
                      <Monitor size={20} />
                    </span>
                    <div>
                      <strong>{session.desktopName || 'Your desktop'}</strong>
                      <p>
                        <i /> Connected and ready
                      </p>
                    </div>
                  </div>
                  {updateInfo?.updateAvailable && !updateDismissed && (
                    <MobileUpdateBanner
                      info={updateInfo}
                      onDismiss={() => setUpdateDismissed(true)}
                      onOpenUpdates={() => setPanel('account')}
                    />
                  )}
                  {workspaces.length > 0 && (
                    <button
                      type="button"
                      className="nc-entry"
                      onClick={() => openNewConversation('manual', orderedWorkspaces[0]?.id, 'home')}
                    >
                      <Plus size={18} />
                      <span>{t('new.open')}</span>
                    </button>
                  )}
                  <div className="section-heading">
                    <h2>
                      {t('nav.workspaces')} <span>{workspaces.length}</span>
                    </h2>
                    <button
                      className="icon-button"
                      aria-label="Refresh workspaces"
                      onClick={() => void refresh()}
                    >
                      <RefreshCw size={17} />
                    </button>
                  </div>
                  <label className="search">
                    <Sparkles size={17} />
                    <input
                      aria-label="Find a workspace"
                      placeholder={t('workspace.findPlaceholder')}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </label>
                  <div className="workspace-list">
                    {pinnedWorkspaces.length > 0 && unpinnedWorkspaces.length > 0 ? (
                      <>
                        <div className="workspace-group-label">
                          <Pin size={12} aria-hidden="true" />
                          <span>{t('workspace.pinned')}</span>
                          <span className="workspace-group-count">{pinnedWorkspaces.length}</span>
                        </div>
                        {pinnedWorkspaces.map(renderWorkspaceCard)}
                        <div className="workspace-group-label workspace-group-label--spaced">
                          <span>{t('workspace.other')}</span>
                          <span className="workspace-group-count">{unpinnedWorkspaces.length}</span>
                        </div>
                        {unpinnedWorkspaces.map(renderWorkspaceCard)}
                      </>
                    ) : filteredWorkspaces.length > 0 ? (
                      filteredWorkspaces.map(renderWorkspaceCard)
                    ) : query.trim() ? (
                      <p className="empty-state">{t('workspace.emptySearch')}</p>
                    ) : null}
                  </div>
                </>
              ) : screen === 'activity' ? (
                <>
                  <div className="page-heading">
                    <h1>{t('nav.activity')}</h1>
                    <p>{t('activity.subtitle')}</p>
                  </div>
                  <ActivityView
                    workspaces={orderedWorkspaces}
                    onOpenAgent={(wsId, targetAgent) => openAgent(targetAgent, wsId)}
                    onOpenMission={(wsId, targetMission) => openMission(wsId, targetMission)}
                    onOpenPlan={(wsId, targetPlan) => openPlan(wsId, targetPlan)}
                  />
                </>
              ) : (
                workspace && (
                  <>
                    <button className="back-link" onClick={() => setScreen('home')}>
                      <ArrowLeft size={16} />
                      All workspaces
                    </button>
                    <div className="workspace-hero">
                      <span className="workspace-icon hero-icon">
                        <FolderOpen size={24} />
                      </span>
                      <div>
                        <span className="eyebrow">WORKSPACE</span>
                        <h1>{workspace.name}</h1>
                        <p>Continue a conversation, review a plan, or inspect a mission.</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="nc-entry"
                      onClick={() => openNewConversation('manual', workspace.id, 'workspace')}
                    >
                      <Plus size={18} />
                      <span>{t('new.open')}</span>
                    </button>
                    <div className="section-heading">
                      <h2>
                        Agents <span>{workspace.agents.length}</span>
                      </h2>
                      <button
                        type="button"
                        className="section-add"
                        aria-label={`${t('new.open')} (${t('new.mode.manual')})`}
                        onClick={() => openNewConversation('manual', workspace.id, 'workspace')}
                      >
                        <Plus size={16} />
                      </button>
                    </div>
                    {renderWorkspaceDetail(workspace)}
                  </>
                )
              )}
            </section>
          )}

          <nav className="bottom-nav" aria-label="Main navigation">
            <button
              className={screen === 'home' || screen === 'workspace' ? 'nav-active' : ''}
              onClick={() => setScreen('home')}
            >
              <Layers3 size={20} />
              <span>{t('nav.workspaces')}</span>
            </button>
            <button
              className={screen === 'activity' ? 'nav-active' : ''}
              onClick={() => setScreen('activity')}
              disabled={!session.connected}
            >
              <Clock3 size={20} />
              <span>{t('nav.activity')}</span>
            </button>
            <button onClick={beginPair}>
              <Plus size={20} />
              <span>Connect</span>
            </button>
          </nav>
        </>
      )}

      {panel === 'account' && (
        <Sheet title={account ? 'Your account' : 'Welcome back'} onClose={closePanel}>
          {account ? (
            <>
              <p>
                Signed in as <strong>{account.name || account.username}</strong>.
              </p>
              <div className="account-notice">
                <Shield size={17} />
                <span>
                  Connect using a private pairing code and approve your phone on the desktop. Both
                  devices must use this account.
                </span>
              </div>
              <p className="account-note">
                {account.persistent
                  ? 'Session saved in native secure storage.'
                  : 'Session is not saved. Sign in again after restarting the app.'}
              </p>
              {accountError && (
                <p role="alert" className="sheet-error">
                  {accountError}
                </p>
              )}
              {appearanceSection}
              <MobileUpdatesCard
                info={updateInfo}
                checking={updateChecking}
                error={updateError}
                onCheckNow={() => void runUpdateCheck(true)}
              />
              <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
                <button className="primary-button" onClick={() => setPanel('connect')}>
                  Connect desktop
                </button>
                {hasSavedPairing() && (
                  <button
                    type="button"
                    className="account-secondary"
                    style={{ marginTop: 0 }}
                    onClick={unpair}
                  >
                    {t('settings.unpair')}
                  </button>
                )}
                <button
                  className="account-secondary"
                  style={{ marginTop: 0 }}
                  onClick={() => void signOut()}
                >
                  {t('settings.signOut')}
                </button>
              </div>
            </>
          ) : (
            <>
              <p>Use the AtrisHub account you use on your desktop.</p>
              <form
                className="account-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void signIn();
                }}
              >
                <label>
                  Email or username
                  <input
                    autoComplete="username"
                    required
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </label>
                {accountError && (
                  <p role="alert" className="sheet-error">
                    {accountError}
                  </p>
                )}
                <button
                  className="primary-button"
                  disabled={restoringAccount || accountBusy || !email.trim() || !password}
                >
                  {restoringAccount
                    ? 'Restoring session…'
                    : accountBusy
                      ? 'Signing in…'
                      : 'Sign in'}
                </button>
              </form>
              <p className="account-note">Credentials are sent only to AtrisHub over HTTPS.</p>
              {appearanceSection}
              <MobileUpdatesCard
                info={updateInfo}
                checking={updateChecking}
                error={updateError}
                onCheckNow={() => void runUpdateCheck(true)}
              />
            </>
          )}
        </Sheet>
      )}

      {panel === 'connect' && (
        <Sheet title="Connect your desktop" onClose={closePanel}>
          <p>
            On your computer, open Settings → Mobile access and enable access. Point your camera at
            the QR code shown there.
          </p>
          <LiveQrScanner active={panel === 'connect'} onDetected={(detected) => void pair(detected)} />
          <label className="primary-button scan-button">
            {connectBusy ? 'Connecting…' : 'Upload or take QR photo'}
            <input
              aria-label="Scan QR code"
              type="file"
              accept="image/*"
              capture="environment"
              disabled={connectBusy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                void scanImage(file);
              }}
            />
          </label>
          {connectError && (
            <p role="alert" className="sheet-error">
              {connectError}
            </p>
          )}
          <details>
            <summary className="manual-summary">Enter pairing code manually</summary>
            <form
              className="account-form"
              onSubmit={(event) => {
                event.preventDefault();
                void pair();
              }}
            >
              <label>
                Pairing code
                <textarea
                  required
                  value={code}
                  spellCheck={false}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <button className="primary-button" disabled={connectBusy || !code.trim()}>
                {connectBusy ? 'Connecting…' : 'Connect desktop'}
              </button>
            </form>
          </details>
          <p className="account-note">
            Approve your phone on desktop after connecting. Your computer must remain open and
            online.
          </p>
          <button className="account-secondary" onClick={unpair}>
            Disconnect desktop
          </button>
        </Sheet>
      )}

      {panel === 'controls' && agent && (
        <Sheet title="Agent controls" onClose={closePanel}>
          <AgentControls agentId={agent.id} />
        </Sheet>
      )}

      {panel === 'models' && agent && (
        <Sheet title="Model & reasoning" onClose={closePanel}>
          <p>
            Available models on this agent's desktop account. Non-OpenCode sessions restart when
            idle; an active turn cannot be interrupted here.
          </p>
          {modelError && (
            <p role="alert" className="sheet-error">
              {modelError}
            </p>
          )}
          <div className="model-list">
            {models.map((model) => (
              <div className="model-item" key={model.id}>
                <button
                  disabled={!model.available || modelBusy}
                  onClick={() => void selectModel(model, model.reasoning[0])}
                >
                  <span className="model-icon">
                    <Sparkles size={16} />
                  </span>
                  <span>
                    <strong>{model.name}</strong>
                    <small>{model.runtime}</small>
                  </span>
                  {model.selected && <Check size={17} />}
                </button>
                {model.selected && (
                  <div className="reasoning">
                    <span>REASONING</span>
                    <div>
                      {model.reasoning.map((level) => (
                        <button
                          disabled={modelBusy}
                          key={level}
                          className={agent.reasoning === level ? 'selected' : ''}
                          onClick={() => void selectModel(model, level)}
                        >
                          {level}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
            {!models.length && !modelError && <p className="empty-state">Loading models…</p>}
          </div>
        </Sheet>
      )}
    </main>
  );
}
