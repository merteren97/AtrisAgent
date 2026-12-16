import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  CircleAlert,
  FileText,
  FolderOpen,
  LoaderCircle,
  Monitor,
  Network,
  Terminal,
} from 'lucide-react';
import type {
  MobileCreateManualResult,
  MobileCreateOptionsResult,
  MobileCreatePlanResult,
  MobileStartMissionResult,
  MobileTrustProfile,
  MobileWorkMode,
} from '@atris-agent-code/remote';
import { api, type Workspace } from '../api';
import { useI18n, type TranslationKey } from '../i18n';

export type NewConversationMode = 'manual' | 'orchestrator' | 'planning';

export interface NewConversationScreenProps {
  workspaces: Workspace[];
  initialWorkspaceId: string;
  initialMode?: NewConversationMode;
  canCreate: boolean;
  onBack: () => void;
  onCreatedManual: (res: MobileCreateManualResult, unsentPrompt?: string) => void;
  onCreatedMission: (res: MobileStartMissionResult) => void;
  onCreatedPlan: (res: MobileCreatePlanResult) => void;
}

const MODES: Array<{ id: NewConversationMode; icon: typeof Terminal }> = [
  { id: 'manual', icon: Terminal },
  { id: 'orchestrator', icon: Network },
  { id: 'planning', icon: FileText },
];
const TRUST_FALLBACK: MobileTrustProfile[] = ['ask', 'review', 'auto'];
const WORK_FALLBACK: MobileWorkMode[] = ['auto', 'research', 'plan', 'execute'];

function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function NewConversationScreen({
  workspaces,
  initialWorkspaceId,
  initialMode = 'manual',
  canCreate,
  onBack,
  onCreatedManual,
  onCreatedMission,
  onCreatedPlan,
}: NewConversationScreenProps) {
  const { t } = useI18n();
  const tk = (key: string) => t(key as TranslationKey);

  const [workspaceId, setWorkspaceId] = useState(
    workspaces.some((w) => w.id === initialWorkspaceId) ? initialWorkspaceId : (workspaces[0]?.id ?? ''),
  );
  const [mode, setMode] = useState<NewConversationMode>(initialMode);
  const [opts, setOpts] = useState<MobileCreateOptionsResult | null>(null);
  const [loading, setLoading] = useState(canCreate);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  // Manual
  const [runtime, setRuntime] = useState('');
  const [modelId, setModelId] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [isolated, setIsolated] = useState(false);
  const [sessionTitle, setSessionTitle] = useState('');
  const [firstPrompt, setFirstPrompt] = useState('');
  const [manualOptionsOpen, setManualOptionsOpen] = useState(false);
  // Orchestrator
  const [goal, setGoal] = useState('');
  const [trust, setTrust] = useState<MobileTrustProfile>('ask');
  const [team, setTeam] = useState('');
  const [workMode, setWorkMode] = useState<MobileWorkMode>('auto');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Planning
  const [planTitle, setPlanTitle] = useState('');
  const [planIdea, setPlanIdea] = useState('');

  const loadOptions = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const result = await api.createOptions();
      setOpts(result);
      const preferred = result.runtimes.find((r) => r.id === result.defaults.runtime && r.available);
      const firstRuntime = preferred ?? result.runtimes.find((r) => r.available);
      setRuntime(firstRuntime?.id ?? '');
      setTrust(result.defaults.trustProfile ?? 'ask');
      setWorkMode(result.defaults.workMode ?? 'auto');
      setTeam(result.defaults.teamTemplate ?? '');
    } catch (cause) {
      setLoadError(errorText(cause, t('new.optionsError')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (canCreate) void loadOptions();
  }, [canCreate, loadOptions]);

  const runtimeModels = useMemo(
    () => (opts?.models ?? []).filter((m) => m.runtime === runtime && m.available),
    [opts, runtime],
  );

  // Auto-select default / first model when runtime (or options) change.
  useEffect(() => {
    if (!opts) return;
    const preferred = runtimeModels.find((m) => m.id === opts.defaults.modelId);
    setModelId((current) =>
      runtimeModels.some((m) => m.id === current) ? current : (preferred ?? runtimeModels[0])?.id ?? '',
    );
  }, [opts, runtimeModels]);

  const model = runtimeModels.find((m) => m.id === modelId);
  useEffect(() => {
    if (!model) {
      setReasoning('');
      return;
    }
    setReasoning((current) =>
      model.reasoning.includes(current) ? current : (model.defaultReasoning ?? ''),
    );
  }, [model]);

  const workspace = workspaces.find((w) => w.id === workspaceId);
  const trustModes = opts?.trustModes?.length ? opts.trustModes : TRUST_FALLBACK;
  const workModes = opts?.workModes?.length ? opts.workModes : WORK_FALLBACK;
  const templates = opts?.teamTemplates ?? [];

  const valid =
    Boolean(workspaceId) &&
    (mode === 'manual'
      ? Boolean(model)
      : mode === 'orchestrator'
        ? goal.trim().length > 0
        : planTitle.trim().length > 0);

  const submit = async () => {
    if (submitting.current || !valid || !canCreate) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      if (mode === 'manual' && model) {
        const res = await api.createManual({
          workspaceId,
          catalogId: model.id,
          ...(reasoning ? { reasoning } : {}),
          ...(isolated ? { isolated: true } : {}),
          ...(sessionTitle.trim() ? { title: sessionTitle.trim() } : {}),
          ...(firstPrompt.trim() ? { initialPrompt: firstPrompt.trim() } : {}),
        });
        onCreatedManual(res, res.initialPromptSent === true ? undefined : firstPrompt.trim() || undefined);
      } else if (mode === 'orchestrator') {
        const res = await api.startMission({
          workspaceId,
          request: goal.trim(),
          clientMessageId: crypto.randomUUID(),
          trustProfile: trust,
          workMode,
          ...(team ? { teamTemplate: team } : {}),
        });
        onCreatedMission(res);
      } else {
        const res = await api.createPlan({
          workspaceId,
          title: planTitle.trim(),
          ...(planIdea.trim() ? { initialPrompt: planIdea.trim() } : {}),
        });
        onCreatedPlan(res);
      }
    } catch (cause) {
      setError(errorText(cause, t('new.errorGeneric')));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const ctaLabel =
    mode === 'manual' ? t('new.startManual') : mode === 'orchestrator' ? t('new.startMission') : t('new.createPlan');

  const renderChips = <T extends string>(
    items: Array<{ id: T; label: string; sub?: string; disabled?: boolean }>,
    value: T,
    onPick: (id: T) => void,
    label: string,
  ) => (
    <div className="nc-chips" role="radiogroup" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="radio"
          aria-checked={value === item.id}
          disabled={item.disabled}
          className={`nc-chip ${value === item.id ? 'is-active' : ''}`}
          onClick={() => onPick(item.id)}
        >
          <span className="nc-chip-label">{item.label}</span>
          {item.sub && <small>{item.sub}</small>}
        </button>
      ))}
    </div>
  );

  const renderManual = () => (
    <>
      <div className="nc-field">
        <span className="nc-label">{t('new.runtime')}</span>
        {opts && opts.runtimes.length > 0 ? (
          renderChips(
            opts.runtimes.map((r) => ({
              id: r.id,
              label: r.label,
              sub: !r.available
                ? t('new.runtimeUnavailable')
                : r.connected
                  ? t('new.runtimeConnected')
                  : t('new.runtimeNotConnected'),
              disabled: !r.available,
            })),
            runtime,
            setRuntime,
            t('new.runtime'),
          )
        ) : (
          <p className="nc-hint">{t('new.noRuntimes')}</p>
        )}
      </div>

      <div className="nc-field">
        <label className="nc-label" htmlFor="nc-model">
          {t('new.model')}
        </label>
        {runtimeModels.length > 0 ? (
          <div className="nc-select-wrap">
            <select
              id="nc-model"
              className="nc-input"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            >
              {runtimeModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </div>
        ) : (
          <p className="nc-hint">{t('new.noModels')}</p>
        )}
      </div>

      {model && model.reasoning.length > 0 && (
        <div className="nc-field">
          <span className="nc-label">{t('new.effort')}</span>
          {renderChips(
            model.reasoning.map((r) => ({ id: r, label: r })),
            reasoning,
            setReasoning,
            t('new.effort'),
          )}
        </div>
      )}

      <div className="nc-field">
        <label className="nc-label" htmlFor="nc-first-prompt">
          {t('new.firstPrompt')}
        </label>
        <textarea
          id="nc-first-prompt"
          className="nc-input nc-textarea"
          rows={3}
          value={firstPrompt}
          placeholder={t('new.firstPromptPlaceholder')}
          onChange={(e) => setFirstPrompt(e.target.value)}
        />
      </div>

      <div className="nc-collapse">
        <button
          type="button"
          className="nc-collapse-head"
          aria-expanded={manualOptionsOpen}
          onClick={() => setManualOptionsOpen((v) => !v)}
        >
          <span>{t('new.options')}</span>
          <ChevronDown size={16} aria-hidden="true" className={manualOptionsOpen ? 'is-open' : ''} />
        </button>
        {manualOptionsOpen && (
          <div className="nc-collapse-body">
            <button
              type="button"
              role="switch"
              aria-checked={isolated}
              className={`nc-switch-row ${isolated ? 'is-on' : ''}`}
              onClick={() => setIsolated((v) => !v)}
            >
              <span>
                <strong>{t('new.worktree')}</strong>
                <small>{t('new.worktreeHint')}</small>
              </span>
              <i className="nc-switch" aria-hidden="true" />
            </button>
            <div className="nc-field">
              <label className="nc-label" htmlFor="nc-session-title">
                {t('new.sessionTitle')}
              </label>
              <input
                id="nc-session-title"
                className="nc-input"
                value={sessionTitle}
                placeholder={t('new.sessionTitlePlaceholder')}
                onChange={(e) => setSessionTitle(e.target.value)}
              />
            </div>
          </div>
        )}
      </div>
    </>
  );

  const renderOrchestrator = () => (
    <>
      <div className="nc-field">
        <label className="nc-label" htmlFor="nc-goal">
          {t('new.goal')}
        </label>
        <textarea
          id="nc-goal"
          className="nc-input nc-textarea"
          rows={4}
          value={goal}
          placeholder={t('new.goalPlaceholder')}
          onChange={(e) => setGoal(e.target.value)}
        />
      </div>

      <div className="nc-field">
        <span className="nc-label">{t('new.trust')}</span>
        {renderChips(
          trustModes.map((id) => ({ id, label: tk(`new.trust.${id}`), sub: tk(`new.trust.${id}Desc`) })),
          trust,
          setTrust,
          t('new.trust'),
        )}
      </div>

      {templates.length > 0 && (
        <div className="nc-field">
          <label className="nc-label" htmlFor="nc-team">
            {t('new.teamTemplate')}
          </label>
          <div className="nc-select-wrap">
            <select id="nc-team" className="nc-input" value={team} onChange={(e) => setTeam(e.target.value)}>
              <option value="">{t('new.teamDefault')}</option>
              {templates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </option>
              ))}
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </div>
        </div>
      )}

      <div className="nc-collapse">
        <button
          type="button"
          className="nc-collapse-head"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span>{t('new.advanced')}</span>
          <ChevronDown size={16} aria-hidden="true" className={advancedOpen ? 'is-open' : ''} />
        </button>
        {advancedOpen && (
          <div className="nc-collapse-body">
            <div className="nc-field">
              <span className="nc-label">{t('new.workMode')}</span>
              {renderChips(
                workModes.map((id) => ({ id, label: tk(`new.work.${id}`) })),
                workMode,
                setWorkMode,
                t('new.workMode'),
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );

  const renderPlanning = () => (
    <>
      <div className="nc-field">
        <label className="nc-label" htmlFor="nc-plan-title">
          {t('new.planTitle')}
        </label>
        <input
          id="nc-plan-title"
          className="nc-input"
          value={planTitle}
          placeholder={t('new.planTitlePlaceholder')}
          onChange={(e) => setPlanTitle(e.target.value)}
        />
      </div>
      <div className="nc-field">
        <label className="nc-label" htmlFor="nc-plan-idea">
          {t('new.planIdea')}
        </label>
        <textarea
          id="nc-plan-idea"
          className="nc-input nc-textarea"
          rows={4}
          value={planIdea}
          placeholder={t('new.planIdeaPlaceholder')}
          onChange={(e) => setPlanIdea(e.target.value)}
        />
      </div>
    </>
  );

  return (
    <section className="nc-screen" aria-label={t('new.title')}>
      <header className="nc-header">
        <button type="button" className="icon-button" aria-label={t('new.back')} onClick={onBack}>
          <ArrowLeft size={18} />
        </button>
        <h1>{t('new.title')}</h1>
        {workspaces.length > 1 ? (
          <label className="nc-ws-pill">
            <FolderOpen size={14} aria-hidden="true" />
            <select
              aria-label={t('new.workspaceSwitch')}
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>
        ) : (
          workspace && (
            <span className="nc-ws-pill nc-ws-pill--static">
              <FolderOpen size={14} aria-hidden="true" />
              <span>{workspace.name}</span>
            </span>
          )
        )}
      </header>

      {!canCreate ? (
        <div className="nc-notice" role="status">
          <span className="nc-notice-icon">
            <Monitor size={20} />
          </span>
          <div>
            <strong>{t('new.upgradeTitle')}</strong>
            <p>{t('new.upgradeBody')}</p>
          </div>
        </div>
      ) : (
        <>
          <div className="nc-body">
            <div className="nc-modes" role="radiogroup" aria-label={t('new.modeLabel')}>
              {MODES.map(({ id, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={mode === id}
                  data-mode={id}
                  className={`nc-mode ${mode === id ? 'is-active' : ''}`}
                  onClick={() => {
                    setMode(id);
                    setError('');
                  }}
                >
                  <span className="nc-mode-icon">
                    <Icon size={18} />
                  </span>
                  <span className="nc-mode-text">
                    <strong>{tk(`new.mode.${id}`)}</strong>
                    <small>{tk(`new.mode.${id}Desc`)}</small>
                  </span>
                  <span className="nc-mode-check" aria-hidden="true">
                    {mode === id && <Check size={14} />}
                  </span>
                </button>
              ))}
            </div>

            {loading ? (
              <p className="nc-hint nc-loading">
                <LoaderCircle size={16} className="spin" aria-hidden="true" /> {t('new.loadingOptions')}
              </p>
            ) : loadError ? (
              <div className="nc-load-error">
                <p role="alert" className="sheet-error">
                  <CircleAlert size={15} aria-hidden="true" /> {loadError}
                </p>
                <button type="button" className="nc-secondary" onClick={() => void loadOptions()}>
                  {t('new.retry')}
                </button>
              </div>
            ) : (
              <div className="nc-form">
                {mode === 'manual' ? renderManual() : mode === 'orchestrator' ? renderOrchestrator() : renderPlanning()}
              </div>
            )}

            {error && (
              <p role="alert" className="sheet-error nc-error">
                <CircleAlert size={15} aria-hidden="true" /> {error}
              </p>
            )}
          </div>

          <footer className="nc-footer">
            <button
              type="button"
              className="primary-button nc-cta"
              disabled={!valid || busy || loading || Boolean(loadError)}
              onClick={() => void submit()}
            >
              {busy ? <LoaderCircle size={17} className="spin" aria-hidden="true" /> : null}
              {busy ? t('new.creating') : ctaLabel}
            </button>
          </footer>
        </>
      )}
    </section>
  );
}
