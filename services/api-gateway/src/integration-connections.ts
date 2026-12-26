import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { Application } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface PlaywrightConnection {
  packagePath: string;
  version: string;
  verifiedAt: string;
  toolCount: number;
}

export type ChromeDevToolsConnectionMode = 'autoConnect' | 'browserUrl';

export interface ChromeDevToolsConnection {
  packagePath: string;
  version: string;
  verifiedAt: string;
  toolCount: number;
  connectionMode: ChromeDevToolsConnectionMode;
  browserUrl?: string;
  setupGuidance?: string;
}

const DEFAULT_CHROME_DEVTOOLS_ENTRY = path.join('out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');

/** Allow only local loopback HTTP URLs for Chrome remote debugging endpoints. */
export function normalizeChromeBrowserUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 256) {
    throw new Error('Enter a local Chrome remote debugging URL such as http://127.0.0.1:9222.');
  }
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new Error('Enter a valid local Chrome remote debugging URL such as http://127.0.0.1:9222.');
  }
  if (
    parsed.protocol !== 'http:'
    || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    || parsed.username
    || parsed.password
    || (parsed.pathname && parsed.pathname !== '/')
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('Chrome remote debugging URL must use http://127.0.0.1:<port> or http://localhost:<port>.');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Chrome remote debugging URL must include a valid local port (1024–65535).');
  }
  return `http://${parsed.hostname}:${port}`;
}

export function chromeDevToolsArgs(
  entry: string,
  connectionMode: ChromeDevToolsConnectionMode = 'autoConnect',
  browserUrl?: string,
): string[] {
  if (connectionMode === 'browserUrl') {
    return [entry, '--browserUrl', normalizeChromeBrowserUrl(browserUrl)];
  }
  return [entry, '--autoConnect'];
}

/** Validate a user-selected local package. No package is installed or downloaded here. */
export function resolvePlaywrightPackage(input: unknown): { directory: string; entry: string; version: string } {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.length > 4096) throw new Error('Select an absolute path to the installed @playwright/mcp package directory.');
  let directory: string;
  let manifest: { name?: unknown; version?: unknown };
  try {
    directory = fs.realpathSync(input);
    if (!fs.statSync(directory).isDirectory()) throw new Error();
    manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  } catch {
    throw new Error('The selected directory could not be read as an installed package.');
  }
  if (manifest.name !== '@playwright/mcp' || typeof manifest.version !== 'string' || !manifest.version.trim()) throw new Error('The selected directory is not an installed @playwright/mcp package.');
  const entry = path.join(directory, 'cli.js');
  if (!fs.existsSync(entry) || !fs.statSync(entry).isFile() || fs.realpathSync(entry) !== entry) throw new Error('The Playwright MCP package is missing its local cli.js entry.');
  return { directory, entry, version: manifest.version };
}

/** Validate an installed local chrome-devtools-mcp package without installing anything. */
export function resolveChromeDevToolsPackage(input: unknown): { directory: string; entry: string; version: string } {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.length > 4096) {
    throw new Error('Select an absolute path to the installed chrome-devtools-mcp package directory.');
  }
  let directory: string;
  let manifest: { name?: unknown; version?: unknown; bin?: unknown };
  try {
    directory = fs.realpathSync(input);
    if (!fs.statSync(directory).isDirectory()) throw new Error();
    manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  } catch {
    throw new Error('The selected directory could not be read as an installed package.');
  }
  if (manifest.name !== 'chrome-devtools-mcp' || typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error('The selected directory is not an installed chrome-devtools-mcp package.');
  }
  let binRelative = DEFAULT_CHROME_DEVTOOLS_ENTRY;
  if (typeof manifest.bin === 'string' && manifest.bin.trim()) {
    binRelative = manifest.bin.trim();
  } else if (manifest.bin && typeof manifest.bin === 'object' && !Array.isArray(manifest.bin)) {
    const binRecord = manifest.bin as Record<string, unknown>;
    if (typeof binRecord['chrome-devtools-mcp'] === 'string' && binRecord['chrome-devtools-mcp'].trim()) {
      binRelative = binRecord['chrome-devtools-mcp'].trim();
    }
  }
  const entry = path.resolve(directory, binRelative);
  const rel = path.relative(directory, entry);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(entry) || !fs.statSync(entry).isFile() || fs.realpathSync(entry) !== entry) {
    throw new Error('The Chrome DevTools MCP package is missing its local server entry.');
  }
  return { directory, entry, version: manifest.version };
}

export async function verifyPlaywrightPackage(input: unknown): Promise<PlaywrightConnection> {
  const pkg = resolvePlaywrightPackage(input);
  const client = new Client({ name: 'atris-agent-integration-check', version: '0.2.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args: [pkg.entry, '--isolated'], cwd: pkg.directory, stderr: 'ignore', maxBufferSize: 2 * 1024 * 1024 });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const result = await client.listTools(undefined, { timeout: 10_000 });
    if (!result.tools.some(tool => tool.name === 'browser_navigate')) throw new Error('The server did not expose the expected Playwright browser tools.');
    return { packagePath: pkg.directory, version: pkg.version, verifiedAt: new Date().toISOString(), toolCount: result.tools.length };
  } finally {
    await transport.close();
  }
}

export async function verifyChromeDevToolsPackage(
  input: unknown,
  options: { connectionMode?: unknown; browserUrl?: unknown } = {},
): Promise<ChromeDevToolsConnection> {
  const pkg = resolveChromeDevToolsPackage(input);
  const connectionMode: ChromeDevToolsConnectionMode = options.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect';
  const browserUrl = connectionMode === 'browserUrl' ? normalizeChromeBrowserUrl(options.browserUrl) : undefined;
  const args = chromeDevToolsArgs(pkg.entry, connectionMode, browserUrl);
  const client = new Client({ name: 'atris-agent-integration-check', version: '0.2.0' }, { capabilities: {} });
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd: pkg.directory, stderr: 'ignore', maxBufferSize: 2 * 1024 * 1024 });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const result = await client.listTools(undefined, { timeout: 10_000 });
    const names = new Set(result.tools.map(tool => tool.name));
    if (!names.has('take_screenshot') && !names.has('click') && !names.has('navigate_page')) {
      throw new Error('The server did not expose the expected Chrome DevTools browser tools.');
    }
    return {
      packagePath: pkg.directory,
      version: pkg.version,
      verifiedAt: new Date().toISOString(),
      toolCount: result.tools.length,
      connectionMode,
      ...(browserUrl ? { browserUrl } : {}),
    };
  } finally {
    await transport.close();
  }
}

/** Resolve at launch time so removed or replaced installations do not become stale CLI config. */
export function configuredPlaywrightCommand(sqlite: Database.Database): { command:string; args:string[] } | undefined {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'integration_connections'").get()) return undefined;
  const row = sqlite.prepare('SELECT config FROM integration_connections WHERE id = ?').get('playwright') as {config:string} | undefined;
  if (!row) return undefined;
  let config: PlaywrightConnection;
  try { config = JSON.parse(row.config); } catch { throw new Error('Saved Playwright MCP configuration is invalid. Verify it again in Integrations.'); }
  const pkg = resolvePlaywrightPackage(config.packagePath);
  if (pkg.version !== config.version) throw new Error('Playwright MCP changed since verification. Verify it again in Integrations.');
  return { command: process.execPath, args: [pkg.entry, '--isolated'] };
}

export function configuredChromeDevToolsCommand(sqlite: Database.Database): { command: string; args: string[] } | undefined {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'integration_connections'").get()) return undefined;
  const row = sqlite.prepare('SELECT config FROM integration_connections WHERE id = ?').get('chrome-devtools') as { config: string } | undefined;
  if (!row) return undefined;
  let config: ChromeDevToolsConnection;
  try { config = JSON.parse(row.config); } catch { throw new Error('Saved Chrome DevTools MCP configuration is invalid. Verify it again in Integrations.'); }
  const pkg = resolveChromeDevToolsPackage(config.packagePath);
  if (pkg.version !== config.version) throw new Error('Chrome DevTools MCP changed since verification. Verify it again in Integrations.');
  const mode: ChromeDevToolsConnectionMode = config.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect';
  return { command: process.execPath, args: chromeDevToolsArgs(pkg.entry, mode, config.browserUrl) };
}

export function configuredBrowserMcpServers(sqlite: Database.Database): Record<string, { command: string; args: string[] }> | undefined {
  const servers: Record<string, { command: string; args: string[] }> = {};
  const playwright = configuredPlaywrightCommand(sqlite);
  if (playwright) servers.atris_playwright = playwright;
  const chromeDevTools = configuredChromeDevToolsCommand(sqlite);
  if (chromeDevTools) servers.atris_chrome_devtools = chromeDevTools;
  return Object.keys(servers).length ? servers : undefined;
}

export function installIntegrationConnectionRoutes(app: Application, sqlite: Database.Database): void {
  sqlite.exec('CREATE TABLE IF NOT EXISTS integration_connections (id TEXT PRIMARY KEY, config TEXT NOT NULL)');
  app.get('/api/integrations/playwright', (_req, res) => {
    const row = sqlite.prepare('SELECT config FROM integration_connections WHERE id = ?').get('playwright') as { config: string } | undefined;
    res.json({ connection: row ? JSON.parse(row.config) : null });
  });
  app.post('/api/integrations/playwright/verify', async (req, res) => {
    try {
      const connection = await verifyPlaywrightPackage(req.body?.packagePath);
      sqlite.prepare('INSERT INTO integration_connections (id, config) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config').run('playwright', JSON.stringify(connection));
      res.json({ connection });
    } catch (error) {
      const message = error instanceof Error && (error.message.startsWith('Select ') || error.message.startsWith('The selected ') || error.message.startsWith('The Playwright ') || error.message.startsWith('The server ')) ? error.message : 'Could not connect to the selected Playwright MCP server. Check the installation and try again.';
      res.status(400).json({ error: message });
    }
  });
  app.delete('/api/integrations/playwright', (_req, res) => {
    sqlite.prepare('DELETE FROM integration_connections WHERE id = ?').run('playwright');
    res.json({ ok: true });
  });

  app.get('/api/integrations/chrome-devtools', (_req, res) => {
    const row = sqlite.prepare('SELECT config FROM integration_connections WHERE id = ?').get('chrome-devtools') as { config: string } | undefined;
    res.json({ connection: row ? JSON.parse(row.config) : null });
  });
  app.post('/api/integrations/chrome-devtools/verify', async (req, res) => {
    try {
      const connection = await verifyChromeDevToolsPackage(req.body?.packagePath, {
        connectionMode: req.body?.connectionMode,
        browserUrl: req.body?.browserUrl,
      });
      sqlite.prepare('INSERT INTO integration_connections (id, config) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config').run('chrome-devtools', JSON.stringify(connection));
      res.json({ connection });
    } catch (error) {
      const message = error instanceof Error && /^(Select |Enter |Chrome remote |The selected |The Chrome DevTools |The server )/.test(error.message)
        ? error.message
        : 'Could not connect to the selected Chrome DevTools MCP server. Check the installation and try again.';
      res.status(400).json({ error: message });
    }
  });
  app.patch('/api/integrations/chrome-devtools', (req, res) => {
    const row = sqlite.prepare('SELECT config FROM integration_connections WHERE id = ?').get('chrome-devtools') as { config: string } | undefined;
    if (!row) return res.status(404).json({ error: 'Chrome DevTools MCP is not set up yet.' });
    try {
      const current = JSON.parse(row.config) as ChromeDevToolsConnection;
      const connectionMode: ChromeDevToolsConnectionMode = req.body?.connectionMode === 'browserUrl' ? 'browserUrl' : 'autoConnect';
      const browserUrl = connectionMode === 'browserUrl' ? normalizeChromeBrowserUrl(req.body?.browserUrl) : undefined;
      const next: ChromeDevToolsConnection = {
        ...current,
        connectionMode,
        ...(browserUrl ? { browserUrl } : {}),
      };
      if (!browserUrl) delete next.browserUrl;
      sqlite.prepare('UPDATE integration_connections SET config = ? WHERE id = ?').run(JSON.stringify(next), 'chrome-devtools');
      return res.json({ connection: next });
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid Chrome DevTools MCP settings.' });
    }
  });
  app.delete('/api/integrations/chrome-devtools', (_req, res) => {
    sqlite.prepare('DELETE FROM integration_connections WHERE id = ?').run('chrome-devtools');
    res.json({ ok: true });
  });
}
