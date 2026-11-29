import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const front = new URL(process.env.PLANNING_E2E_DESKTOP || 'http://127.0.0.1:5173');
const api = new URL(process.env.PLANNING_E2E_GATEWAY || 'http://127.0.0.1:39121');
assert.equal(front.hostname, '127.0.0.1');
assert.equal(api.hostname, '127.0.0.1');
const fixture = process.env.PLANNING_E2E_FIXTURE;
const output = process.env.PLANNING_E2E_OUTPUT;
const password = process.env.PLANNING_E2E_PASSWORD;
assert(fixture && output && password, 'Run with the disposable Planning test fixture.');
await mkdir(output, { recursive: true });
const ownerEmail = 'planning-owner@example.test';
const guestEmail = 'planning-guest@example.test';
const title = 'Launch readiness';

async function request(relative, token, init = {}, status = 200) {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  const response = await fetch(new URL('/api' + relative, api), { ...init, headers, signal: AbortSignal.timeout(30_000) });
  if (response.status !== status) throw new Error(relative + ' returned ' + response.status + ': ' + (await response.text()).slice(0, 300));
  return response;
}

const json = (body, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const apiLogin = async email => (await (await request('/auth/login', null, json({ email, password, remember: false }))).json()).token;
const browser = await chromium.launch({ headless: true, ...(process.env.PLANNING_E2E_BROWSER ? { channel: process.env.PLANNING_E2E_BROWSER } : {}) });
const opened = [];

async function browserPage(email, workspaceId) {
  const context = await browser.newContext({ viewport: { width: 1460, height: 960 }, colorScheme: 'dark' });
  await context.addInitScript(id => localStorage.setItem('atris-workspace-navigation', JSON.stringify({
    state: { activeWorkspaceId: id }, version: 3,
  })), workspaceId);
  const page = await context.newPage();
  opened.push(page);
  await page.goto(front.href);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Continue securely' }).click();
  const welcome = page.getByRole('dialog', { name: 'Welcome to AtrisAgent' });
  await expect(welcome).toBeVisible({ timeout: 30_000 });
  const telemetry = welcome.getByRole('switch', { name: 'Share Anonymous Telemetry' });
  if (await telemetry.isChecked()) await telemetry.click();
  await welcome.getByRole('button', { name: 'Get Started' }).click();
  const planning = page.getByRole('button', { name: /Open planning workspace/ });
  await expect(planning).toBeVisible({ timeout: 30_000 });
  await planning.click();
  await expect(page.getByRole('region', { name: 'Planning workspace' })).toBeVisible();
  return page;
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(output, name), animations: 'disabled' });
}

async function visibleImage(page, count = 1) {
  await expect.poll(() => page.locator('img[src^="blob:"]').evaluateAll(images =>
    images.filter(image => image.complete && image.naturalWidth > 0).length), { timeout: 20_000 }).toBeGreaterThanOrEqual(count);
}

try {
  const ownerToken = await apiLogin(ownerEmail);
  const guestToken = await apiLogin(guestEmail);
  assert(ownerToken && guestToken);
  const seedPage = await browser.newPage();
  const graphic = await seedPage.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 640;
    const c = canvas.getContext('2d');
    const gradient = c.createLinearGradient(0, 0, 1200, 640);
    gradient.addColorStop(0, '#112a49');
    gradient.addColorStop(1, '#4f2979');
    c.fillStyle = gradient; c.fillRect(0, 0, 1200, 640);
    c.strokeStyle = '#97baff'; c.lineWidth = 2;
    for (let i = 0; i < 5; i++) { c.beginPath(); c.arc(1040, 90, 90 + i * 45, 0, 2 * Math.PI); c.stroke(); }
    c.fillStyle = '#d2dfff'; c.font = '24px sans-serif'; c.fillText('ATRIS  /  DESIGN REVIEW', 90, 370);
    c.fillStyle = '#ffffff'; c.font = 'bold 72px sans-serif'; c.fillText('Launch readiness', 90, 450);
    c.fillStyle = '#d2dfff'; c.font = '28px sans-serif'; c.fillText('Release visuals  ·  QA checklist  ·  Handoff', 90, 514);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await seedPage.close();
  const image = Buffer.from(graphic, 'base64');
  const makeWorkspace = async (token, name) => {
    const directory = path.join(fixture, name);
    await mkdir(directory, { recursive: true });
    return (await (await request('/workspaces', token, json({ name, path: directory }), 201)).json()).id;
  };
  const ownerWorkspace = await makeWorkspace(ownerToken, 'Release Studio');
  const guestWorkspace = await makeWorkspace(guestToken, 'Review Studio');
  const source = '/workspaces/' + ownerWorkspace + '/plans/planning-fixture';
  await request('/workspaces/' + ownerWorkspace + '/plans/import', ownerToken, json({
    id: 'planning-fixture', title, content: '# Launch readiness\n\nCoordinate the release checklist and the final design handoff.',
  }), 201);
  await request(source + '/document?path=research%2Fhandoff.md', ownerToken, json({
    content: '# Handoff notes\n\nDesign and QA reviewed the file list.', expectedRevision: null,
  }, 'PUT'));
  await request(source + '/assets?filename=launch-cover.png&mimeType=image%2Fpng', ownerToken, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: image,
  }, 201);
  const { revision } = await (await request(source + '/board', ownerToken)).json();
  await request(source + '/board', ownerToken, json({ expectedRevision: revision, board: {
    schemaVersion: 1, planId: 'planning-fixture', updatedAt: '', title, summary: 'One shared checklist for design and release QA.',
    cover: 'assets/launch-cover.png', navLabel: 'Release track',
    sections: [
      { id: 'design', kind: 'checklist', title: 'Design handoff', summary: 'Confirm the assets and mark the release artwork ready.',
        items: [{ id: 'asset-check', title: 'Validate launch artwork', body: 'Check the shared cover before approving the release.', status: 'idea',
          media: [{ path: 'assets/launch-cover.png', label: 'Launch cover' }] }] },
      { id: 'qa', kind: 'section', title: 'Release QA', summary: 'Verify the critical user paths.', body: 'Check sign-in, sharing and attachment previews.' },
    ],
  } }, 'PUT'));

  const owner = await browserPage(ownerEmail, ownerWorkspace);
  await owner.getByRole('button', { name: /Launch readiness/ }).filter({ hasText: 'A work in progress' }).click();
  await owner.getByRole('button', { name: 'Share plan', exact: true }).click();
  await expect(owner.getByLabel('Include Board')).toBeChecked();
  await expect(owner.getByLabel('assets/launch-cover.png')).toBeChecked();
  await owner.getByLabel('research/handoff.md').click();
  await expect(owner.getByLabel('research/handoff.md')).toBeChecked();
  await screenshot(owner, '01-publish-board.png');
  await owner.getByRole('button', { name: 'Publish plan', exact: true }).click();
  await owner.getByRole('textbox', { name: 'AtrisHub email' }).fill(guestEmail);
  await owner.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(owner.getByLabel('Permission for ' + guestEmail)).toHaveValue('viewer');

  const guest = await browserPage(guestEmail, guestWorkspace);
  await guest.getByRole('button', { name: 'Shared plans', exact: true }).click();
  await guest.getByRole('button', { name: 'Accept', exact: true }).click();
  await guest.getByRole('button', { name: 'Open in workspace' }).click();
  const guestEditor = guest.getByRole('region', { name: 'Linked planning workspace' });
  await expect(guestEditor.getByText(/AtrisHub · Can view/)).toBeVisible();
  await visibleImage(guest, 3);
  await screenshot(guest, '02-viewer-board.png');
  await guestEditor.getByRole('button', { name: 'Open Design handoff' }).click();
  const checklist = guest.getByRole('checkbox', { name: 'Mark Validate launch artwork done' });
  await expect(checklist).toBeDisabled();
  const list = await (await request('/planning-shares', guestToken)).json();
  const shared = list.plans.find(plan => plan.title === title);
  assert(shared);
  const linked = '/planning-share-workspaces/' + guestWorkspace + '/plans/' + shared.id;
  const viewerBoard = await (await request(linked + '/board', guestToken)).json();
  await request(linked + '/board', guestToken, json({ board: viewerBoard.board, expectedRevision: viewerBoard.revision }, 'PUT'), 403);
  await request(linked, ownerToken, {}, 404);

  await owner.getByLabel('Permission for ' + guestEmail).selectOption('editor');
  await expect(guestEditor.getByText(/AtrisHub · Can edit/)).toBeVisible({ timeout: 20_000 });
  await expect(checklist).toBeEnabled();
  let failedOnce = false;
  await guest.route('**/api/planning-share-workspaces/**/board', route => {
    if (!failedOnce && route.request().method() === 'PUT') { failedOnce = true; return route.abort('internetdisconnected'); }
    return route.continue();
  });
  await checklist.check();
  await expect(guestEditor.getByText(/Waiting to sync/)).toBeVisible();
  await expect.poll(async () => {
    const data = await (await request('/planning-shares?id=' + shared.id, ownerToken)).json();
    return data.board.sections[0].items[0].status;
  }, { timeout: 12_000 }).toBe('done');
  await request(linked + '/board', guestToken, json({ board: viewerBoard.board, expectedRevision: viewerBoard.revision }, 'PUT'), 409);
  await expect(guestEditor.getByText(/Revision 3 · Synced with AtrisHub/)).toBeVisible();
  await screenshot(guest, '03-editor-synced.png');
  await guestEditor.getByRole('navigation', { name: 'Shared plan views' }).getByRole('button', { name: 'Files & research' }).click();
  await guestEditor.getByRole('button', { name: 'assets/launch-cover.png', exact: true }).click();
  await visibleImage(guest);
  await screenshot(guest, '04-shared-attachment.png');
  await guestEditor.getByRole('button', { name: 'research/handoff.md', exact: true }).click();
  await guestEditor.getByRole('button', { name: 'Markdown', exact: true }).click();
  await guestEditor.getByRole('textbox', { name: 'Edit research/handoff.md' }).fill('# Handoff notes\n\nThe guest verified the shared artwork.');
  await expect.poll(async () => {
    const data = await (await request('/planning-shares?id=' + shared.id, ownerToken)).json();
    return data.research[0].markdown;
  }).toContain('The guest verified');

  await guestEditor.getByLabel('Upload shared attachment').setInputFiles({ name: 'qa-review.png', mimeType: 'image/png', buffer: image });
  await guestEditor.getByRole('button', { name: 'assets/qa-review.png' }).waitFor();
  assert.deepEqual(Buffer.from(await (await request('/planning-shares/asset/' + shared.id + '?path=assets%2Fqa-review.png', ownerToken)).arrayBuffer()), image);

  await guestEditor.getByRole('button', { name: 'Back to local plans' }).click();
  const library = guest.getByRole('region', { name: 'Plans linked to this workspace' });
  await library.getByRole('button', { name: /Launch readiness/ }).click();
  await expect(guestEditor.getByText(/Can edit/)).toBeVisible();

  await owner.getByRole('button', { name: 'Open in workspace' }).click();
  const ownerEditor = owner.getByRole('region', { name: 'Linked planning workspace' });
  await expect(ownerEditor.getByText(/AtrisHub · Owner/)).toBeVisible();
  await ownerEditor.getByRole('button', { name: 'Open Design handoff' }).click();
  await expect(ownerEditor.getByRole('checkbox', { name: 'Mark Validate launch artwork done' })).toBeChecked();
  await ownerEditor.getByRole('button', { name: 'Back to local plans' }).click();
  await owner.getByRole('button', { name: 'Shared plans', exact: true }).click();
  await owner.getByRole('button', { name: 'Open', exact: true }).click();
  await owner.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(guestEditor.getByRole('alert')).toContainText('unavailable', { timeout: 20_000 });
  await request('/planning-shares/asset/' + shared.id + '?path=assets%2Flaunch-cover.png', guestToken, {}, 404);
  console.log('Playwright Planning sharing passed. Screenshots: ' + output);
} catch (error) {
  await Promise.allSettled(opened.map((page, index) => screenshot(page, 'failure-' + index + '.png')));
  throw error;
} finally {
  await browser.close();
}
