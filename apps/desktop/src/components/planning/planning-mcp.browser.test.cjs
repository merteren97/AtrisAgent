// Run with Node from the checkout. Both the conversation and MCP APIs are fixtures.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/mcp-shared-check');

async function run() {
  fs.mkdirSync(output, { recursive: true });
  const { createServer } = await import('vite');
  const vite = await createServer({ root, server: { host: '127.0.0.1', port: 15272, strictPort: false, hmr: false, watch: null } });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error => { await vite.close(); throw error; });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 760 }, permissions: ['local-network-access'] });
    page.setDefaultTimeout(25000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', event => { if (event.type() === 'error') errors.push(event.text()); });
    const link = (id, title, planId, workspaceId = 'fixture') => ({
      id, title, rootId: 'root', kind: 'planning', workspaceId, planId,
      mode: 'remote', client: 'Gemini Web', status: 'ready', connected: true, access: 'edit',
    });
    const links = [
      { ...link('root', 'Mobile redesign'), kind: 'manual' },
      link('research', 'Research', 'alpha'),
      link('review', 'Review', 'alpha'),
      link('next', 'Next plan', 'beta'),
      link('wrong', 'Other project', 'alpha', 'another-project'),
    ];
    let createInput;
    const data = {
      status: 'ready', connected: true, client: 'Gemini Web', access: 'edit',
      url: 'https://example.trycloudflare.com/mcp', jobs: [],
      messages: [
        { seq: 1, author: 'user', body: 'Check the release plan for missing milestones.', sent: Date.now() - 60000, delivered: 1 },
        { seq: 2, author: 'agent', body: 'The rollout still needs a rollback checkpoint. Shall I add it to the board?', sent: Date.now(), delivered: 0 },
      ],
    };
    await page.route(origin + '/planning-preview', route => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html><head><link rel="stylesheet" href="/src/styles/globals.css"></head><body><main class="h-screen bg-muted p-2" id="fixture"></main></body></html>' }));
    await page.route(origin + '/api/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/mcp/connections') {
        if (request.method() === 'POST') {
          const body = request.postDataJSON();
          createInput = body;
          const created = link('added', body.title, body.planId, body.workspaceId);
          links.push(created);
          return route.fulfill({ json: created });
        }
        return route.fulfill({ json: links });
      }
      if (url.pathname.endsWith('/mcp')) return route.fulfill({ json: data });
      return route.fulfill({ json: [] });
    });
    await page.goto(origin + '/planning-preview', { waitUntil: 'domcontentloaded' });
    await page.evaluate(async origin => {
      const { default: React } = await import('/node_modules/.vite/deps/react.js');
      const client = await import('/node_modules/.vite/deps/react-dom_client.js');
      const { PlanningChat } = await import('/src/components/planning/planning-chat.tsx');
      const { configureApiRuntime } = await import('/src/lib/api-client.ts');
      configureApiRuntime({ origin });
      const root = (client.default || client).createRoot(document.getElementById('fixture'));
      window.mount = planId => root.render(React.createElement(PlanningChat, {
        workspaceId: 'fixture', planId, onDocumentChange() {}, onClose() {}, onExpand() {},
      }));
      window.mount('alpha');
    }, origin);
    const button = name => page.getByRole('button', { name, exact: true });
    const selected = name => page.getByRole('tab', { name, selected: true }).waitFor();
    const fits = async () => {
      const overflow = await page.evaluate(() => [document.documentElement,
        ...document.querySelectorAll('aside,section,form,fieldset,header,article,[role="dialog"]')]
        .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.tagName));
      assert.deepEqual(overflow, []);
    };
    await selected(/Research/);
    assert.equal(await page.getByRole('tab').count(), 2);
    await page.getByRole('tab', { name: /Research/ }).press('ArrowRight');
    await selected(/Review/);
    await page.getByText(/rollback checkpoint/).waitFor();
    await fits();
    await button('Close Review').click();
    await selected(/Research/);
    await page.evaluate(() => window.mount('beta'));
    await selected(/Next plan/);
    assert.equal(await page.getByRole('tab').count(), 1);
    await page.evaluate(() => window.mount('alpha'));
    await button('Reopen closed chat').click();
    await page.getByRole('menuitem', { name: 'Review' }).click();
    await selected(/Review/);
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.setViewportSize({ width: 780, height: 1024 });
    await button('New planning chat').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('External MCP', { exact: true }).click();
    await dialog.getByRole('radio', { name: 'External MCP', checked: true }).waitFor();
    assert.equal(await dialog.getByText('Open Accounts').count(), 0);
    await dialog.getByLabel('Session name').fill('Release planning');
    const existing = dialog.getByLabel('Open existing chat');
    assert.equal(await existing.locator('option[value="next"]').count(),0);
    await existing.selectOption('root');
    await page.getByText('Original permissions apply.',{exact:false}).waitFor();
    await page.keyboard.press('Escape');
    await dialog.getByRole('combobox',{name:/^Connection/}).selectOption('root');
    await dialog.getByRole('button', { name: 'Use connection' }).waitFor();
    await dialog.getByRole('heading', { name: 'New planning chat' }).click();
    await page.evaluate(() => document.fonts.ready);
    await fits();
    await dialog.getByRole('button', { name: 'Use connection' }).scrollIntoViewIfNeeded();
    assert(await dialog.getByRole('button', { name: 'Use connection' }).evaluate(node => node.getBoundingClientRect().bottom <= node.closest('[role=dialog]').getBoundingClientRect().bottom));
    await page.screenshot({ path: path.join(output, 'planning.png'), animations: 'disabled' });
    await dialog.getByRole('button', { name: 'Use connection' }).click();
    await selected(/Release planning/);
    assert.equal(createInput.workspaceId, 'fixture');
    assert.equal(createInput.kind, 'planning');
    assert.equal(createInput.planId, 'alpha');
    assert.equal(createInput.access, 'read');
    assert.equal(createInput.rootId, 'root');
    await dialog.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 350, height: 630 });
    await fits();
    assert.deepEqual(errors, []);
    console.log('PASS Planning MCP provider, arrow navigation, close/reopen, plan isolation and layout');
  } finally {
    await browser.close();
    await vite.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
