import fs from 'node:fs';
import path from 'node:path';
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

const AUDIT_SCREENSHOT_DIR = path.resolve(
  process.cwd(),
  '../../.playwright-mcp/mobile-audit',
);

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

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

async function assertInputsAtLeast16px(page: Page) {
  const sizes = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('input, textarea, select'));
    return els
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  });
  for (const size of sizes) {
    expect(size).toBeGreaterThanOrEqual(16);
  }
}

async function assertTouchTargetAtLeast44(locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);
}

test('planning workspace & interactive board, document, chat, and runs handoff', async ({
  page,
  request,
}) => {
  const config = await loginAndPairFull(page, request);

  // Workspace card shows boardSummary progress pill (1/5)
  await page.getByRole('button', { name: /AtrisAgent.*agents/ }).click();
  const planBtn = page.getByRole('button', { name: /Release plan/ });
  await expect(planBtn).toContainText('1/5');
  await planBtn.click();

  // Board tab: overall progress header, status filter chips, 16px search input
  await expect(page.getByRole('tab', { name: /All \(5\)/ })).toBeVisible();
  const searchInput = page.getByPlaceholder('Search sections & items...');
  await expect(searchInput).toBeVisible();
  await assertInputsAtLeast16px(page);

  await page.getByRole('tab', { name: /Blocked \(1\)/ }).click();
  await expect(page.getByText('Offline reconnect strategy')).toBeVisible();
  await expect(page.getByText('Verify mobile touch targets')).toHaveCount(0);
  await page.getByRole('tab', { name: /All \(5\)/ }).click();

  // Section Tree Sheet jump across nested sections
  const sectionsBtn = page.getByRole('button', { name: 'Sections', exact: true });
  await assertTouchTargetAtLeast44(sectionsBtn);
  await sectionsBtn.click();
  const treeDialog = page.getByRole('dialog');
  await treeDialog.getByRole('button', { name: /Layout Refinements/ }).click();
  await expect(page.getByRole('navigation', { name: 'Section breadcrumb' })).toContainText('Design & Media');
  await page.getByRole('button', { name: 'All Sections', exact: true }).click();

  // Checklist toggle updating progress (1/5 -> 2/5)
  const toggleBtn = page.getByRole('button', { name: 'Mark done' }).first();
  await assertTouchTargetAtLeast44(toggleBtn);
  await toggleBtn.click();
  await expect(page.getByRole('tab', { name: /Done \(2\)/ })).toBeVisible();

  // 409 conflict banner handling
  await request.post(`http://127.0.0.1:4191/hosts/${config.id}/bump-plan-rev`);
  await page.getByRole('button', { name: 'Mark incomplete' }).first().click();
  await expect(page.getByText(/Board changed on desktop/)).toBeVisible();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByRole('button', { name: 'Mark incomplete' }).first().click();
  await expect(page.getByText(/Board changed on desktop/)).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /Done \(1\)/ })).toBeVisible();

  // Card Detail Sheet: media preview + tooLarge fallback
  await page.getByRole('button', { name: /Board Card Preview/ }).click();
  const mediaDialog = page.getByRole('dialog');
  await expect(mediaDialog.getByAltText('Small Preview')).toBeVisible();
  await expect(mediaDialog).toContainText('Too large for mobile preview');
  await mediaDialog.getByRole('button', { name: 'Close panel' }).click();

  // Card Detail Sheet: Markdown body, status picker, Before/After compare toggle, Discuss in Plan Chat
  await page.getByRole('button', { name: /Header spacing polish/ }).click();
  const detailDialog = page.getByRole('dialog');
  await expect(detailDialog).toContainText('Updated header padding and icon button spacing');
  await detailDialog.getByRole('button', { name: 'Before', exact: true }).click();
  await expect(detailDialog).toContainText('Old header: 12px padding');
  await detailDialog.getByRole('button', { name: 'After', exact: true }).click();
  await expect(detailDialog).toContainText('New header: 8px padding');
  await detailDialog.getByRole('button', { name: 'Discuss in Plan Chat' }).click();

  // Document tab: file switcher, TOC Sheet heading jump, chunked Load more
  await page.getByRole('tab', { name: 'Document', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Release Plan' })).toBeVisible();
  await page.getByRole('button', { name: 'Contents', exact: true }).click();
  const tocDialog = page.getByRole('dialog');
  await tocDialog.getByRole('button', { name: 'Milestones' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.getByRole('button', { name: 'Load more', exact: true }).click();
  await expect(page.getByText('Run Playwright on iPhone and Android viewports')).toBeVisible();

  await page.getByRole('button', { name: 'research/notes.md' }).click();
  await expect(page.getByRole('heading', { name: 'WebSocket Reconnect' })).toBeVisible();

  // Chat tab: Plan Chat message, Proposal Card + Apply to plan, sending a message
  await page.getByRole('tab', { name: 'Chat', exact: true }).click();
  await expect(page.getByText('I reviewed the Release plan and prepared a checklist update proposal.')).toBeVisible();
  await page.getByRole('button', { name: 'Apply to plan', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Applied', exact: true })).toBeVisible();

  const chatBox = page.getByPlaceholder('Ask about or refine this plan...');
  await assertInputsAtLeast16px(page);
  await chatBox.fill('Add dark mode check');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Noted: "Add dark mode check". Updated plan context.')).toBeVisible();

  // Runs tab: planUpdatedSinceLastRun banner + Handoff sheet (Manual / Orchestrator)
  await page.getByRole('tab', { name: 'Runs', exact: true }).click();
  await expect(page.getByText('Plan updated since last run')).toBeVisible();
  await page.getByRole('button', { name: 'Run updated plan', exact: true }).first().click();
  const handoffDialog = page.getByRole('dialog');
  await expect(handoffDialog).toContainText('Manual');
  await expect(handoffDialog).toContainText('Orchestrator');
  await handoffDialog.getByRole('button', { name: /Orchestrator/ }).click();
  await handoffDialog.getByRole('button', { name: 'Start Run', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('modern UI, themes, TR/EN i18n, mobile ergonomics & visual audit screenshots', async ({
  page,
  request,
}, testInfo) => {
  await loginAndPairFull(page, request);
  const isIphone = testInfo.project.name === 'iphone';
  if (isIphone) {
    fs.mkdirSync(AUDIT_SCREENSHOT_DIR, { recursive: true });
  }

  // 1. Workspaces ergonomics check (Dark)
  await assertNoHorizontalOverflow(page);
  await assertInputsAtLeast16px(page);

  // 2. Workspace & Chat (Dark) + screenshots
  await page.getByRole('button', { name: /AtrisAgent.*agents/ }).click();
  await expect(page.getByRole('button', { name: /Release plan/ })).toBeVisible();
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'workspace-dark.png'),
      scale: 'css',
    });
  }
  await page.getByRole('button', { name: /Builder/ }).click();
  await expect(page.getByRole('heading', { name: 'Mobile Architecture Summary' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertInputsAtLeast16px(page);
  await assertTouchTargetAtLeast44(page.getByRole('button', { name: 'Send message' }));
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'chat-dark.png'),
      scale: 'css',
    });
  }

  // 3. Mission (Dark, fully loaded) + screenshot
  await page.getByRole('button', { name: 'Back to workspace' }).click();
  await page.getByRole('button', { name: /Build project/ }).click();
  await expect(page.locator('.chat-header').getByText('Build project')).toBeVisible();
  await expect(page.getByText(/Loading mission/i)).toBeHidden({ timeout: 10_000 });
  await expect(page.getByText(/Coordinate mobile UI/i)).toBeVisible({ timeout: 10_000 });
  await assertNoHorizontalOverflow(page);
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'mission-dark.png'),
      scale: 'css',
    });
  }

  // 4. Planning Board (Dark) + screenshot
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: /Release plan/ }).click();
  await expect(page.getByRole('tab', { name: /All \(5\)/ })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertInputsAtLeast16px(page);
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'planning-board-dark.png'),
      scale: 'css',
    });
  }

  // 5. Switch to Light theme + ocean palette + Türkçe locale from Account & Settings sheet
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'All workspaces' }).click();
  await page.getByRole('button', { name: 'AtrisHub account' }).click();
  const accountDialog = page.getByRole('dialog', { name: 'Your account' });
  await accountDialog.getByRole('button', { name: 'Light', exact: true }).click();
  await accountDialog.getByRole('button', { name: 'Ocean', exact: true }).click();
  await accountDialog.getByRole('button', { name: 'Türkçe', exact: true }).click();

  await expect(page.locator('html')).toHaveClass(/light/);
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'ocean');
  await expect(accountDialog.getByRole('button', { name: 'Paneli kapat' })).toBeVisible();
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'settings-themes-light-tr.png'),
      scale: 'css',
    });
  }
  await accountDialog.getByRole('button', { name: 'Paneli kapat' }).click();

  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toContainText('Çalışma Alanları');
  await assertNoHorizontalOverflow(page);

  // Planning Board in Light + Türkçe + screenshot
  await page.getByRole('button', { name: /AtrisAgent.*agents/ }).click();
  await page.getByRole('button', { name: /Release plan/ }).click();
  await expect(page.getByRole('tab', { name: 'Pano', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Bölümler', exact: true })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  if (isIphone) {
    await page.screenshot({
      path: path.join(AUDIT_SCREENSHOT_DIR, 'planning-board-light-tr.png'),
      scale: 'css',
    });
  }

  // Switch back to Dark + en
  await page.locator('header.chat-header button.icon-button').first().click();
  await page.getByRole('button', { name: 'All workspaces' }).click();
  await page.getByRole('button', { name: 'AtrisHub account' }).click();
  const trAccountDialog = page.getByRole('dialog');
  await trAccountDialog.getByRole('button', { name: 'Koyu', exact: true }).click();
  await trAccountDialog.getByRole('button', { name: 'English', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await trAccountDialog.getByRole('button', { name: 'Close panel' }).click();
});
