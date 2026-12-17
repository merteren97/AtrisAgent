import { useEffect, useMemo, useRef, useState } from 'react';
import type { AccountProfile, OpenAICompatiblePreset, RuntimeType } from '@atris-agent-code/domain';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { apiRequest } from '@/lib/api-client';
import { useBrowserStore } from '@/stores/browser-store';
import { useAccountStore, type AuthFlowResult } from '@/stores/account-store';
import { useI18n } from '@/stores/language-store';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { RuntimeBrandIcon } from '@/components/runtime/runtime-brand-icon';
import { cn } from '@/lib/utils';

const installGuides:Partial<Record<RuntimeType,string>> = {
  codex:'https://developers.openai.com/codex/cli/',
  claude_code:'https://code.claude.com/docs/en/setup',
  antigravity:'https://antigravity.google/docs/cli/getting-started',
  opencode:'https://opencode.ai/docs/',
};

const ROLES = ['Orchestrator', 'Builder', 'Reviewer', 'Researcher', 'QA'];

interface EndpointPresetConfig {
  id: OpenAICompatiblePreset;
  label: string;
  chipLabel?: string;
  group: 'local' | 'cloud';
  defaultUrl: string;
  suggestedName: string;
  authMethod: 'local_endpoint' | 'api_key';
  hint: string;
}

const ENDPOINT_PRESETS: ReadonlyArray<EndpointPresetConfig> = [
  {
    id: 'ollama',
    label: 'Ollama',
    group: 'local',
    defaultUrl: 'http://127.0.0.1:11434/v1',
    suggestedName: 'Ollama Local',
    authMethod: 'local_endpoint',
    hint: 'Local · :11434',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    group: 'local',
    defaultUrl: 'http://127.0.0.1:1234/v1',
    suggestedName: 'LM Studio Local',
    authMethod: 'local_endpoint',
    hint: 'Local · :1234',
  },
  {
    id: 'vllm',
    label: 'vLLM',
    group: 'local',
    defaultUrl: 'http://127.0.0.1:8000/v1',
    suggestedName: 'vLLM Local',
    authMethod: 'local_endpoint',
    hint: 'Local · :8000',
  },
  {
    id: 'sglang',
    label: 'SGLang',
    group: 'local',
    defaultUrl: 'http://127.0.0.1:30000/v1',
    suggestedName: 'SGLang Local',
    authMethod: 'local_endpoint',
    hint: 'Local · :30000',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    group: 'cloud',
    defaultUrl: 'https://openrouter.ai/api/v1',
    suggestedName: 'OpenRouter API',
    authMethod: 'api_key',
    hint: 'Cloud API',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    group: 'cloud',
    defaultUrl: 'https://api.openai.com/v1',
    suggestedName: 'OpenAI API',
    authMethod: 'api_key',
    hint: 'Cloud API',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    group: 'cloud',
    defaultUrl: 'https://api.deepseek.com/v1',
    suggestedName: 'DeepSeek API',
    authMethod: 'api_key',
    hint: 'Cloud API',
  },
  {
    id: 'groq',
    label: 'Groq',
    group: 'cloud',
    defaultUrl: 'https://api.groq.com/openai/v1',
    suggestedName: 'Groq API',
    authMethod: 'api_key',
    hint: 'Cloud API',
  },
  {
    id: 'custom',
    label: 'Custom',
    chipLabel: 'Custom API',
    group: 'cloud',
    defaultUrl: '',
    suggestedName: 'Custom API',
    authMethod: 'api_key',
    hint: 'Any /v1 URL',
  },
];

const QUICK_CONNECT_PRESET_IDS: ReadonlyArray<OpenAICompatiblePreset> = [
  'ollama',
  'lmstudio',
  'vllm',
  'openrouter',
  'deepseek',
  'custom',
];

const PRESET_MAP = new Map<OpenAICompatiblePreset, EndpointPresetConfig>(
  ENDPOINT_PRESETS.map((preset) => [preset.id, preset]),
);

const PRESET_DEFAULT_URLS = new Set(
  ENDPOINT_PRESETS.map((preset) => preset.defaultUrl).filter(Boolean),
);

function isValidHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

function getPresetLabel(preset?: OpenAICompatiblePreset): string {
  if (!preset) return 'Custom';
  return PRESET_MAP.get(preset)?.label || preset;
}

type FeedbackKind = 'success' | 'error' | 'info';

function AccountFeedback({ message, kind }: { message: string; kind: FeedbackKind }) {
  const Icon = kind === 'error' ? AlertTriangle : kind === 'success' ? CheckCircle2 : Activity;
  return (
    <>
      <Icon
        aria-hidden="true"
        className={cn('mt-0.5 h-4 w-4 shrink-0', {
          'text-destructive': kind === 'error',
          'text-emerald-600 dark:text-emerald-400': kind === 'success',
          'text-primary': kind === 'info',
        })}
      />
      <span className="min-w-0 whitespace-pre-wrap break-words">{message}</span>
    </>
  );
}

export function AccountsView() {
  const { t, locale } = useI18n();
  const {
    accounts,
    runtimes,
    discoveredModels,
    loading,
    modelCatalogLoading,
    serviceOnline,
    error,
    fetchAccounts,
    discoverLocalClis,
    addProfile,
    updateProfile,
    beginAuthentication,
    pollAuthentication,
    authenticateProfile,
    refreshModels,
    logoutProfile,
    deleteProfile,
    toggleSchedulerAuto,
  } = useAccountStore();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [runtimeType, setRuntimeType] = useState<RuntimeType>('codex');
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [profileName, setProfileName] = useState('');
  const [profileNameTouched, setProfileNameTouched] = useState(false);
  const [authMethod, setAuthMethod] = useState('');
  const [apiPreset, setApiPreset] = useState<OpenAICompatiblePreset>('ollama');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [endpointTouched, setEndpointTouched] = useState(false);
  const [roles, setRoles] = useState<string[]>(ROLES);
  const [schedulerAuto, setSchedulerAuto] = useState(true);
  const [createdProfileId, setCreatedProfileId] = useState<string | null>(null);
  const [authFlow, setAuthFlow] = useState<AuthFlowResult | null>(null);
  const [secret, setSecret] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [providerId, setProviderId] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; kind: FeedbackKind } | null>(null);
  const [modalFeedback, setModalFeedback] = useState<{ message: string; kind: FeedbackKind } | null>(null);
  const mountedRef = useRef(true);
  const notifyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (notifyTimerRef.current !== null) {
        window.clearTimeout(notifyTimerRef.current);
        notifyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    fetchAccounts();
  }, [fetchAccounts]);

  const [installType, setInstallType] = useState<RuntimeType>();
  const [installer, setInstaller] = useState<{available:boolean; windows:boolean; packages:Record<string,string>}>();
  const [installError, setInstallError] = useState('');
  const installing = busyAction === 'install';
  const target = runtimes.find(item => item.runtimeType === installType);

  useEffect(() => {
    if (!installType) return;
    let current = true;
    apiRequest<NonNullable<typeof installer>>('/runtimes/installer')
      .then(info => { if (current) setInstaller(info); })
      .catch(() => { if (current) setInstallError(t('Could not check the installer.')); });
    return () => { current = false; };
  }, [installType, t]);

  async function installCli() {
    if (!installType || !installer?.available || !installer.packages[installType] || busyAction) return;
    setBusyAction('install');
    setInstallError('');
    try {
      await apiRequest('/runtimes/' + installType + '/install', { method: 'POST', timeoutMs: 215000 });
      await discoverLocalClis();
      if (!mountedRef.current) return;
      const detected = useAccountStore.getState().runtimes.find(item=>item.runtimeType===installType);
      if (!detected?.installation.installed) {
        setInstallError(t('Restart AtrisAgent and scan runtimes again.'));
        return;
      }
      setInstallType(undefined);
      notify(t('{name} is ready. You can connect your account.', {name:detected.name}), 'success', 'toast');
    } catch (cause) {
      if (mountedRef.current) setInstallError(cause instanceof Error ? cause.message : t('Setup failed.'));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  }

  const cliRuntimes = useMemo(
    () => runtimes.filter((runtime) => runtime.runtimeType !== 'openai_compatible'),
    [runtimes],
  );
  const openAiRuntime = useMemo(
    () => runtimes.find((runtime) => runtime.runtimeType === 'openai_compatible'),
    [runtimes],
  );
  const openAiProfiles = useMemo(
    () => accounts.filter((account) => account.runtimeType === 'openai_compatible'),
    [accounts],
  );
  const connectedOpenAiProfiles = useMemo(
    () => openAiProfiles.filter((account) => account.authStatus === 'connected'),
    [openAiProfiles],
  );
  const openAiModelsCount = useMemo(() => {
    const connectedIds = new Set(connectedOpenAiProfiles.map((account) => account.id));
    return discoveredModels.filter(
      (model) => model.runtimeType === 'openai_compatible' && connectedIds.has(model.accountProfileId) && model.available,
    ).length;
  }, [connectedOpenAiProfiles, discoveredModels]);

  const selectedRuntime = runtimes.find((runtime) => runtime.runtimeType === runtimeType);
  const selectedMethods = selectedRuntime?.authMethods || [];
  const connectedCount = accounts.filter((account) => account.authStatus === 'connected').length;
  const modelsByProfile = useMemo(() => {
    const map = new Map<string, number>();
    for (const model of discoveredModels) {
      map.set(model.accountProfileId, (map.get(model.accountProfileId) || 0) + 1);
    }
    return map;
  }, [discoveredModels]);

  useEffect(() => {
    if (runtimeType === 'openai_compatible') return;
    if (!selectedMethods.some((method) => method.id === authMethod)) {
      setAuthMethod(selectedMethods[0]?.id || '');
    }
  }, [authMethod, runtimeType, selectedMethods]);

  const notify = (message: string, kind: FeedbackKind = 'info', target: 'auto' | 'toast' | 'modal' = 'auto') => {
    if (!mountedRef.current) return;
    const useModal = target === 'modal' || (target === 'auto' && dialogOpen);
    if (useModal) {
      setModalFeedback({ message, kind });
      return;
    }
    setFeedback({ message, kind });
    if (notifyTimerRef.current !== null) {
      window.clearTimeout(notifyTimerRef.current);
      notifyTimerRef.current = null;
    }
    if (kind !== 'error') {
      notifyTimerRef.current = window.setTimeout(() => {
        notifyTimerRef.current = null;
        if (mountedRef.current) setFeedback(null);
      }, 4_000);
    }
  };

  const handleDialogOpenChange = (open: boolean) => {
    setDialogOpen(open);
    if (!open) {
      setModalFeedback(null);
      setShowApiKey(false);
    }
  };

  const applyPreset = (presetId: OpenAICompatiblePreset, forceName = false) => {
    const preset = PRESET_MAP.get(presetId) || PRESET_MAP.get('custom')!;
    setApiPreset(preset.id);
    setAuthMethod(preset.authMethod);
    const trimmedCurrentUrl = endpointUrl.trim();
    const shouldReplaceUrl = !endpointTouched || !trimmedCurrentUrl || PRESET_DEFAULT_URLS.has(trimmedCurrentUrl);
    if (shouldReplaceUrl) {
      setEndpointUrl(preset.defaultUrl);
      setEndpointTouched(false);
    }
    if ((forceName || !profileNameTouched) && !editingProfileId) {
      setProfileName(preset.suggestedName);
    }
    setModalFeedback(null);
  };

  const openWizard = (type: RuntimeType, presetId: OpenAICompatiblePreset = 'ollama') => {
    const runtime = runtimes.find((item) => item.runtimeType === type);
    setRuntimeType(type);
    setEditingProfileId(null);
    setCreatedProfileId(null);
    setAuthFlow(null);
    setSecret('');
    setShowApiKey(false);
    setRoles(ROLES);
    setSchedulerAuto(true);
    setModalFeedback(null);

    if (type === 'openai_compatible') {
      const preset = PRESET_MAP.get(presetId) || PRESET_MAP.get('ollama')!;
      setApiPreset(preset.id);
      setAuthMethod(preset.authMethod);
      setEndpointUrl(preset.defaultUrl);
      setEndpointTouched(false);
      setProfileName(preset.suggestedName);
      setProfileNameTouched(false);
      setProviderId('');
    } else {
      setProfileName(`${runtime?.name || type} Profile ${accounts.filter((account) => account.runtimeType === type).length + 1}`);
      setProfileNameTouched(false);
      setAuthMethod(runtime?.authMethods[0]?.id || '');
      setEndpointUrl('');
      setEndpointTouched(false);
      setProviderId(type === 'opencode' ? 'openai' : '');
    }
    setDialogOpen(true);
  };

  const openOpenAiConfigureModal = (profile: AccountProfile) => {
    const presetId: OpenAICompatiblePreset = profile.apiPreset && PRESET_MAP.has(profile.apiPreset)
      ? profile.apiPreset
      : 'custom';
    const preset = PRESET_MAP.get(presetId)!;
    setRuntimeType('openai_compatible');
    setEditingProfileId(profile.id);
    setCreatedProfileId(null);
    setAuthFlow(null);
    setProfileName(profile.profileName);
    setProfileNameTouched(true);
    setApiPreset(preset.id);
    setAuthMethod(profile.authMethod || preset.authMethod);
    setEndpointUrl(profile.endpointUrl || preset.defaultUrl);
    setEndpointTouched(Boolean(profile.endpointUrl && !PRESET_DEFAULT_URLS.has(profile.endpointUrl)));
    setSecret('');
    setShowApiKey(false);
    setRoles(profile.allowedRoles?.length ? profile.allowedRoles : ROLES);
    setSchedulerAuto(profile.schedulerAuto ?? true);
    setProviderId('');
    setModalFeedback(null);
    setDialogOpen(true);
  };

  const connectOpenAiCompatible = async () => {
    const trimmedUrl = endpointUrl.trim();
    const trimmedName = profileName.trim();
    if (!trimmedName) {
      notify(t('Profile name is required.'), 'error', 'modal');
      return;
    }
    if (!isValidHttpUrl(trimmedUrl)) {
      notify(t('Enter a valid endpoint base URL starting with http:// or https://.'), 'error', 'modal');
      return;
    }

    setBusyAction('create');
    setModalFeedback(null);

    try {
      let targetProfileId = editingProfileId;

      if (!targetProfileId) {
        const profile = await addProfile(
          '',
          'openai_compatible',
          trimmedName,
          undefined,
          authMethod,
          roles,
          schedulerAuto,
          'isolated',
          trimmedUrl,
          apiPreset,
        );
        if (!mountedRef.current) return;
        targetProfileId = profile.id;
        setEditingProfileId(profile.id);
      } else {
        await updateProfile(targetProfileId, {
          profileName: trimmedName,
          allowedRoles: roles,
          schedulerAuto,
          endpointUrl: trimmedUrl,
          apiPreset,
        });
        if (!mountedRef.current) return;
      }

      const flow = await beginAuthentication(targetProfileId, authMethod || 'local_endpoint', {
        endpointUrl: trimmedUrl,
        apiPreset,
        apiKey: secret.trim() || undefined,
      });
      if (!mountedRef.current) return;

      if (flow.status === 'failed') {
        notify(flow.instructions || t('Endpoint probe failed. Check the URL, server status, and API key.'), 'error', 'modal');
        return;
      }

      await refreshModels(targetProfileId).catch(() => undefined);
      if (!mountedRef.current) return;
      setDialogOpen(false);
      setModalFeedback(null);
      notify(
        t('{name} connected and model catalog refreshed.', { name: trimmedName }),
        'success',
        'toast',
      );
    } catch (cause: any) {
      notify(cause?.message || t('Failed to connect endpoint. Check the URL and credentials.'), 'error', 'modal');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const createAndConnect = async () => {
    if (runtimeType === 'openai_compatible') {
      await connectOpenAiCompatible();
      return;
    }

    setBusyAction('create');
    setModalFeedback(null);
    try {
      const runtime = runtimes.find((item) => item.runtimeType === runtimeType);
      if (!runtime?.installation.installed) {
        throw new Error(t('{name} is not installed or could not be discovered.', { name: runtime?.name || runtimeType }));
      }
      const profileMode = runtimeType === 'antigravity'
        || (runtimeType === 'opencode' && ['existing_cli', 'existing_store'].includes(authMethod))
        ? 'shared_cli'
        : 'isolated';
      const profile = await addProfile('', runtimeType, profileName.trim(), undefined, authMethod, roles, schedulerAuto, profileMode);
      if (!mountedRef.current) return;
      setCreatedProfileId(profile.id);
      if (!authMethod) return;
      const options: Record<string, unknown> = {};
      if (runtimeType === 'opencode' && !['existing_cli', 'existing_store'].includes(authMethod)) {
        options.providerId = providerId.trim();
      }
      if (authMethod.includes('api_key') || authMethod.includes('token') || authMethod.includes('secret')) {
        options.secret = secret;
      }
      const flow = await beginAuthentication(profile.id, authMethod, options);
      if (!mountedRef.current) return;
      setAuthFlow(flow);
      notify(
        flow.status === 'failed'
          ? (flow.instructions || t('Connection could not be started.'))
          : flow.status === 'completed'
            ? t('Account connected.')
            : t('Official authentication flow started.'),
        flow.status === 'failed' ? 'error' : flow.status === 'completed' ? 'success' : 'info',
        'modal',
      );
      if (flow.status === 'completed') await refreshModels(profile.id);
      if (!mountedRef.current) return;
      if (runtimeType === 'antigravity' && flow.status === 'pending') {
        notify(t('Checking your existing Antigravity session in the background…'), 'info', 'modal');
        const result = await pollAuthentication(profile.id, flow.authId);
        if (!mountedRef.current) return;
        notify(
          result.message || t('Connection: {status}', { status: result.status }),
          result.status === 'connected' ? 'success' : result.status === 'error' ? 'error' : 'info',
          result.status === 'connected' ? 'toast' : 'modal',
        );
        if (result.status === 'connected') {
          await refreshModels(profile.id);
          if (mountedRef.current) setDialogOpen(false);
        }
      }
    } catch (cause: any) {
      notify(cause?.message || t('Profile creation failed.'), 'error', 'modal');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const checkAuth = async () => {
    if (!createdProfileId || !authFlow) return;
    setBusyAction('poll');
    try {
      const result = await pollAuthentication(createdProfileId, authFlow.authId);
      if (!mountedRef.current) return;
      if (result.status === 'connected') {
        await refreshModels(createdProfileId);
        if (!mountedRef.current) return;
        setDialogOpen(false);
        setModalFeedback(null);
        notify(result.message || t('Authentication verified and live model catalog refreshed.'), 'success', 'toast');
      } else {
        notify(
          result.message || t('Current authentication status: {status}', { status: result.status }),
          result.status === 'error' ? 'error' : 'info',
          'modal',
        );
      }
    } catch (cause: any) {
      notify(cause?.message || t('Authentication check failed.'), 'error', 'modal');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const restartAuthentication = async () => {
    if (!createdProfileId || !authMethod) return;
    setBusyAction('restart-auth');
    try {
      const flow = await beginAuthentication(createdProfileId, authMethod, {});
      if (!mountedRef.current) return;
      setAuthFlow(flow);
      notify(flow.instructions || t('Connection check prepared.'), flow.status === 'failed' ? 'error' : 'info', 'modal');
      if (runtimeType === 'antigravity' && flow.status === 'pending') {
        const result = await pollAuthentication(createdProfileId, flow.authId);
        if (!mountedRef.current) return;
        notify(
          result.message || t('Connection: {status}', { status: result.status }),
          result.status === 'connected' ? 'success' : result.status === 'error' ? 'error' : 'info',
          result.status === 'connected' ? 'toast' : 'modal',
        );
        if (result.status === 'connected') {
          await refreshModels(createdProfileId);
          if (mountedRef.current) setDialogOpen(false);
        }
      }
    } catch (cause: any) {
      notify(cause?.message || t('Authentication could not be restarted.'), 'error', 'modal');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const runAction = async (key: string, action: () => Promise<unknown>, success: string) => {
    setBusyAction(key);
    try {
      await action();
      notify(success, 'success', 'toast');
    } catch (cause: any) {
      notify(cause?.message || t('Operation failed.'), 'error', 'toast');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const continueAuthentication = async (profile: AccountProfile) => {
    if (profile.runtimeType === 'openai_compatible') {
      openOpenAiConfigureModal(profile);
      return;
    }

    const runtime = runtimes.find((item) => item.runtimeType === profile.runtimeType);
    const method = profile.authMethod || runtime?.authMethods[0]?.id;
    if (!method) {
      notify(t('The installed runtime did not expose an authentication method. Scan runtimes again.'), 'error', 'toast');
      return;
    }
    setBusyAction(`connect-${profile.id}`);
    try {
      const flow = await beginAuthentication(profile.id, method, {});
      if (!mountedRef.current) return;
      setRuntimeType(profile.runtimeType);
      setEditingProfileId(null);
      setProfileName(profile.profileName);
      setAuthMethod(method);
      setCreatedProfileId(profile.id);
      setAuthFlow(flow);
      setModalFeedback(null);
      setDialogOpen(true);
      notify(
        flow.instructions || t('Official authentication flow started.'),
        flow.status === 'failed' ? 'error' : 'info',
        'modal',
      );
      if (profile.runtimeType === 'antigravity' && flow.status === 'pending') {
        notify(t('Checking your existing Antigravity session in the background…'), 'info', 'modal');
        const result = await pollAuthentication(profile.id, flow.authId);
        if (!mountedRef.current) return;
        notify(
          result.message || t('Connection: {status}', { status: result.status }),
          result.status === 'connected' ? 'success' : result.status === 'error' ? 'error' : 'info',
          result.status === 'connected' ? 'toast' : 'modal',
        );
        if (result.status === 'connected') {
          await refreshModels(profile.id);
          if (mountedRef.current) setDialogOpen(false);
        }
      }
    } catch (cause: any) {
      notify(cause?.message || t('Authentication could not be started.'), 'error', 'toast');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const switchAntigravityAccount = async (profile: AccountProfile) => {
    setBusyAction(`switch-${profile.id}`);
    try {
      await logoutProfile(profile.id);
      if (!mountedRef.current) return;
      const runtime = runtimes.find((item) => item.runtimeType === profile.runtimeType);
      const method = profile.authMethod || runtime?.authMethods[0]?.id || 'native_keyring';
      const flow = await beginAuthentication(profile.id, method, {});
      if (!mountedRef.current) return;
      setRuntimeType(profile.runtimeType);
      setEditingProfileId(null);
      setProfileName(profile.profileName);
      setAuthMethod(method);
      setCreatedProfileId(profile.id);
      setAuthFlow(flow);
      setModalFeedback(null);
      setDialogOpen(true);
      notify(
        t('The previous Antigravity keyring session was signed out. Complete Google Sign-In for the account you want to use.'),
        'info',
        'modal',
      );
    } catch (cause: any) {
      notify(cause?.message || t('Antigravity account switching could not be started.'), 'error', 'toast');
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const isOpenAiModal = runtimeType === 'openai_compatible';
  const endpointUrlTrimmed = endpointUrl.trim();
  const endpointHasValidScheme = isValidHttpUrl(endpointUrlTrimmed);
  const showEndpointHint = isOpenAiModal && endpointUrlTrimmed.length > 0 && !endpointHasValidScheme;
  const openAiReady = Boolean(serviceOnline && openAiRuntime?.installation.installed);

  return (
    <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-background p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-8 pb-10">
        <header className="flex flex-col gap-4 border-b border-border pb-5 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-[0.18em] text-primary">
              <ShieldCheck className="h-4 w-4 shrink-0" /> {t('Local runtime control')}
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">{t('Runtimes & Accounts')}</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              {t('Manage official CLI accounts alongside direct OpenAI-compatible local inference servers and cloud API endpoints. Models appear only from verified live or cached catalogs.')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={cn(
                'gap-1.5 whitespace-nowrap',
                serviceOnline
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                  : 'border-destructive/35 bg-destructive/10 text-destructive',
              )}
            >
              <span
                className={cn(
                  'h-2 w-2 rounded-full',
                  serviceOnline ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-destructive',
                )}
              />
              {serviceOnline ? t('Local service online') : t('Local service offline')}
            </Badge>
            <Button
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => runAction('scan', discoverLocalClis, t('Runtime scan completed.'))}
            >
              <RefreshCw className={cn('mr-2 h-4 w-4', busyAction === 'scan' && 'animate-spin')} />
              {t('Scan runtimes')}
            </Button>
          </div>
        </header>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          </div>
        )}

        <section aria-label={t('Official CLI runtimes')} className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-foreground">{t('Official CLI runtimes')}</h2>
              <p className="text-xs text-muted-foreground">
                {t('Authentication is delegated to each installed CLI binary on this machine.')}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {cliRuntimes.map((runtime) => {
              const profiles = accounts.filter((account) => account.runtimeType === runtime.runtimeType);
              const profileCount = profiles.length;
              const connectedProfiles = profiles.filter((account) => account.authStatus === 'connected');
              const connectedIds = new Set(connectedProfiles.map((account) => account.id));
              const models = discoveredModels.filter(
                (model) => model.runtimeType === runtime.runtimeType && connectedIds.has(model.accountProfileId),
              );
              const liveModels = models.filter((model) => model.source === 'discovered' && model.available);
              const documentedModels = models.filter((model) => model.source === 'documented' && model.available);
              const cachedModels = models.filter((model) => model.source === 'cached');
              const hasUsableCatalog = liveModels.length + documentedModels.length > 0;
              const ready = serviceOnline && runtime.installation.installed && hasUsableCatalog;
              const readiness = !serviceOnline
                ? t('Service offline')
                : !runtime.installation.installed
                  ? t('Install CLI')
                  : !connectedProfiles.length
                    ? t('Connect account')
                    : !hasUsableCatalog
                      ? t('Refresh catalog')
                      : t('Ready to run');
              const binaryDisplay = runtime.installation.path || runtime.installation.error || t('No installation details.');

              return (
                <Card
                  key={runtime.runtimeType}
                  className="flex min-w-0 flex-col justify-between gap-0 overflow-hidden border-border bg-card py-5 shadow-none"
                >
                  <CardHeader className="px-5 pb-3 pt-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/15 bg-primary/10 text-primary">
                        <RuntimeBrandIcon runtimeId={runtime.runtimeType} className="h-5 w-5" title={runtime.name} />
                      </div>
                      <Badge
                        variant="outline"
                        className={cn(
                          'shrink-0 whitespace-nowrap',
                          runtime.installation.installed
                            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'border-border bg-muted/40 text-muted-foreground',
                        )}
                      >
                        {runtime.installation.installed ? t('Installed') : t('Not found')}
                      </Badge>
                    </div>
                    <CardTitle className="pt-3 text-base font-semibold">{runtime.name}</CardTitle>
                    {runtime.installation.installed ? (
                      <CardDescription className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={binaryDisplay}>
                        {binaryDisplay}
                      </CardDescription>
                    ) : (
                      <CardDescription className="text-xs leading-5" title={binaryDisplay}>
                        {t('Install the CLI to connect your account.')}
                      </CardDescription>
                    )}
                  </CardHeader>

                  <CardContent className="flex flex-1 flex-col justify-between gap-3 px-5 pb-0 pt-1">
                    {runtime.installation.installed && <div className="space-y-3">
                      <Badge
                        variant="outline"
                        className={cn(
                          'whitespace-nowrap',
                          ready
                            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300',
                        )}
                      >
                        {readiness}
                      </Badge>

                      <div className="grid gap-2" aria-label={t('{name} readiness', { name: runtime.name })}>
                        <ReadinessItem
                          label={t('Authentication')}
                          ready={connectedProfiles.length > 0}
                          detail={
                            connectedProfiles.length
                              ? profileCount === 1
                                ? t('{connected} connected · 1 profile', { connected: connectedProfiles.length })
                                : t('{connected} connected · {count} profiles', { connected: connectedProfiles.length, count: profileCount })
                              : t('No connected account')
                          }
                        />
                        <ReadinessItem
                          label={t('Model catalog')}
                          ready={hasUsableCatalog}
                          detail={
                            liveModels.length
                              ? liveModels.length === 1
                                ? t('1 live model')
                                : t('{count} live models', { count: liveModels.length })
                              : documentedModels.length
                                ? documentedModels.length === 1
                                  ? t('1 documented alias')
                                  : t('{count} documented aliases', { count: documentedModels.length })
                                : cachedModels.length
                                  ? t('{count} cached · refresh required', { count: cachedModels.length })
                                  : t('No verified models')
                          }
                        />
                      </div>
                    </div>}

                    <div className="mt-auto space-y-2.5 pt-1">
                      {runtime.installation.installed && <div className="flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                        <span className="min-w-0 truncate" title={runtime.installation.version || t('Version unavailable')}>
                          {runtime.installation.version || t('Version unavailable')}
                        </span>
                        <span className="shrink-0">{profileCount === 1 ? t('1 profile') : t('{count} profiles', { count: profileCount })}</span>
                      </div>}

                      {!runtime.installation.installed ? (
                        <Button className="w-full" size="sm" disabled={!serviceOnline || !!busyAction || loading}
                          onClick={()=>{ setInstaller(undefined); setInstallError(''); setInstallType(runtime.runtimeType); }}>
                          <Download className="mr-2 size-4" />{t('Install CLI')}
                        </Button>
                      ) : <Button
                        className="w-full"
                        size="sm"
                        disabled={(runtime.runtimeType === 'antigravity' && profileCount > 0)}
                        onClick={() => openWizard(runtime.runtimeType)}
                      >
                        <Plus className="mr-2 h-4 w-4" />
                        {runtime.runtimeType === 'opencode'
                          ? t('Attach CLI')
                          : runtime.runtimeType === 'antigravity' && profileCount > 0
                            ? t('OS session attached')
                            : t('Add account')}
                      </Button>}

                      {runtime.installation.installed && runtime.runtimeType === 'antigravity' && (
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {t('Antigravity uses one Windows Credential Manager session per user. Use Switch account on the existing profile to change Google accounts.')}
                        </p>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}

            {!cliRuntimes.length && !loading && (
              <Card className="col-span-full border-dashed bg-card/50 shadow-none">
                <CardContent className="flex min-h-32 items-center justify-center text-sm text-muted-foreground">
                  {t('Start the local API service, then scan installed runtimes.')}
                </CardContent>
              </Card>
            )}
          </div>
        </section>

        <section aria-label={t('Local LLM and Custom API Endpoints')} className="space-y-3">
          <div className="rounded-xl border border-border bg-card p-5 sm:p-6">
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-center">
              <div className="min-w-0 space-y-4">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                    <RuntimeBrandIcon runtimeId="openai_compatible" className="h-5 w-5" title={t('Local LLM & Custom API')} />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-semibold tracking-tight text-foreground">
                        {t('Local LLM & Custom API Endpoints')}
                      </h2>
                      <Badge
                        variant="outline"
                        className={cn(
                          'whitespace-nowrap',
                          !serviceOnline
                            ? 'border-border bg-muted/40 text-muted-foreground'
                            : connectedOpenAiProfiles.length > 0
                              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                              : 'border-primary/30 bg-primary/10 text-primary',
                        )}
                      >
                        {!serviceOnline
                          ? t('Service offline')
                          : connectedOpenAiProfiles.length > 0
                            ? t('{count} connected', { count: connectedOpenAiProfiles.length })
                            : t('Ready to connect')}
                      </Badge>
                    </div>
                    <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
                      {t('Connect local inference servers (Ollama, LM Studio, vLLM, SGLang) or any OpenAI-compatible cloud API (OpenRouter, OpenAI, DeepSeek, Groq).')}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    {t('Quick-connect presets')}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {QUICK_CONNECT_PRESET_IDS.map((presetId) => {
                      const preset = PRESET_MAP.get(presetId)!;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          disabled={!openAiReady}
                          onClick={() => openWizard('openai_compatible', preset.id)}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/35 px-3 py-1.5 text-xs font-medium text-foreground transition-colors',
                            'hover:border-primary/50 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            'disabled:cursor-not-allowed disabled:opacity-50',
                          )}
                        >
                          {preset.group === 'local' ? (
                            <Server className="h-3.5 w-3.5 text-primary" />
                          ) : (
                            <Globe className="h-3.5 w-3.5 text-primary" />
                          )}
                          <span>{t(preset.chipLabel || preset.label)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex flex-col justify-between gap-4 border-t border-border pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-lg border border-border bg-muted/25 px-3 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">{t('Endpoints')}</div>
                    <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                      <span className="text-lg font-semibold text-foreground">{connectedOpenAiProfiles.length}</span>
                      <span className="text-xs text-muted-foreground">
                        {t('/ {total} active', { total: openAiProfiles.length })}
                      </span>
                    </div>
                  </div>
                  <div className="rounded-lg border border-border bg-muted/25 px-3 py-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">{t('Models')}</div>
                    <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                      <span className="text-lg font-semibold text-foreground">{openAiModelsCount}</span>
                      <span className="text-xs text-muted-foreground">{t('discovered')}</span>
                    </div>
                  </div>
                </div>

                <Button
                  className="w-full"
                  disabled={!openAiReady}
                  onClick={() => openWizard('openai_compatible', 'ollama')}
                >
                  <Plus className="mr-2 h-4 w-4" /> {t('Add endpoint')}
                </Button>
              </div>
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-foreground">{t('Account profiles')}</h2>
              <p className="text-xs tabular-nums text-muted-foreground">
                {t('{connected} connected · {routes} catalog routes', { connected: connectedCount, routes: discoveredModels.length })}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={!connectedCount || modelCatalogLoading}
              onClick={() => runAction('all-models', () => refreshModels(), t('All connected model catalogs refreshed.'))}
            >
              <Activity className={cn('mr-2 h-4 w-4', modelCatalogLoading && 'animate-pulse')} />
              {modelCatalogLoading ? t('Refreshing catalogs…') : t('Refresh catalogs')}
            </Button>
          </div>

          <div className="grid min-w-0 gap-4 xl:grid-cols-2">
            {accounts.map((profile) => {
              const runtime = runtimes.find((item) => item.runtimeType === profile.runtimeType);
              const connected = profile.authStatus === 'connected';
              const isOpenAiProfile = profile.runtimeType === 'openai_compatible';
              const subtitle = isOpenAiProfile
                ? `${runtime?.name || t('Local LLM & Custom API')} · ${t(getPresetLabel(profile.apiPreset))}`
                : `${runtime?.name || profile.runtimeType} · ${profile.integrationMode || t('Capability probe pending')}`;

              return (
                <Card key={profile.id} className="gap-0 overflow-hidden border-border bg-card py-5 shadow-none">
                  <CardHeader className="px-5 pb-3 pt-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-muted/50 text-primary">
                          <RuntimeBrandIcon
                            runtimeId={profile.runtimeType}
                            className="h-5 w-5"
                            title={runtime?.name || profile.runtimeType}
                          />
                        </div>
                        <div className="min-w-0">
                          <CardTitle className="truncate text-base" title={profile.profileName}>
                            {profile.profileName}
                          </CardTitle>
                          <CardDescription className="mt-1 truncate text-xs" title={subtitle}>
                            {subtitle}
                          </CardDescription>
                        </div>
                      </div>
                      <StatusBadge status={profile.authStatus} />
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4 px-5 pb-0 pt-1">
                    {isOpenAiProfile && (
                      <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3 py-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span
                            className="min-w-0 truncate font-mono text-xs text-foreground"
                            title={profile.endpointUrl || t('Default preset endpoint')}
                          >
                            {profile.endpointUrl || t('Endpoint URL not recorded')}
                          </span>
                        </div>
                        <Badge variant="secondary" className="shrink-0 text-[10px]">
                          {t(getPresetLabel(profile.apiPreset))}
                        </Badge>
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-3 rounded-xl border border-border/80 bg-muted/20 p-3 text-xs">
                      <Metric
                        label={isOpenAiProfile ? t('Preset') : t('Version')}
                        value={isOpenAiProfile ? t(getPresetLabel(profile.apiPreset)) : (profile.installedVersion || t('Unknown'))}
                      />
                      <Metric
                        label={t('Models')}
                        value={String(modelsByProfile.get(profile.id) ?? profile.supportedModels?.length ?? 0)}
                      />
                      <Metric
                        label={t('Auth')}
                        value={
                          profile.authMethod === 'local_endpoint'
                            ? t('Local endpoint')
                            : profile.authMethod === 'api_key'
                              ? t('API key')
                              : profile.authMethod || t('Not selected')
                        }
                      />
                      <Metric
                        label={t('Last verified')}
                        value={profile.lastVerifiedAt ? new Date(profile.lastVerifiedAt).toLocaleString(locale) : t('Never')}
                      />
                    </div>

                    {profile.statusMessage && (
                      <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                        {profile.statusMessage}
                      </p>
                    )}

                    <div className="flex flex-wrap gap-1.5">
                      {(profile.allowedRoles || []).map((role) => (
                        <Badge key={role} variant="secondary" className="text-[10px]">
                          {t(role)}
                        </Badge>
                      ))}
                    </div>

                    <div className="flex items-center justify-between rounded-lg border border-border/80 px-3 py-2">
                      <div className="min-w-0 pr-3">
                        <div className="text-xs font-medium text-foreground">{t('Scheduler route')}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {t('Allow automatic selection for approved roles.')}
                        </div>
                      </div>
                      <Switch
                        checked={profile.schedulerAuto ?? true}
                        onCheckedChange={() =>
                          runAction(
                            `scheduler-${profile.id}`,
                            () => toggleSchedulerAuto(profile.id),
                            t('Scheduler preference updated.'),
                          )
                        }
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                      {!connected && (
                        <Button
                          size="sm"
                          onClick={() => void continueAuthentication(profile)}
                          disabled={busyAction === `connect-${profile.id}`}
                        >
                          {busyAction === `connect-${profile.id}` ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <KeyRound className="mr-2 h-4 w-4" />
                          )}
                          {isOpenAiProfile ? t('Reconnect') : t('Continue sign-in')}
                        </Button>
                      )}
                      {isOpenAiProfile && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => openOpenAiConfigureModal(profile)}
                        >
                          <Settings2 className="mr-2 h-4 w-4" /> {t('Configure')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyAction === `verify-${profile.id}`}
                        onClick={() =>
                          runAction(
                            `verify-${profile.id}`,
                            () => authenticateProfile(profile.id),
                            t('Account verification completed.'),
                          )
                        }
                      >
                        {busyAction === `verify-${profile.id}` ? (
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        ) : (
                          <ShieldCheck className="mr-2 h-4 w-4" />
                        )}
                        {t('Verify')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!connected || busyAction === `models-${profile.id}`}
                        onClick={() =>
                          runAction(
                            `models-${profile.id}`,
                            () => refreshModels(profile.id),
                            t('Model catalog refreshed.'),
                          )
                        }
                      >
                        <RefreshCw className={cn('mr-2 h-4 w-4', busyAction === `models-${profile.id}` && 'animate-spin')} />
                        {t('Models')}
                      </Button>
                      {connected && profile.runtimeType === 'antigravity' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyAction === `switch-${profile.id}`}
                          onClick={() => void switchAntigravityAccount(profile)}
                        >
                          {busyAction === `switch-${profile.id}` ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <RefreshCw className="mr-2 h-4 w-4" />
                          )}
                          {t('Switch account')}
                        </Button>
                      )}
                      {connected && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            runAction(
                              `logout-${profile.id}`,
                              () => logoutProfile(profile.id),
                              isOpenAiProfile ? t('API credentials cleared.') : t('Signed out through the runtime.'),
                            )
                          }
                        >
                          <LogOut className="mr-2 h-4 w-4" />
                          {profile.runtimeType === 'opencode' && profile.profileMode === 'shared_cli'
                            ? t('Detach')
                            : isOpenAiProfile
                              ? t('Clear key')
                              : t('Logout')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() =>
                          runAction(
                            `delete-${profile.id}`,
                            () => deleteProfile(profile.id),
                            t('Profile removed.'),
                          )
                        }
                      >
                        <Trash2 className="mr-2 h-4 w-4" /> {t('Remove')}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}

            {!accounts.length && (
              <Card className="xl:col-span-2 border-dashed bg-card/50 shadow-none">
                <CardContent className="flex min-h-40 flex-col items-center justify-center gap-2 text-center">
                  <KeyRound className="h-7 w-7 text-muted-foreground" />
                  <div className="text-sm font-medium text-foreground">{t('No account profiles yet')}</div>
                  <p className="max-w-md text-xs text-muted-foreground">
                    {t('Choose an installed CLI runtime above or connect a Local LLM / Custom API endpoint to discover models.')}
                  </p>
                </CardContent>
              </Card>
            )}
          </div>
        </section>
      </div>

      {feedback && !dialogOpen && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={cn(
            'fixed bottom-5 right-5 z-[120] flex max-w-md items-start gap-2 rounded-xl border px-4 py-3 text-sm shadow-xl backdrop-blur-md',
            feedback.kind === 'error'
              ? 'border-destructive/30 bg-destructive/10 text-destructive'
              : 'border-border bg-card text-card-foreground',
          )}
        >
          <AccountFeedback {...feedback} />
          {feedback.kind === 'error' && (
            <button
              type="button"
              aria-label={t('Dismiss error')}
              onClick={() => setFeedback(null)}
              className="ml-auto shrink-0 rounded-md p-0.5 text-destructive/80 hover:text-destructive"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      )}

      <Dialog open={!!installType} onOpenChange={open => { if (!open && !installing) setInstallType(undefined); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('Install {name}', {name:target?.name || installType || ''})}</DialogTitle>
            <DialogDescription>{t('After installation, AtrisAgent will scan for the CLI. Sign in separately.')}</DialogDescription>
          </DialogHeader>
          {installer?.available && installType && installer.packages[installType] ? <>
            <div className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-muted/30 p-3">
              <RuntimeBrandIcon runtimeId={installType} className="size-6 shrink-0 text-foreground" />
              <div className="min-w-0"><div className="text-xs text-muted-foreground">Microsoft WinGet</div>
                <code className="break-all text-sm">{installer.packages[installType]}</code></div>
            </div>
            <p className="text-sm text-muted-foreground">{t('Confirm to accept the package and source agreements. Windows may request permission.')}</p>
          </> : installer ? <p className="text-sm">{installer.windows
            ? t('Install or update App Installer to use WinGet.')
            : t('Automatic installation is available on Windows. Install the CLI and scan again.')}</p> : null}
          {(!installer && !installError || installing) && <p role="status" className="flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />{installing ? t('Installing and checking the CLI…') : t('Checking')}</p>}
          {installError && <p role="alert" className="break-words text-sm text-destructive">{installError}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={installing} onClick={()=>setInstallType(undefined)}>{t('Cancel')}</Button>
            {installType && (installError || installer && !installer.available) && <Button variant="ghost" disabled={installing}
              onClick={()=>useBrowserStore.getState().open(installGuides[installType] || 'https://learn.microsoft.com/windows/package-manager/winget/')}>
              {t('Open installation guide')}
            </Button>}
            {installType && installer?.available && installer.packages[installType] &&
              <Button disabled={!!busyAction} onClick={()=>void installCli()}>{installError?t('Retry'):t('Start setup')}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <DialogContent className="max-h-[90vh] overflow-y-auto overflow-x-hidden sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RuntimeBrandIcon runtimeId={runtimeType} className="h-5 w-5 text-primary" />
              {isOpenAiModal
                ? (editingProfileId ? t('Configure Local LLM or Custom API') : t('Connect Local LLM or Custom API'))
                : t('Connect {name}', { name: selectedRuntime?.name || runtimeType })}
            </DialogTitle>
            <DialogDescription>
              {isOpenAiModal
                ? t('Connect directly to a local OpenAI-compatible server or cloud API endpoint. AtrisAgent probes /models to verify connectivity.')
                : runtimeType === 'opencode' && authMethod === 'existing_cli'
                  ? t('Attach the OpenCode CLI configuration already used in your terminal and import its live model list.')
                  : t('Authentication is performed by the official CLI. AtrisAgent stores profile metadata only.')}
            </DialogDescription>
          </DialogHeader>

          {isOpenAiModal ? (
            <div className="space-y-5 py-1">
              <div className="space-y-2">
                <Label>{t('Provider preset')}</Label>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {ENDPOINT_PRESETS.map((preset) => {
                    const selected = apiPreset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset.id)}
                        className={cn(
                          'flex min-w-0 flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected
                            ? 'border-primary bg-primary/10 text-foreground ring-1 ring-primary/30'
                            : 'border-border bg-muted/25 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                        )}
                      >
                        <span className="flex w-full items-center justify-between gap-1.5 text-xs font-medium text-foreground">
                          <span className="truncate">{t(preset.label)}</span>
                          {preset.group === 'local' ? (
                            <Server className={cn('h-3 w-3 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} />
                          ) : (
                            <Globe className={cn('h-3 w-3 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} />
                          )}
                        </span>
                        <span className="mt-0.5 truncate text-[10px] text-muted-foreground">{t(preset.hint)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="openai-profile-name">{t('Profile name')}</Label>
                <Input
                  id="openai-profile-name"
                  value={profileName}
                  onChange={(event) => {
                    setProfileName(event.target.value);
                    setProfileNameTouched(true);
                  }}
                  placeholder="Ollama Local"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="openai-endpoint-url">{t('Endpoint base URL')}</Label>
                <Input
                  id="openai-endpoint-url"
                  value={endpointUrl}
                  onChange={(event) => {
                    setEndpointUrl(event.target.value);
                    setEndpointTouched(true);
                  }}
                  className="font-mono text-xs"
                  placeholder="http://127.0.0.1:11434/v1"
                  required
                />
                {showEndpointHint ? (
                  <p className="text-[11px] text-destructive">
                    {t('Base URL must start with http:// or https:// (for example http://127.0.0.1:11434/v1).')}
                  </p>
                ) : !endpointUrlTrimmed ? (
                  <p className="text-[11px] text-muted-foreground">
                    {t('Required. Include the /v1 path when required by your provider.')}
                  </p>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {t('AtrisAgent probes /models on this base URL during verification.')}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="openai-api-key">
                  {authMethod === 'local_endpoint' ? t('API key (optional for local servers)') : t('API key (required)')}
                </Label>
                <div className="relative">
                  <Input
                    id="openai-api-key"
                    type={showApiKey ? 'text' : 'password'}
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder={
                      editingProfileId
                        ? t('Leave blank to keep saved key, or enter a new key')
                        : authMethod === 'local_endpoint'
                          ? t('Optional bearer token or API key')
                          : 'sk-...'
                    }
                    className="pr-10 font-mono text-xs"
                  />
                  <button
                    type="button"
                    aria-label={showApiKey ? t('Hide API key') : t('Show API key')}
                    onClick={() => setShowApiKey((current) => !current)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {t('Stored locally in your profile directory with restricted permissions (0600).')}
                </p>
              </div>

              <div className="space-y-2">
                <Label>{t('Allowed roles')}</Label>
                <div className="flex flex-wrap gap-2">
                  {ROLES.map((role) => {
                    const selected = roles.includes(role);
                    return (
                      <button
                        type="button"
                        key={role}
                        aria-pressed={selected}
                        onClick={() =>
                          setRoles((current) =>
                            current.includes(role) ? current.filter((item) => item !== role) : [...current, role],
                          )
                        }
                        className={cn(
                          'rounded-lg border px-3 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected
                            ? 'border-primary bg-primary/15 font-medium text-foreground'
                            : 'border-border bg-muted/30 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {t(role)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-border p-3">
                <div className="pr-3">
                  <div className="text-sm font-medium text-foreground">{t('Automatic scheduler selection')}</div>
                  <div className="text-xs text-muted-foreground">
                    {t('The scheduler may use this profile only for selected roles.')}
                  </div>
                </div>
                <Switch checked={schedulerAuto} onCheckedChange={setSchedulerAuto} />
              </div>
            </div>
          ) : !createdProfileId ? (
            <div className="space-y-5 py-2">
              <div className="space-y-2">
                <Label>{t('Profile name')}</Label>
                <Input
                  value={profileName}
                  onChange={(event) => setProfileName(event.target.value)}
                  placeholder={t('Personal subscription')}
                />
              </div>
              <div className="space-y-2">
                <Label>{t('Authentication method')}</Label>
                <select
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={authMethod}
                  onChange={(event) => setAuthMethod(event.target.value)}
                >
                  {selectedMethods.map((method) => (
                    <option key={method.id} value={method.id}>
                      {method.name}
                    </option>
                  ))}
                </select>
                {selectedMethods.find((method) => method.id === authMethod)?.description && (
                  <p className="text-xs text-muted-foreground">
                    {selectedMethods.find((method) => method.id === authMethod)?.description}
                  </p>
                )}
              </div>
              {runtimeType === 'opencode' && !['existing_cli', 'existing_store'].includes(authMethod) && (
                <div className="space-y-2">
                  <Label>{t('OpenCode provider ID')}</Label>
                  <Input
                    value={providerId}
                    onChange={(event) => setProviderId(event.target.value)}
                    placeholder="openai, anthropic, google, openrouter..."
                  />
                  <p className="text-[11px] text-muted-foreground">
                    {t("Use the provider ID returned by OpenCode's provider catalog. Authentication methods differ by provider.")}
                  </p>
                </div>
              )}
              {(authMethod.includes('api_key') || authMethod.includes('token') || authMethod.includes('secret')) && (
                <div className="space-y-2">
                  <Label>{t('Secret')}</Label>
                  <Input
                    type="password"
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder={t('Passed directly to the CLI; not persisted by AtrisAgent')}
                  />
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">
                    {t('This value is sent once to the official runtime process. Do not use this flow until the local service is trusted and running on your machine.')}
                  </p>
                </div>
              )}
              <div className="space-y-2">
                <Label>{t('Allowed roles')}</Label>
                <div className="flex flex-wrap gap-2">
                  {ROLES.map((role) => {
                    const selected = roles.includes(role);
                    return (
                      <button
                        type="button"
                        key={role}
                        aria-pressed={selected}
                        onClick={() =>
                          setRoles((current) =>
                            current.includes(role) ? current.filter((item) => item !== role) : [...current, role],
                          )
                        }
                        className={cn(
                          'rounded-lg border px-3 py-1.5 text-xs transition-colors',
                          selected
                            ? 'border-primary bg-primary/15 font-medium text-foreground'
                            : 'border-border bg-muted/30 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {t(role)}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center justify-between rounded-xl border border-border p-3">
                <div className="pr-3">
                  <div className="text-sm font-medium">{t('Automatic scheduler selection')}</div>
                  <div className="text-xs text-muted-foreground">
                    {t('The scheduler may use this profile only for selected roles.')}
                  </div>
                </div>
                <Switch checked={schedulerAuto} onCheckedChange={setSchedulerAuto} />
              </div>
            </div>
          ) : (
            <div className="space-y-4 py-2">
              <div className="rounded-xl border border-primary/25 bg-primary/10 p-4">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <KeyRound className="h-4 w-4 text-primary" /> {t('Official authentication started')}
                </div>
                <p className="mt-2 whitespace-pre-wrap text-xs text-muted-foreground">
                  {authFlow?.instructions || t('Follow the instructions shown by the runtime.')}
                </p>
              </div>
              {authFlow?.url && (
                <div className="rounded-xl border border-border p-3">
                  <div className="mb-2 text-xs font-medium">{t('Authorization URL')}</div>
                  <div className="flex gap-2">
                    <Input readOnly value={authFlow.url} className="font-mono text-xs" />
                    <Button variant="outline" size="icon" onClick={() => navigator.clipboard.writeText(authFlow.url!)}>
                      <Copy className="h-4 w-4" />
                    </Button>
                    <Button variant="outline" size="icon" asChild>
                      <a href={authFlow.url} target="_blank" rel="noreferrer">
                        <ExternalLink className="h-4 w-4" />
                      </a>
                    </Button>
                  </div>
                </div>
              )}
              {authFlow?.userCode && (
                <div className="rounded-xl border border-border p-3">
                  <div className="mb-2 text-xs font-medium">{t('Device code')}</div>
                  <div className="flex items-center justify-between rounded-lg bg-muted px-4 py-3 font-mono text-lg tracking-widest">
                    <span>{authFlow.userCode}</span>
                    <Button variant="ghost" size="icon" onClick={() => navigator.clipboard.writeText(authFlow.userCode!)}>
                      <Copy className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              )}
              <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-xs leading-5 text-muted-foreground">
                  {t('Verification uses the installed CLI. Antigravity checks your existing session in the background; no terminal window is opened. An expired session must be renewed through the official CLI.')}
                </p>
                {runtimeType === 'antigravity' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void restartAuthentication()}
                  >
                    {busyAction === 'restart-auth' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {t('Retry verification')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {modalFeedback && (
            <div
              role={modalFeedback.kind === 'error' ? 'alert' : 'status'}
              className={cn(
                'flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs',
                modalFeedback.kind === 'error'
                  ? 'border-destructive/35 bg-destructive/10 text-destructive'
                  : 'border-primary/30 bg-primary/10 text-foreground',
              )}
            >
              <AccountFeedback {...modalFeedback} />
              {modalFeedback.kind === 'error' && (
                <button
                  type="button"
                  aria-label={t('Dismiss error')}
                  onClick={() => setModalFeedback(null)}
                  className="ml-auto shrink-0 rounded-md p-0.5 text-destructive/80 hover:text-destructive"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="ghost" onClick={() => handleDialogOpenChange(false)}>
              {t('Close')}
            </Button>
            {isOpenAiModal ? (
              <Button
                disabled={!profileName.trim() || !endpointHasValidScheme || busyAction === 'create'}
                onClick={() => void createAndConnect()}
              >
                {busyAction === 'create' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {editingProfileId ? t('Save & verify endpoint') : t('Connect & verify')}
              </Button>
            ) : !createdProfileId ? (
              <Button
                disabled={
                  !profileName.trim()
                  || !authMethod
                  || (runtimeType === 'opencode' && !['existing_cli', 'existing_store'].includes(authMethod) && !providerId.trim())
                  || busyAction === 'create'
                }
                onClick={createAndConnect}
              >
                {busyAction === 'create' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {runtimeType === 'opencode' && authMethod === 'existing_cli' ? t('Attach CLI') : t('Create & connect')}
              </Button>
            ) : (
              <Button disabled={!authFlow || Boolean(busyAction)} onClick={checkAuth}>
                {busyAction === 'poll' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t('Check connection')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ReadinessItem({ label, ready, detail }: { label: string; ready: boolean; detail: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
      {ready ? (
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <XCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[11px] font-medium text-foreground">{label}</div>
        <div className="truncate text-[10px] text-muted-foreground" title={detail}>
          {detail}
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n();
  if (status === 'connected') {
    return (
      <Badge
        variant="outline"
        className="shrink-0 whitespace-nowrap border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
      >
        <CheckCircle2 className="mr-1 h-3 w-3" />
        {t('Connected')}
      </Badge>
    );
  }
  if (status === 'error' || status === 'rate_limited') {
    return (
      <Badge
        variant="outline"
        className="shrink-0 whitespace-nowrap border-destructive/35 bg-destructive/10 text-destructive"
      >
        <XCircle className="mr-1 h-3 w-3" />
        {t(status.replace('_', ' '))}
      </Badge>
    );
  }
  if (status.startsWith('awaiting')) {
    return (
      <Badge
        variant="outline"
        className="shrink-0 whitespace-nowrap border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      >
        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
        {t('Waiting')}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="shrink-0 whitespace-nowrap text-muted-foreground">
      {t(status.replaceAll('_', ' '))}
    </Badge>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="mt-1 truncate font-medium text-foreground" title={value}>
        {value}
      </div>
    </div>
  );
}
