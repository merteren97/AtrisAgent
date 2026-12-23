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
  'createConversation',
  'markdownPreview',
  'workers.approval.v1',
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

  await expect(page.getByTestId('manual-assistant-turn')).toHaveCount(1);
  // Desktop-parity: non-thinking assistant text is visible directly in the chat bubble, not hidden in process-rail
  await expect(page.getByTestId('manual-assistant-turn')).toContainText('Checking the mobile layout.');
  await expect(page.getByTestId('process-rail')).toHaveAttribute('data-state', 'closed');
  await page.getByTestId('process-rail-toggle').click();
  await expect(page.getByTestId('process-step-interim')).toHaveCount(0);
  await expect(page.getByTestId('tool-card')).toHaveCount(3);
  // Collapsible Thinking strip
  const thinkingBtn = page.getByRole('button', { name: /Thinking/ });
  await expect(thinkingBtn).toContainText('342 tokens');
  await thinkingBtn.click();
  await expect(page.getByText(/for mobile parity\./)).toBeVisible();

  // Clickable .md file pill opens MarkdownPreviewSheet with nested link navigation + Back
  await page.locator('.md-file-pill', { hasText: 'docs/ROADMAP.md' }).click();
  const mdDialog = page.getByRole('dialog');
  await expect(mdDialog).toContainText('Product Roadmap');
  await mdDialog.locator('.md-file-pill', { hasText: 'docs/PROJECT_MEMORY.md' }).click();
  await expect(mdDialog).toContainText('Project Memory');
  await mdDialog.getByRole('button', { name: /Back/i }).click();
  await expect(mdDialog).toContainText('Product Roadmap');
  await mdDialog.getByRole('button', { name: 'Close panel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Context pill excludes large hidden thinking from warning threshold and shows Thoughts separately
  const contextPill = page.locator('.context-pill');
  await expect(contextPill).toBeVisible();
  await expect(contextPill).not.toHaveClass(/context-pill--warn/);
  await contextPill.click();
  const contextDialog = page.getByRole('dialog');
  await expect(contextDialog).toContainText('Loaded characters');
  await expect(contextDialog).toContainText('Thoughts');
  await contextDialog.getByRole('button', { name: 'Close panel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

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

  // In-flow Swarm strip expands inline above its trigger (pushing chat up without fixed overlap)
  const swarmTrigger = page.locator('.swarm-inline-trigger');
  await expect(swarmTrigger).toBeVisible();
  const chatScrollBefore = await page.locator('.chat-scroll').boundingBox();
  await swarmTrigger.click();
  const inlinePanel = page.locator('.swarm-inline-panel');
  await expect(inlinePanel).toBeVisible();
  await expect(inlinePanel).toContainText('Cross-CLI');
  await expect(inlinePanel).toContainText('Native');
  const panelBox = await inlinePanel.boundingBox();
  const triggerBox = await swarmTrigger.boundingBox();
  const chatScrollAfter = await page.locator('.chat-scroll').boundingBox();
  expect(panelBox && triggerBox && panelBox.y + panelBox.height <= triggerBox.y + 2).toBeTruthy();
  expect(chatScrollBefore && chatScrollAfter && chatScrollAfter.height < chatScrollBefore.height).toBeTruthy();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  // Swarm Sheet: Workstreams + Cross-CLI worker task + transcript + All workers back navigation
  await inlinePanel.getByRole('button', { name: 'Roster' }).click();
  const swarmDialog = page.getByRole('dialog');
  await expect(swarmDialog).toContainText('Workstreams');
  await expect(swarmDialog).toContainText('codex-auditor');
  await expect(swarmDialog).toContainText('Audit Sprint 7 voice & UI for P0/P1 issues');
  await expect(swarmDialog).toContainText('ui-auditor');
  await expect(swarmDialog).toContainText('e2e-runner');
  await swarmDialog.getByRole('button', { name: /codex-auditor/ }).click();
  await expect(swarmDialog).toContainText('Codex audit complete: no P0 regressions found');
  await swarmDialog.getByRole('button', { name: 'All workers' }).click();
  await swarmDialog.getByRole('button', { name: /ui-auditor/ }).click();
  await expect(swarmDialog).toContainText('Zero horizontal overflow detected.');
  await swarmDialog.getByRole('button', { name: 'All workers' }).click();
  await expect(swarmDialog).toContainText('e2e-runner');
  await swarmDialog.getByRole('tab', { name: /Board feed/ }).click();
  await expect(swarmDialog).toContainText('Touch targets look good.');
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

test('workspaces respect desktop pinned ordering, show active agent badges, and activity sorts most recent active first', async ({
  page,
  request,
}, testInfo) => {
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

  const now = Date.now();
  const isoAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  const customWorkspaces = [
    {
      id: 'ws-unpinned-older',
      name: 'Legacy Docs',
      pinned: false,
      orderIndex: 2,
      agents: [
        {
          id: 'agent-idle',
          conversationId: 'c-idle',
          name: 'DocWriter',
          runtime: 'codex',
          model: 'GPT Terra',
          status: 'idle',
          summary: 'Finished README refresh.',
          updatedAt: isoAgo(18),
        },
      ],
      plans: [{ id: 'p-old', title: 'Docs plan', status: 'draft', updatedAt: isoAgo(90) }],
      missions: [],
    },
    {
      id: 'ws-pinned-second',
      name: 'AtrisHub',
      pinned: true,
      orderIndex: 1,
      agents: [
        {
          id: 'agent-waiting',
          conversationId: 'c-wait',
          name: 'Planner',
          runtime: 'claude',
          model: 'Claude Sonnet',
          status: 'waiting',
          summary: 'Awaiting OAuth callback confirmation.',
          updatedAt: isoAgo(4),
        },
      ],
      plans: [],
      missions: [],
    },
    {
      id: 'ws-pinned-first',
      name: 'AtrisAgent',
      pinned: true,
      orderIndex: 0,
      agents: [
        {
          id: 'agent-working-older',
          conversationId: 'c-work-old',
          name: 'Builder',
          runtime: 'opencode',
          model: 'GPT Terra',
          status: 'working',
          summary: 'Compiling Android release assets.',
          updatedAt: isoAgo(6),
        },
        {
          id: 'agent-working-newest',
          conversationId: 'c-work-new',
          name: 'UI Polisher',
          runtime: 'codex',
          model: 'Claude Sonnet',
          status: 'working',
          summary: 'Refining mobile Activity and Workspaces cards.',
          updatedAt: isoAgo(0.2),
        },
      ],
      plans: [{ id: 'p-1', title: 'Mobile 0.1.6 Plan', status: 'ready', updatedAt: isoAgo(12) }],
      missions: [{ id: 'm-1', title: 'Release QA Mission', status: 'running', updatedAt: isoAgo(2) }],
    },
  ];

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in to AtrisHub' }).click();
  await page.getByLabel('Email or username').fill('user@example.com');
  await page.getByLabel('Password').fill('example-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Your account' })).toBeVisible();

  const res = await request.post('http://127.0.0.1:4191/fixture', {
    data: { capabilities: FULL_CAPABILITIES, workspaces: customWorkspaces },
  });
  const config = await res.json();

  await page.getByRole('dialog').getByRole('button', { name: 'Connect desktop', exact: true }).click();
  await page.getByText('Enter pairing code manually').click();
  await page.getByLabel('Pairing code').fill(config.code);
  await page.getByRole('dialog').getByRole('button', { name: 'Connect desktop', exact: true }).click();
  await expect(page.getByText('Approve your phone on desktop', { exact: true })).toBeVisible();
  await request.get(`http://127.0.0.1:4191/approve?id=${config.id}`);
  await expect(page.getByText('Test Desktop')).toBeVisible({ timeout: 10000 });

  // 1. Workspaces list matches desktop pinned + orderIndex sorting
  const wsCards = page.locator('.workspace-card');
  await expect(wsCards).toHaveCount(3);
  const wsIds = await wsCards.evaluateAll((els) => els.map((el) => el.getAttribute('data-workspace-id')));
  expect(wsIds).toEqual(['ws-pinned-first', 'ws-pinned-second', 'ws-unpinned-older']);

  // Pinned badges and active agent indicators directly inside the workspaces list
  await expect(wsCards.nth(0)).toContainText('Pinned');
  await expect(wsCards.nth(0)).toContainText('2 working');
  await expect(wsCards.nth(0)).toContainText('Builder · UI Polisher');
  await expect(wsCards.nth(1)).toContainText('Pinned');
  await expect(wsCards.nth(1)).toContainText('1 needs input');
  await expect(wsCards.nth(1)).toContainText('Planner');
  await expect(wsCards.nth(2)).not.toContainText('Pinned');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  await page.screenshot({ path: testInfo.outputPath('workspaces-dark.png'), fullPage: true });

  // 2. Activity view puts the most recently running/active item at the very top
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Activity' }).click();
  const activityCards = page.locator('.activity-card');
  await expect(activityCards).toHaveCount(7);
  const activityOrder = await activityCards.evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-activity-id')),
  );
  // Tier 0 (live) sorted by recency desc: agent-working-newest (0.2m) -> mission m-1 (2m) -> agent-waiting (4m) -> agent-working-older (6m)
  // Tier 2 (non-live) sorted by recency desc: plan p-1 (12m) -> agent-idle (18m) -> plan p-old (90m)
  expect(activityOrder.slice(0, 4)).toEqual([
    'agent-agent-working-newest',
    'mission-m-1',
    'agent-agent-waiting',
    'agent-agent-working-older',
  ]);
  await expect(activityCards.first().locator('.activity-status-pill--working')).toBeVisible();
  await expect(activityCards.first()).toContainText('Just now');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  await page.screenshot({ path: testInfo.outputPath('activity-dark.png'), fullPage: true });

  // 3. Switch to Light theme + Turkish locale to verify parity and zero overflow
  await page.getByRole('button', { name: 'AtrisHub account' }).click();
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.getByRole('button', { name: 'Türkçe', exact: true }).click();
  await page.getByRole('button', { name: /Close panel|Paneli kapat/ }).click();

  await expect(page.locator('.activity-card').first()).toContainText('Çalışıyor');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: testInfo.outputPath('activity-light-tr.png'), fullPage: true });

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Çalışma Alanları' }).click();
  await expect(page.locator('.workspace-card').first()).toContainText('2 çalışıyor');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: testInfo.outputPath('workspaces-light-tr.png'), fullPage: true });
});

test('unconfirmed first message stays in the new conversation for manual retry', async ({page, request}) => {
  await loginAndPairFull(page, request);
  await page.getByRole('button', {name:'New conversation'}).click();
  await page.getByRole('button', {name:'Options'}).click();
  await page.getByLabel('Session title').fill('Pending delivery');
  await page.getByLabel('First message').fill('uncertain');
  await page.getByRole('button', {name:'Start Manual Session'}).click();
  const draft = page.getByRole('textbox', {name:'Message Pending delivery'});
  await expect(draft).toHaveValue('uncertain');
  await expect(page.getByRole('alert')).toContainText('First message delivery');
  await draft.fill('Retry after checking');
  await page.locator('.send-button').click();
  await expect(draft).toHaveValue('');
});

test('running manual turn shows one live summary and expands in chronological order', async ({page, request}, testInfo) => {
  await loginAndPairFull(page, request);
  await page.getByRole('button', {name:/AtrisAgent.*agents/}).click();
  await page.getByRole('button', {name:/Reviewer/}).click();
  await expect(page.getByTestId('process-rail')).toHaveAttribute('data-status','working');
  await expect(page.getByTestId('process-rail-preview')).toBeVisible();
  // Desktop-parity: non-thinking assistant text is visible directly in the chat bubble
  await expect(page.getByTestId('manual-assistant-turn')).toContainText('Checking the mobile layout.');
  await page.getByTestId('process-rail-toggle').click();
  await expect(page.getByTestId('process-step-interim')).toHaveCount(0);
  await expect(page.getByTestId('tool-card')).toHaveAttribute('data-tool-status','running');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({path:'../../../artifacts/mobile-manual-'+testInfo.project.name+'.png'});
});

test('new conversation flow creates Manual, Orchestrator, and Planning sessions and enforces >= 16px inputs', async ({
  page,
  request,
}) => {
  await loginAndPairFull(page, request);

  // 1. Open New Conversation from Home and start a Manual session
  await page.getByRole('button', { name: 'New conversation' }).click();
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(page.getByRole('radio', { name: /Manual/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#nc-model')).toHaveValue('model-1');

  // Verify >= 16px font-size on inputs/selects/textareas and no horizontal overflow
  await page.getByRole('button', { name: 'Options' }).click();
  const fontSizes = await page.locator('.nc-screen input, .nc-screen textarea, .nc-screen select').evaluateAll((els) =>
    els.map((el) => parseFloat(getComputedStyle(el).fontSize)),
  );
  expect(fontSizes.length).toBeGreaterThan(0);
  for (const size of fontSizes) {
    expect(size).toBeGreaterThanOrEqual(16);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  await page.getByLabel('Session title').fill('Mobile Bugfix');
  await page.getByLabel('First message').fill('Inspect the mobile header spacing.');
  await page.getByRole('button', { name: 'Start Manual Session' }).click();

  await expect(page.getByText('Inspect the mobile header spacing.')).toBeVisible();
  await expect(page.locator('.chat-header')).toContainText('Mobile Bugfix');

  // 2. Back to Workspace -> quick + on Orchestrator -> start Mission
  await page.getByRole('button', { name: /Back/i }).click();
  await page.getByRole('button', { name: 'New conversation (Orchestrator)' }).click();
  await expect(page.getByRole('radio', { name: /Orchestrator/ })).toHaveAttribute('aria-checked', 'true');
  const goalFontSize = await page.locator('#nc-goal').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(goalFontSize).toBeGreaterThanOrEqual(16);

  await page.getByLabel('Goal').fill('Ship mobile new conversation flow');
  await page.getByRole('button', { name: 'Start Orchestrator Mission' }).click();
  await expect(page.locator('.chat-header')).toContainText('Ship mobile new conversation flow');

  // 3. Back to Workspace -> quick + on Planning -> create Plan
  await page.getByRole('button', { name: /Back/i }).click();
  await page.getByRole('button', { name: 'New conversation (Planning)' }).click();
  await expect(page.getByRole('radio', { name: /Planning/ })).toHaveAttribute('aria-checked', 'true');
  const planTitleFontSize = await page.locator('#nc-plan-title').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(planTitleFontSize).toBeGreaterThanOrEqual(16);

  await page.getByLabel('Plan title').fill('Q3 Mobile Roadmap');
  await page.getByLabel('Initial idea').fill('Focus on quick session creation.');
  await page.getByRole('button', { name: 'Create Plan' }).click();
  await expect(page.locator('.chat-header')).toContainText('Q3 Mobile Roadmap');
});

test('mobile auto-update banner, direct APK/IPA links, and iOS AltStore/LiveContainer source URL copy', async ({
  page,
  request,
}) => {
  await page.route('https://api.github.com/repos/merteren97/AtrisAgent/releases*', async (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          tag_name: 'mobile-v9.9.9',
          draft: false,
          published_at: '2026-12-23T19:00:00Z',
          body: 'Mobile 9.9.9 release',
          assets: [
            {
              name: 'AtrisAgent-Mobile_9.9.9_android_arm64.apk',
              size: 7200000,
              browser_download_url:
                'https://github.com/merteren97/AtrisAgent/releases/download/mobile-v9.9.9/AtrisAgent-Mobile_9.9.9_android_arm64.apk',
            },
            {
              name: 'AtrisAgent-Mobile_9.9.9_ios_unsigned.ipa',
              size: 1650000,
              browser_download_url:
                'https://github.com/merteren97/AtrisAgent/releases/download/mobile-v9.9.9/AtrisAgent-Mobile_9.9.9_ios_unsigned.ipa',
            },
          ],
        },
      ]),
    });
  });

  await loginAndPairFull(page, request);

  const banner = page.locator('.update-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('v9.9.9');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();

  await page.getByRole('button', { name: 'AtrisHub account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Your account' });
  const updateCard = dialog.locator('.update-card');
  await expect(updateCard).toBeVisible();
  await expect(updateCard).toContainText('v9.9.9');
  await expect(updateCard.getByRole('link', { name: /Download Android APK/ })).toHaveAttribute(
    'href',
    'https://github.com/merteren97/AtrisAgent/releases/download/mobile-v9.9.9/AtrisAgent-Mobile_9.9.9_android_arm64.apk',
  );
  await expect(updateCard.getByRole('link', { name: /Download iOS IPA/ })).toHaveAttribute(
    'href',
    'https://github.com/merteren97/AtrisAgent/releases/download/mobile-v9.9.9/AtrisAgent-Mobile_9.9.9_ios_unsigned.ipa',
  );
  await expect(updateCard.locator('.update-source-url')).toContainText(
    'https://github.com/merteren97/AtrisAgent/releases/download/mobile-altstore/altstore-source.json',
  );
  await expect(updateCard.getByRole('button', { name: 'Copy source URL' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});
