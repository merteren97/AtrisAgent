import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

const FULL_CAPABILITIES = [
  'chatSnapshot',
  'steer',
  'swarm',
  'changes',
  'missionGraph',
  'planningBoard',
  'planChat',
  'planHandoff',
];

async function loginAndPairFull(page: Page, request: APIRequestContext) {
  await page.route('https://atrishub.com/api/auth/login', async (route) => {
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    };
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers });
    }
    return route.fulfill({
      json: { token: 'test-owner', user: { username: 'tester', name: 'Test User' } },
      headers,
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in to AtrisHub' }).click();
  await page.getByLabel('Email or username').fill('user@example.com');
  await page.getByLabel('Password').fill('example-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Your account' })).toBeVisible();

  const res = await request.post('http://127.0.0.1:4191/fixture', {
    data: { capabilities: FULL_CAPABILITIES },
  });
  const config = await res.json();

  await page.getByRole('dialog').getByRole('button', { name: 'Connect desktop', exact: true }).click();
  await page.getByText('Enter pairing code manually').click();
  await page.getByLabel('Pairing code').fill(config.code);
  await page.getByRole('dialog').getByRole('button', { name: 'Connect desktop', exact: true }).click();
  await expect(page.getByText('Approve your phone on desktop', { exact: true })).toBeVisible();

  await request.get(`http://127.0.0.1:4191/approve?id=${config.id}`);
  await expect(page.getByText('Test Desktop')).toBeVisible({ timeout: 10000 });
  return config;
}

test('manual mode rich parsing, inline question, inbox steer, swarm sheet, and changes sheet', async ({
  page,
  request,
}) => {
  await loginAndPairFull(page, request);

  await page.getByRole('button', { name: /AtrisAgent.*agents/ }).click();
  await page.getByRole('button', { name: /Builder/ }).click();

  // Markdown heading, code block + Copy button, scrollable GFM table, Mermaid card + Source toggle
  await expect(page.getByRole('heading', { name: 'Mobile Architecture Summary' })).toBeVisible();
  await expect(page.locator('.md-code-block').getByRole('button', { name: 'Copy' })).toBeVisible();
  const table = page.locator('.md-table-wrap table');
  await expect(table).toBeVisible();
  await expect(table).toContainText('chatSnapshot');
  await expect(table).toContainText('missionGraph');

  const mermaidCard = page.locator('.md-mermaid-card');
  await expect(mermaidCard).toBeVisible();
  await expect(mermaidCard).toContainText('Mobile');
  await mermaidCard.getByRole('button', { name: 'Source' }).click();
  await expect(mermaidCard.locator('pre')).toContainText('flowchart LR');

  // User attachment chips parsed cleanly without raw "Attached files" trailer
  const attachmentStrip = page.getByLabel('Attachments');
  await expect(attachmentStrip).toContainText('app.tsx');
  await expect(attachmentStrip).toContainText('api.ts');
  await expect(page.getByText(/Attached files \(2\):/)).toHaveCount(0);

  // Collapsible Thinking strip
  const thinkingBtn = page.getByRole('button', { name: /Thinking/ });
  await expect(thinkingBtn).toContainText('342 tokens');
  await thinkingBtn.click();
  await expect(page.getByText(/for mobile parity\./)).toBeVisible();

  // Collapsible Tool call row with ANSI codes stripped
  const toolBtn = page.getByRole('button', { name: /Run mobile unit checks/ });
  await toolBtn.click();
  const toolBody = page.locator('.tool-card-body', { hasText: 'PASS' }).last();
  await expect(toolBody).toBeVisible();
  const toolText = await toolBody.innerText();
  expect(toolText).toContain('PASS');
  expect(toolText).not.toContain('\x1b[');
  expect(toolText).not.toContain('[32m');

  // Inline Question bar above composer
  await expect(page.getByText('Should the agent continue?')).toBeVisible();
  await page.locator('.inline-question-bar').getByRole('button', { name: 'Yes', exact: true }).click();
  await page.locator('.inline-question-bar').getByRole('button', { name: 'Reply to agent' }).click();
  await expect(page.getByText('Should the agent continue?')).toHaveCount(0);

  // Inbox queue bar: Steer now
  const queueBar = page.getByLabel('Queue');
  await expect(queueBar).toContainText('Run visual audit pass');
  await queueBar.getByRole('button', { name: 'Steer now' }).click();
  await expect(queueBar).toHaveCount(0);

  // Swarm Sheet: worker roster + subagent messages
  await page.getByRole('button', { name: 'Swarm', exact: true }).click();
  const swarmDialog = page.getByRole('dialog');
  await expect(swarmDialog).toContainText('ui-auditor');
  await expect(swarmDialog).toContainText('e2e-runner');
  await swarmDialog.getByRole('button', { name: /ui-auditor/ }).click();
  await expect(swarmDialog).toContainText('Zero horizontal overflow detected.');
  await swarmDialog.getByRole('button', { name: 'Close panel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Changes Sheet: diff view + inline-confirmed Undo
  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  const changesDialog = page.getByRole('dialog');
  await expect(changesDialog).toContainText('2 changed files');
  await changesDialog.getByRole('button', { name: /ChatView\.tsx/ }).click();
  await expect(changesDialog.locator('.diff-lines')).toContainText('supportsSnapshot');
  await changesDialog.getByRole('button', { name: 'Undo', exact: true }).click();
  await changesDialog.getByRole('button', { name: 'Confirm Undo', exact: true }).click();
  await expect(changesDialog).toContainText('1 changed files');
  await changesDialog.getByRole('button', { name: 'Close panel' }).click();
});

test('orchestrator mode interactive mission view: overview, tasks DAG, agents timeline, approvals, questions, directive', async ({
  page,
  request,
}) => {
  await loginAndPairFull(page, request);

  await page.getByRole('button', { name: /AtrisAgent.*agents/ }).click();
  await page.getByRole('button', { name: /Build project/ }).click();

  // Overview tab
  await expect(page.locator('.chat-header').getByText('Build project')).toBeVisible();
  await expect(page.getByText('Coordinate mobile UI verification and release readiness.')).toBeVisible();

  // Tasks tab: filter chips + DAG dependency chips + task detail sheet
  await page.getByRole('tab', { name: /Tasks/ }).click();
  await expect(page.getByText('Depends on:')).toHaveCount(2);
  await page.getByRole('button', { name: /^Blocked/ }).click();
  await expect(page.getByText('Release sign-off')).toBeVisible();
  await expect(page.getByText('Audit chat markdown')).toHaveCount(0);
  await page.getByRole('button', { name: /All/ }).first().click();

  await page.getByRole('button', { name: /^Verify planning board/ }).click();
  const taskDialog = page.getByRole('dialog');
  await expect(taskDialog).toContainText('Test hierarchical sections, checklist toggles, and 409 conflicts.');
  await taskDialog.getByRole('button', { name: 'Close panel' }).click();

  // Agents & Timeline tab
  await page.getByRole('tab', { name: /Agents/ }).click();
  await expect(page.getByText('Nova (Auditor)')).toBeVisible();
  await expect(page.getByText('Completed Audit chat markdown')).toBeVisible();

  // Actions tab: approve pending approval, reply to worker question, send directive
  await page.getByRole('tab', { name: /Actions/ }).click();
  await expect(page.getByText('Publish mobile release candidate')).toBeVisible();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('No pending approvals.')).toBeVisible();

  await expect(page.getByText('Which target environment should receive the RC build?')).toBeVisible();
  await page.getByRole('button', { name: 'Staging', exact: true }).click();
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('No pending worker questions.')).toBeVisible();

  const directiveInput = page.getByLabel('Send directive').locator('input, textarea').first();
  await directiveInput.fill('Focus on light theme parity');
  await page.getByLabel('Send directive').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(directiveInput).toHaveValue('');
});

test('activity filter view filters Needs input, Working, Missions, and Plans accurately', async ({
  page,
  request,
}) => {
  await loginAndPairFull(page, request);

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Activity' }).click();
  const filterGroup = page.getByRole('group', { name: 'Filter activity' });

  await filterGroup.getByRole('button', { name: /Needs input/ }).click();
  await expect(page.getByRole('button', { name: /Builder/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Reviewer/ })).toHaveCount(0);

  await filterGroup.getByRole('button', { name: /Working/ }).click();
  await expect(page.getByRole('button', { name: /Reviewer/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Builder/ })).toHaveCount(0);

  await filterGroup.getByRole('button', { name: /Missions/ }).click();
  await expect(page.getByRole('button', { name: /Build project/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Release plan/ })).toHaveCount(0);

  await filterGroup.getByRole('button', { name: /Plans/ }).click();
  await expect(page.getByRole('button', { name: /Release plan/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Build project/ })).toHaveCount(0);
});
