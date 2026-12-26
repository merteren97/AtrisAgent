import { useEffect, useState } from 'react';
import { Box, Braces, Check, ChevronDown, Chrome, Copy, Github, Globe, Layers3, Loader2, Plug, TerminalSquare, type LucideIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { apiRequest } from '@/lib/api-client';
import { useBrowserStore } from '@/stores/browser-store';
import { useI18n } from '@/stores/language-store';

type PlaywrightConnection = { packagePath: string; version: string; verifiedAt: string; toolCount: number; setupGuidance?:string };
type ChromeDevToolsConnectionMode = 'autoConnect' | 'browserUrl';
type ChromeDevToolsConnection = {
  packagePath: string;
  version: string;
  verifiedAt: string;
  toolCount: number;
  connectionMode: ChromeDevToolsConnectionMode;
  browserUrl?: string;
  setupGuidance?: string;
};
type GithubStatus = { status: 'not_installed' | 'connected' | 'unverified'; username?: string };
type EditorId = 'unity-mcp' | 'blender' | 'godot';
type EditorConnection = { command: string; args: string[]; verifiedAt: string; toolCount: number; serverName: string; serverVersion: string; setupGuidance?:string };
type UnityConnection = { executable:string; version:string; verifiedAt:string; setupGuidance?:string };
const isEditor = (id: string): id is EditorId => ['unity-mcp', 'blender', 'godot'].includes(id);
const UNITY_PACKAGE_URL = 'https://github.com/CoplayDev/unity-mcp.git?path=/MCPForUnity#v10.3.0';
const CHROME_REMOTE_DEBUG_URL = 'chrome://inspect/#remote-debugging';
const SETUP_DETAILS:Record<string,string> = {
  github:'Detects GitHub CLI and, on Windows, installs it if needed. Sign-in continues in your browser.',
  playwright:'Installs and verifies the Playwright MCP package in AtrisAgent’s local data folder.',
  'chrome-devtools':'Installs Chrome DevTools MCP automatically so agents can view and control your open Chrome.',
  'unity-mcp':'Installs the Unity MCP server. You will then add the Unity package to your project.',
  'unity-cli':'Finds an installed Unity Editor through Unity Hub and checks its version.',
  blender:'Installs the Blender MCP server and attempts to install its Blender add-on.',
  godot:'Installs and verifies the Godot MCP server in AtrisAgent’s local data folder.',
};
const INSTALL_GUIDES:Record<string,string> = {
  github:'https://cli.github.com/',
  playwright:'https://nodejs.org/',
  'chrome-devtools':'https://github.com/ChromeDevTools/chrome-devtools-mcp',
  godot:'https://godotengine.org/download/',
  'unity-cli':'https://unity.com/download',
  'unity-mcp':'https://docs.astral.sh/uv/getting-started/installation/',
  blender:'https://docs.astral.sh/uv/getting-started/installation/',
};

type Integration = {
  id: string;
  name: string;
  kind: string;
  description: string;
  requirement: string;
  icon: LucideIcon;
};

const INTEGRATIONS: Integration[] = [
  { id: 'github', name: 'GitHub', kind: 'Account', description: 'Work with repositories, issues and pull requests from your conversations.', requirement: 'GitHub account connection', icon: Github },
  { id: 'chrome-devtools', name: 'Chrome DevTools MCP', kind: 'Browser', description: 'Let agents view and control your open Google Chrome.', requirement: 'Google Chrome', icon: Chrome },
  { id: 'playwright', name: 'Playwright MCP', kind: 'Browser', description: 'Inspect pages and automate isolated browser workflows with Playwright.', requirement: 'Playwright MCP server and browser', icon: Globe },
  { id: 'unity-mcp', name: 'Unity MCP', kind: 'Editor', description: 'Connect to a Unity editor and work with your project and scenes.', requirement: 'Unity editor and compatible MCP integration', icon: Box },
  { id: 'unity-cli', name: 'Unity CLI', kind: 'Command line', description: 'Run Unity project tasks, tests and builds from the command line.', requirement: 'Unity editor installation', icon: TerminalSquare },
  { id: 'blender', name: 'Blender MCP', kind: 'Editor', description: 'Connect to Blender to inspect and work with scenes and objects.', requirement: 'Blender and compatible MCP integration', icon: Layers3 },
  { id: 'godot', name: 'Godot MCP', kind: 'Editor', description: 'Connect a Godot project to your agent workflows.', requirement: 'Godot and compatible MCP integration', icon: Braces },
];

import { McpConnections } from '../manual/mcp-connections';

export function IntegrationsView() {
  const { t, locale } = useI18n();
  const [connection, setConnection] = useState<PlaywrightConnection | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chromeConnection, setChromeConnection] = useState<ChromeDevToolsConnection | null>(null);
  const [chromeLoading, setChromeLoading] = useState(true);
  const [chromeBusy, setChromeBusy] = useState(false);
  const [chromeError, setChromeError] = useState<string | null>(null);
  const [chromeModeDraft, setChromeModeDraft] = useState<ChromeDevToolsConnectionMode>('autoConnect');
  const [chromeUrlDraft, setChromeUrlDraft] = useState('http://127.0.0.1:9222');
  const [chromeAdvancedOpen, setChromeAdvancedOpen] = useState(false);
  const [github, setGithub] = useState<GithubStatus | null>(null);
  const [githubBusy, setGithubBusy] = useState(false);
  const [githubMessage, setGithubMessage] = useState<string | null>(null);
  const [editors, setEditors] = useState<Partial<Record<EditorId, EditorConnection>>>({});
  const [editorLoading, setEditorLoading] = useState(true);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [unity, setUnity] = useState<UnityConnection | null>(null);
  const [unityBusy, setUnityBusy] = useState(false);
  const [unityError, setUnityError] = useState<string | null>(null);
  const [setupId, setSetupId] = useState<string | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [guidance, setGuidance] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  function openSetup(id:string, autoStart = false) {
    const saved = id === 'playwright' ? connection : id === 'chrome-devtools' ? chromeConnection : id === 'unity-cli' ? unity : isEditor(id) ? editors[id] : null;
    setSetupId(id); setSetupError(null); setGuidance(saved?.setupGuidance || null); setCopied(false);
    if (id === 'chrome-devtools') {
      setChromeModeDraft(chromeConnection?.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect');
      setChromeUrlDraft(chromeConnection?.browserUrl || 'http://127.0.0.1:9222');
      setChromeAdvancedOpen(false);
    }
    if (autoStart) {
      void autoSetup(id);
    }
  }

  async function autoSetup(targetId = setupId) {
    if (!targetId) return;
    setSetupBusy(true); setSetupError(null);
    try {
      const result = await apiRequest<{config?:unknown;guidance:string}>(`/integrations/${targetId}/auto-setup`,{method:'POST',timeoutMs:420_000});
      if (targetId === 'playwright') { setConnection(result.config as PlaywrightConnection); setError(null); }
      else if (targetId === 'chrome-devtools') {
        const next = result.config as ChromeDevToolsConnection;
        setChromeConnection(next);
        setChromeModeDraft(next.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect');
        setChromeUrlDraft(next.browserUrl || 'http://127.0.0.1:9222');
        setChromeError(null);
      }
      else if (targetId === 'unity-cli') { setUnity(result.config as UnityConnection); setUnityError(null); }
      else if (isEditor(targetId)) { setEditors(current => ({...current,[targetId]:result.config as EditorConnection})); setEditorError(null); }
      else if (targetId === 'github') await refreshGithub();
      setGuidance(result.guidance);
    } catch (cause) { setSetupError(cause instanceof Error ? cause.message : t('Setup failed.')); }
    finally { setSetupBusy(false); }
  }

  async function saveChromeMode(mode: ChromeDevToolsConnectionMode, browserUrl?: string) {
    setChromeBusy(true); setChromeError(null); setSetupError(null);
    try {
      const result = await apiRequest<{ connection: ChromeDevToolsConnection }>('/integrations/chrome-devtools', {
        method: 'PATCH',
        body: JSON.stringify({ connectionMode: mode, ...(mode === 'browserUrl' ? { browserUrl } : {}) }),
      });
      setChromeConnection(result.connection);
      setChromeModeDraft(result.connection.connectionMode);
      setChromeUrlDraft(result.connection.browserUrl || 'http://127.0.0.1:9222');
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : t('Could not update Chrome DevTools settings.');
      setChromeError(msg);
      setSetupError(msg);
    } finally {
      setChromeBusy(false);
    }
  }

  function copyChromeDebugUrl() {
    void navigator.clipboard.writeText(CHROME_REMOTE_DEBUG_URL).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {
      setChromeError(t('Could not copy chrome://inspect/#remote-debugging.'));
    });
  }

  async function refreshGithub() {
    setGithubBusy(true); setGithubMessage(null);
    try { setGithub(await apiRequest<GithubStatus>('/integrations/github')); }
    catch (cause) { setGithub(null); setGithubMessage(cause instanceof Error ? cause.message : t('Could not check GitHub.')); }
    finally { setGithubBusy(false); }
  }

  async function startGithubLogin() {
    setGithubBusy(true); setGithubMessage(null);
    try {
      await apiRequest('/integrations/github/login', { method:'POST' });
      setGithubMessage(t('Complete sign-in in the opened terminal and browser, then select Check connection.'));
    } catch (cause) { setGithubMessage(cause instanceof Error ? cause.message : t('Could not start sign-in.')); }
    finally { setGithubBusy(false); }
  }

  useEffect(() => {
    let active = true;
    apiRequest<{ connection: PlaywrightConnection | null }>('/integrations/playwright')
      .then(result => { if (active) setConnection(result.connection); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : t('Could not load the connection.')); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    apiRequest<{ connection: ChromeDevToolsConnection | null }>('/integrations/chrome-devtools')
      .then(result => {
        if (!active) return;
        setChromeConnection(result.connection);
        if (result.connection) {
          setChromeModeDraft(result.connection.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect');
          setChromeUrlDraft(result.connection.browserUrl || 'http://127.0.0.1:9222');
        }
      })
      .catch(cause => { if (active) setChromeError(cause instanceof Error ? cause.message : t('Could not load the connection.')); })
      .finally(() => { if (active) setChromeLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => { void refreshGithub(); }, []);
  useEffect(() => {
    let active = true;
    apiRequest<{connection:UnityConnection | null}>('/integrations/unity-cli').then(result => { if (active) setUnity(result.connection); }).catch(cause => { if (active) setUnityError(cause instanceof Error ? cause.message : t('Could not load Unity CLI.')); });
    return () => { active = false; };
  }, []);

  async function removeUnity() {
    setUnityBusy(true); setUnityError(null);
    try { await apiRequest('/integrations/unity-cli',{method:'DELETE'}); setUnity(null); }
    catch (cause) { setUnityError(cause instanceof Error ? cause.message : t('Could not remove Unity CLI.')); }
    finally { setUnityBusy(false); }
  }
  useEffect(() => {
    let active = true;
    apiRequest<{ connections: Partial<Record<EditorId, EditorConnection>> }>('/integrations/editors')
      .then(result => { if (active) setEditors(result.connections); })
      .catch(cause => { if (active) setEditorError(cause instanceof Error ? cause.message : t('Could not load editor connections.')); })
      .finally(() => { if (active) setEditorLoading(false); });
    return () => { active = false; };
  }, []);

  async function removeEditor(id: EditorId) {
    setEditorBusy(true); setEditorError(null);
    try { await apiRequest(`/integrations/editors/${id}`, {method:'DELETE'}); setEditors(current => { const next = {...current}; delete next[id]; return next; }); }
    catch (cause) { setEditorError(cause instanceof Error ? cause.message : t('Could not remove the connection.')); }
    finally { setEditorBusy(false); }
  }

  async function disconnect() {
    setBusy(true); setError(null);
    try { await apiRequest('/integrations/playwright', { method: 'DELETE' }); setConnection(null); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('Could not remove the connection.')); }
    finally { setBusy(false); }
  }

  async function disconnectChrome() {
    setChromeBusy(true); setChromeError(null);
    try { await apiRequest('/integrations/chrome-devtools', { method: 'DELETE' }); setChromeConnection(null); }
    catch (cause) { setChromeError(cause instanceof Error ? cause.message : t('Could not remove the connection.')); }
    finally { setChromeBusy(false); }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-5 py-7 sm:px-8">
        <header className="border-b border-border pb-6">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground"><Plug className="h-3.5 w-3.5" />{t('Workspace tools')}</div>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight">{t('Integrations')}</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">{t('Connect accounts and development tools for use across your AtrisAgent conversations.')}</p>
        </header>

        <div role="status" className="mt-6 rounded-xl border border-border bg-muted/30 px-4 py-3">
          <p className="text-sm font-medium">{t('Automatic setup')}</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{t('Install and manage integration components with guided setup.')}</p>
        </div>

        <McpConnections />
        <section aria-labelledby="integration-catalog" className="mt-7">
          <div className="mb-4 flex items-baseline justify-between gap-4">
            <div><h2 id="integration-catalog" className="text-sm font-semibold">{t('Integration catalog')}</h2><p className="mt-1 text-xs text-muted-foreground">{t('Accounts, editors and tools for your workflow.')}</p></div>
            <span className="text-xs tabular-nums text-muted-foreground">{t('{count} integrations', { count: INTEGRATIONS.length })}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {INTEGRATIONS.map(({ id, name, kind, description, requirement, icon: Icon }) => (
              <article key={id} className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-4">
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground"><Icon className="h-5 w-5" aria-hidden="true" /></span>
                  <div className="min-w-0 flex-1"><h3 className="text-sm font-semibold">{name}</h3><p className="mt-0.5 text-xs text-muted-foreground">{t(kind)}</p></div>
                  <Badge variant="secondary" className="shrink-0">
                    {id === 'playwright'
                      ? (loading ? t('Checking') : connection ? t('Verified') : t('Setup available'))
                      : id === 'chrome-devtools'
                        ? (chromeLoading ? t('Checking') : chromeConnection ? t('Verified') : t('Setup available'))
                        : id === 'github'
                          ? (githubBusy ? t('Checking') : !github ? t('Unavailable') : github.status === 'connected' ? t('Verified') : github.status === 'not_installed' ? t('CLI needed') : t('Not verified'))
                          : isEditor(id)
                            ? (editorLoading ? t('Checking') : editors[id] ? t('Server verified') : t('Setup available'))
                            : (unity ? t('Verified') : t('Setup available'))}
                  </Badge>
                </div>
                <p className="mt-4 min-h-10 text-sm leading-5 text-muted-foreground">{t(description)}</p>
                <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">{t('Requires: {requirement}', { requirement: t(requirement) })}</p>
                {id === 'github' && <div className="mt-3 space-y-3">
                  {github?.status === 'connected' && <p className="text-xs text-muted-foreground">{t('GitHub CLI account: {username}', { username: github.username || '' })}</p>}
                  {github?.status === 'not_installed' && <p className="text-xs leading-5 text-muted-foreground">{t('Set up GitHub CLI to connect an account.')}</p>}
                  {github?.status === 'unverified' && <p className="text-xs leading-5 text-muted-foreground">{t('Sign in, or check your internet connection and existing GitHub CLI session.')}</p>}
                  {githubMessage && <p role="status" className="text-xs leading-5 text-muted-foreground">{githubMessage}</p>}
                  <div className="flex flex-wrap gap-2">{github?.status === 'not_installed' ? <Button size="sm" variant="outline" onClick={() => openSetup('github')}>{t('Set up')}</Button> : github?.status !== 'connected' && <Button size="sm" variant="outline" disabled={githubBusy || !github} onClick={() => void startGithubLogin()}>{t('Sign in with GitHub CLI')}</Button>}<Button size="sm" variant="ghost" disabled={githubBusy} onClick={() => void refreshGithub()}>{t('Check connection')}</Button></div>
                </div>}
                {id === 'chrome-devtools' && <div className="mt-3 space-y-3">
                  {chromeConnection && (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {t('Version {version} · {count} tools discovered', { version: chromeConnection.version, count: chromeConnection.toolCount })}
                      <br />
                      {t('Last verified: {date}', { date: new Date(chromeConnection.verifiedAt).toLocaleString(locale) })}
                    </p>
                  )}
                  {chromeError && <p role="alert" className="text-xs text-destructive">{chromeError}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={chromeLoading || chromeBusy}
                      onClick={() => openSetup('chrome-devtools', !chromeConnection)}
                    >
                      {chromeConnection ? t('Settings') : t('Set up')}
                    </Button>
                    {chromeConnection && (
                      <Button size="sm" variant="ghost" disabled={chromeBusy} onClick={() => void disconnectChrome()}>
                        {t('Remove')}
                      </Button>
                    )}
                  </div>
                </div>}
                {id === 'playwright' && <div className="mt-3 space-y-3">
                  {connection && <p className="text-xs leading-5 text-muted-foreground">{t('Version {version} · {count} tools discovered', { version: connection.version, count: connection.toolCount })}<br />{t('Last verified: {date}', { date: new Date(connection.verifiedAt).toLocaleString(locale) })}</p>}
                  {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
                  <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={loading || busy} onClick={() => openSetup('playwright')}>{connection ? t('Set up again') : t('Set up')}</Button>{connection && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void disconnect()}>{t('Remove')}</Button>}</div>
                </div>}
                {isEditor(id) && <div className="mt-3 space-y-3">
                  {editors[id] && <p className="break-all text-xs leading-5 text-muted-foreground">{t('{server} {version} · {count} tools discovered', { server: editors[id]?.serverName || '', version: editors[id]?.serverVersion || '', count: editors[id]?.toolCount || 0 })}<br />{t('Server verified; editor connection not yet checked.')}</p>}
                  {editorError && <p role="alert" className="text-xs text-destructive">{editorError}</p>}
                  <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={editorLoading || editorBusy} onClick={() => openSetup(id)}>{editors[id] ? t('Set up again') : t('Set up')}</Button>{editors[id] && <Button size="sm" variant="ghost" disabled={editorBusy} onClick={() => void removeEditor(id)}>{t('Remove')}</Button>}</div>
                </div>}
                {id === 'unity-cli' && <div className="mt-3 space-y-3">
                  {unity && <p className="text-xs leading-5 text-muted-foreground">{t('Unity {version} detected', { version: unity.version })}</p>}
                  {unityError && <p role="alert" className="text-xs text-destructive">{unityError}</p>}
                  <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" disabled={unityBusy} onClick={() => openSetup('unity-cli')}>{unity ? t('Detect again') : t('Set up')}</Button>{unity && <Button size="sm" variant="ghost" disabled={unityBusy} onClick={() => void removeUnity()}>{t('Remove')}</Button>}</div>
                </div>}
              </article>
            ))}
          </div>
        </section>
        <Dialog open={setupId !== null} onOpenChange={value => { if (!value && !setupBusy) setSetupId(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {setupId === 'chrome-devtools' && chromeConnection
                  ? t('Chrome DevTools MCP')
                  : t('Set up {name}', { name: INTEGRATIONS.find(item => item.id === setupId)?.name || '' })}
              </DialogTitle>
              <DialogDescription>
                {setupId === 'chrome-devtools'
                  ? t('Automatic setup — connects to your open Google Chrome when you click Allow.')
                  : t('AtrisAgent will find the required tools and install the integration components when needed.')}
              </DialogDescription>
            </DialogHeader>
            {setupId !== 'chrome-devtools' && !guidance && setupId && <p className="text-sm leading-6 text-muted-foreground">{t(SETUP_DETAILS[setupId])}</p>}
            {!guidance && (setupId==='playwright' || setupId==='godot') &&
              <p className="text-sm leading-6 text-muted-foreground">{t('On Windows, setup installs missing Node.js LTS and npm through WinGet. Windows may request permission.')}</p>}
            {setupBusy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('Preparing and verifying the integration…')}</p>}
            {setupId !== 'chrome-devtools' && guidance && <p role="status" className="rounded-lg border border-border bg-muted/30 px-3 py-3 text-sm leading-6">{t(guidance)}</p>}
            {setupId === 'chrome-devtools' && !setupBusy && (chromeConnection || guidance) && (
              <div className="space-y-3">
                <div role="status" className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3.5 text-sm">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <Check className="h-4 w-4 text-emerald-500" />
                    {t('Ready to use')}
                  </div>
                  <ol className="list-decimal space-y-1.5 pl-4 text-xs leading-5 text-muted-foreground">
                    <li>
                      {t('Open Chrome’s remote debugging page once and turn it on.')}
                      <div className="mt-1.5 flex items-center gap-2">
                        <code className="rounded bg-background/80 px-2 py-1 font-mono text-[11px] text-foreground border border-border">
                          {CHROME_REMOTE_DEBUG_URL}
                        </code>
                        <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={copyChromeDebugUrl}>
                          {copied ? <Check className="mr-1 h-3 w-3 text-emerald-500" /> : <Copy className="mr-1 h-3 w-3" />}
                          {copied ? t('Copied') : t('Copy')}
                        </Button>
                      </div>
                    </li>
                    <li>{t('Click Allow in Chrome when an agent asks to connect.')}</li>
                  </ol>
                </div>

                {chromeConnection && (
                  <div className="rounded-lg border border-border">
                    <button
                      type="button"
                      aria-expanded={chromeAdvancedOpen}
                      onClick={() => setChromeAdvancedOpen((open) => !open)}
                      className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      <span>{t('Advanced')}</span>
                      <ChevronDown className={`h-3.5 w-3.5 transition-transform ${chromeAdvancedOpen ? 'rotate-180' : ''}`} />
                    </button>
                    {chromeAdvancedOpen && (
                      <div className="space-y-2.5 border-t border-border p-3">
                        <p className="text-xs font-medium text-foreground">{t('Chrome connection mode')}</p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <button
                            type="button"
                            aria-pressed={chromeModeDraft === 'autoConnect'}
                            onClick={() => {
                              setChromeModeDraft('autoConnect');
                              void saveChromeMode('autoConnect');
                            }}
                            className={`rounded-lg border p-2.5 text-left text-xs transition-colors ${chromeModeDraft === 'autoConnect' ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/40'}`}
                          >
                            <div className="font-semibold text-foreground">{t('Auto-connect (Recommended)')}</div>
                            <div className="mt-1 text-[11px] text-muted-foreground">{t('Attaches to your running Chrome after you click Allow.')}</div>
                          </button>
                          <button
                            type="button"
                            aria-pressed={chromeModeDraft === 'browserUrl'}
                            onClick={() => setChromeModeDraft('browserUrl')}
                            className={`rounded-lg border p-2.5 text-left text-xs transition-colors ${chromeModeDraft === 'browserUrl' ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/40'}`}
                          >
                            <div className="font-semibold text-foreground">{t('Local debug URL')}</div>
                            <div className="mt-1 text-[11px] text-muted-foreground">{t('Connect to a Chrome launched with --remote-debugging-port.')}</div>
                          </button>
                        </div>
                        {chromeModeDraft === 'browserUrl' && (
                          <div className="flex items-center gap-2 pt-1">
                            <Input
                              value={chromeUrlDraft}
                              onChange={(e) => setChromeUrlDraft(e.target.value)}
                              placeholder="http://127.0.0.1:9222"
                              aria-label={t('Chrome remote debugging URL')}
                              className="h-8 font-mono text-xs"
                            />
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={chromeBusy}
                              onClick={() => void saveChromeMode('browserUrl', chromeUrlDraft)}
                            >
                              {t('Save')}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {guidance && setupId === 'unity-mcp' && <Button variant="outline" size="sm" onClick={() => { void navigator.clipboard.writeText(UNITY_PACKAGE_URL).then(() => setCopied(true)).catch(() => setSetupError(t('Could not copy the package URL. Select it from the instructions above.'))); }}>{copied ? t('Copied') : t('Copy Unity package URL')}</Button>}
            {setupError && <p role="alert" className="text-sm text-destructive">{setupError}</p>}
            {setupError && setupId && INSTALL_GUIDES[setupId] && <Button variant="ghost" size="sm" onClick={() => useBrowserStore.getState().open(setupError.includes('Node.js') ? 'https://nodejs.org/' : INSTALL_GUIDES[setupId])}>{t('Open installation guide')}</Button>}
            <DialogFooter>
              <Button variant="outline" disabled={setupBusy} onClick={() => setSetupId(null)}>
                {guidance || (setupId === 'chrome-devtools' && chromeConnection) ? t('Done') : t('Cancel')}
              </Button>
              {(guidance || (setupId === 'chrome-devtools' && chromeConnection)) && setupId !== 'github' && (
                <Button variant="outline" disabled={setupBusy} onClick={() => { setGuidance(null); void autoSetup(); }}>
                  {t('Check setup again')}
                </Button>
              )}
              {!guidance && !(setupId === 'chrome-devtools' && chromeConnection) && (
                <Button disabled={setupBusy} onClick={() => void autoSetup()}>
                  {setupBusy ? t('Setting up…') : setupError ? t('Retry') : t('Start setup')}
                </Button>
              )}
              {guidance && setupId === 'github' && (
                <Button disabled={githubBusy} onClick={() => { setSetupId(null); void startGithubLogin(); }}>
                  {t('Continue to sign in')}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
