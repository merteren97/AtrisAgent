import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import {
  configuredBrowserMcpServers,
  configuredChromeDevToolsCommand,
  configuredPlaywrightCommand,
  installIntegrationConnectionRoutes,
  normalizeChromeBrowserUrl,
  resolveChromeDevToolsPackage,
  resolvePlaywrightPackage,
  verifyChromeDevToolsPackage,
  verifyPlaywrightPackage,
} from './integration-connections';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-integration-'));
const chromeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-chrome-devtools-'));
const database = new Database(':memory:');
const app = express();
app.use(express.json());
installIntegrationConnectionRoutes(app, database);
const server = app.listen(0, '127.0.0.1');
try {
  await new Promise<void>(resolve => server.once('listening', resolve));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@playwright/mcp', version: '1.2.3' }));
  fs.writeFileSync(path.join(root, 'cli.js'), `
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize' ? {protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}} : {tools:[{name:'browser_navigate',inputSchema:{type:'object'}}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
});`);
  assert.throws(() => resolvePlaywrightPackage('relative/path'));
  assert.equal((await verifyPlaywrightPackage(root)).toolCount, 1);
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/integrations/playwright`;
  let response = await fetch(`${base}/verify`, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({packagePath:root}) });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).connection.version, '1.2.3');
  assert.deepEqual(configuredPlaywrightCommand(database), {command:process.execPath,args:[path.join(fs.realpathSync(root),'cli.js'),'--isolated']});
  response = await fetch(base);
  assert.equal((await response.json() as any).connection.toolCount, 1);
  response = await fetch(`${base}/verify`, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({packagePath:'invalid'}) });
  assert.equal(response.status, 400);
  response = await fetch(base);
  assert.equal((await response.json() as any).connection.version, '1.2.3', 'A failed verification must not overwrite the saved connection.');

  // Official Chrome DevTools MCP validation, modes, routes, and combined browser MCP map
  assert.equal(normalizeChromeBrowserUrl('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222');
  assert.equal(normalizeChromeBrowserUrl('http://localhost:9333'), 'http://localhost:9333');
  assert.throws(() => normalizeChromeBrowserUrl('https://127.0.0.1:9222'));
  assert.throws(() => normalizeChromeBrowserUrl('http://example.com:9222'));
  assert.throws(() => normalizeChromeBrowserUrl('http://user@127.0.0.1:9222'));
  assert.throws(() => normalizeChromeBrowserUrl('http://127.0.0.1:9222/json'));
  assert.throws(() => normalizeChromeBrowserUrl('http://127.0.0.1:99999'));
  assert.throws(() => resolveChromeDevToolsPackage('relative/chrome-devtools'));

  fs.mkdirSync(path.join(chromeRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(chromeRoot, 'package.json'), JSON.stringify({
    name: 'chrome-devtools-mcp',
    version: '1.17.0',
    bin: { 'chrome-devtools-mcp': './bin/chrome-devtools-mcp.js' },
  }));
  fs.writeFileSync(path.join(chromeRoot, 'bin', 'chrome-devtools-mcp.js'), `
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === 'initialize'
    ? {protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'chrome-devtools-fixture',version:'1.17.0'}}
    : {tools:[{name:'take_screenshot',inputSchema:{type:'object'}},{name:'click',inputSchema:{type:'object'}},{name:'list_pages',inputSchema:{type:'object'}}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
});`);

  const chromeVerified = await verifyChromeDevToolsPackage(chromeRoot);
  assert.equal(chromeVerified.version, '1.17.0');
  assert.equal(chromeVerified.toolCount, 3);
  assert.equal(chromeVerified.connectionMode, 'autoConnect');

  // Persist verified connection as auto-setup does, then exercise GET / PATCH / DELETE routes
  database.prepare('INSERT INTO integration_connections (id, config) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config')
    .run('chrome-devtools', JSON.stringify(chromeVerified));

  const chromeBase = `http://127.0.0.1:${address.port}/api/integrations/chrome-devtools`;
  response = await fetch(chromeBase);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).connection.connectionMode, 'autoConnect');
  assert.deepEqual(configuredChromeDevToolsCommand(database), {
    command: process.execPath,
    args: [path.join(fs.realpathSync(chromeRoot), 'bin', 'chrome-devtools-mcp.js'), '--autoConnect'],
  });

  // Combined browser MCP servers includes both Playwright and Chrome DevTools when both are connected
  const both = configuredBrowserMcpServers(database);
  assert(both && both.atris_playwright && both.atris_chrome_devtools);

  // PATCH switches to local debug URL mode without reinstalling
  response = await fetch(chromeBase, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionMode: 'browserUrl', browserUrl: 'http://127.0.0.1:9222/' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).connection.browserUrl, 'http://127.0.0.1:9222');
  assert.deepEqual(configuredChromeDevToolsCommand(database), {
    command: process.execPath,
    args: [path.join(fs.realpathSync(chromeRoot), 'bin', 'chrome-devtools-mcp.js'), '--browserUrl', 'http://127.0.0.1:9222'],
  });

  // Remote browserUrl is rejected and preserves the saved local URL
  response = await fetch(chromeBase, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionMode: 'browserUrl', browserUrl: 'http://192.168.1.10:9222' }),
  });
  assert.equal(response.status, 400);
  response = await fetch(chromeBase);
  assert.equal((await response.json() as any).connection.browserUrl, 'http://127.0.0.1:9222');

  // Switch back to autoConnect
  response = await fetch(chromeBase, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ connectionMode: 'autoConnect' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as any).connection.connectionMode, 'autoConnect');

  await fetch(chromeBase, { method: 'DELETE' });
  response = await fetch(chromeBase);
  assert.equal((await response.json() as any).connection, null);
  assert.equal(configuredChromeDevToolsCommand(database), undefined);

  await fetch(base, { method:'DELETE' });
  response = await fetch(base);
  assert.equal((await response.json() as any).connection, null);
  assert.equal(configuredPlaywrightCommand(database), undefined);
  assert.equal(configuredBrowserMcpServers(database), undefined);
  if (process.env.ATRIS_PLAYWRIGHT_TEST_PACKAGE) {
    const live = await verifyPlaywrightPackage(process.env.ATRIS_PLAYWRIGHT_TEST_PACKAGE);
    assert(live.toolCount > 0);
    console.log(`Live Playwright MCP ${live.version}: ${live.toolCount} tools discovered`);
  }
  console.log('Integration connection checks passed');
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
  database.close();
  fs.rmSync(root, {recursive:true,force:true});
  fs.rmSync(chromeRoot, {recursive:true,force:true});
}
