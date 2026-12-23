// Local test process only. It is never imported by production relay or clients.
import http from 'node:http';
import { WebSocket } from 'ws';
import { createMobileRelay } from '../../../services/mobile-relay/src/relay';
import {
  createPairing,
  encodePairing,
  RemoteHost,
  type DeviceConnection,
  type SocketLike,
} from '../../../packages/remote/src/index';
import { RemoteAgentCommands } from '../../desktop/src/lib/remote-agent-commands';

const relay = createMobileRelay({
  authorize: async (token) => {
    if (token !== 'test-owner') throw new Error('Unauthorized');
    return { id: 'test-owner', username: 'tester' };
  },
});
relay.server.listen(4190, '127.0.0.1');

export const FULL_CAPABILITIES = [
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
] as const;

interface HostState {
  host: RemoteHost;
  devices: DeviceConnection[];
  writes: number;
  bumpPlanRevision: () => string;
}

const hosts = new Map<string, HostState>();

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAGElEQVR42mNk+M9Qz0AEYBxVSF+FAP5FDwB5WQIBR0h96QAAAABJRU5ErkJggg==';

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function createFullCapabilityData() {
  const agents = [
    {
      id: 'a1',
      conversationId: 'c1',
      name: 'Builder',
      runtime: 'opencode',
      model: 'GPT Terra',
      modelId: 'model-1',
      reasoning: 'high',
      status: 'waiting',
      summary: 'Waiting for schema confirmation.',
    },
    {
      id: 'a2',
      conversationId: 'c2',
      name: 'Reviewer',
      runtime: 'codex',
      model: 'Claude Sonnet',
      modelId: 'model-2',
      reasoning: 'medium',
      status: 'working',
      summary: 'Auditing mobile UI components.',
    },
  ];

  let autoApprove = false;
  let permissionMode = 'workspace-write';
  let questionPending = true;

  let inboxItems = [
    {
      id: 'inbox-1',
      kind: 'notification' as const,
      title: 'Run visual audit pass',
      detail: 'Queued follow-up after schema check',
    },
  ];

  const swarmWorkers = [
    {
      id: 'worker-ui',
      name: 'ui-auditor',
      role: 'Visual QA',
      status: 'working' as const,
      origin: 'native' as const,
      authority: 'observed' as const,
      runtimeType: 'antigravity',
      model: 'Claude Sonnet',
      summary: 'Checking contrast and touch targets',
    },
    {
      id: 'worker-tests',
      name: 'e2e-runner',
      role: 'Test Engineer',
      status: 'idle' as const,
      origin: 'native' as const,
      authority: 'observed' as const,
      runtimeType: 'antigravity',
      model: 'GPT Terra',
      summary: 'Verified mobile specs',
    },
    {
      id: 'worker-codex',
      name: 'codex-auditor',
      role: 'External Auditor',
      status: 'working' as const,
      origin: 'managed' as const,
      authority: 'observed' as const,
      runtimeType: 'codex',
      model: 'GPT-6.3-Astra (Medium)',
      accessMode: 'read-only',
      task: 'Audit Sprint 7 voice & UI for P0/P1 issues',
      summary: 'Audit Sprint 7 voice & UI for P0/P1 issues',
    },
  ];

  const swarmThreads = [
    {
      id: 'native-qa',
      title: 'Mobile QA & Verification',
      goal: 'Verify visual polish and automated specs.',
      origin: 'native' as const,
      tasks: ['ui-auditor', 'e2e-runner'],
    },
    {
      id: 'cross-cli-workers',
      title: 'Cross-CLI Subagents',
      goal: 'Managed external CLI workers with task briefs and live transcripts.',
      origin: 'managed' as const,
      tasks: ['codex-auditor'],
    },
  ];

  const subagentMessagesByWorker: Record<string, Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: string }>> = {
    'worker-ui': [
      {
        id: 'sw-1',
        role: 'user',
        text: 'Audit all mobile sheets for 44px touch targets and overflow.',
        createdAt: '2026-12-01T15:10:00Z',
      },
      {
        id: 'sw-2',
        role: 'assistant',
        text: 'Checked Workspaces, Chat, Mission, and Planning Board. Zero horizontal overflow detected.',
        createdAt: '2026-12-01T15:11:00Z',
      },
    ],
    'worker-tests': [
      {
        id: 'sw-3',
        role: 'assistant',
        text: 'All 18 baseline tests passed.',
        createdAt: '2026-12-01T15:12:00Z',
      },
    ],
    'worker-codex': [
      {
        id: 'sw-c1',
        role: 'user',
        text: 'Audit Sprint 7 voice & UI for P0/P1 issues',
        createdAt: '2026-12-01T15:13:00Z',
      },
      {
        id: 'sw-c2',
        role: 'assistant',
        text: 'Codex audit complete: no P0 regressions found in mobile voice or chat.',
        createdAt: '2026-12-01T15:14:00Z',
      },
    ],
  };

  const markdownPreviews: Record<string, { title: string; path: string; content: string }> = {
    'docs/ROADMAP.md': {
      title: 'ROADMAP.md',
      path: 'docs/ROADMAP.md',
      content: [
        '# Product Roadmap',
        '',
        'Track upcoming milestones and cross-platform parity.',
        '',
        'See [docs/PROJECT_MEMORY.md](docs/PROJECT_MEMORY.md) for architecture notes.',
      ].join('\n'),
    },
    'docs/PROJECT_MEMORY.md': {
      title: 'PROJECT_MEMORY.md',
      path: 'docs/PROJECT_MEMORY.md',
      content: [
        '# Project Memory',
        '',
        'Durable decisions and ecosystem invariants for AtrisAgent.',
      ].join('\n'),
    },
  };

  let changedFiles = [
    {
      path: 'apps/mobile/src/components/ChatView.tsx',
      status: 'modified' as const,
      additions: 24,
      deletions: 6,
    },
    {
      path: 'apps/mobile/src/components/PlanningBoardView.tsx',
      status: 'added' as const,
      additions: 120,
      deletions: 0,
    },
  ];

  const diffsByPath: Record<string, string> = {
    'apps/mobile/src/components/ChatView.tsx': [
      '@@ -120,6 +120,10 @@ export function ChatView() {',
      '-  const legacy = true;',
      '+  const supportsSnapshot = capabilities.includes("chatSnapshot");',
      '+  return <MessageBubble />;',
    ].join('\n'),
    'apps/mobile/src/components/PlanningBoardView.tsx': [
      '@@ -1,3 +1,5 @@',
      '+export function PlanningBoardView() {',
      '+  return <div>Planning Board</div>;',
      '+}',
    ].join('\n'),
  };

  const olderMessages = [
    {
      id: 'm-old-1',
      role: 'assistant' as const,
      text: 'Earlier context: initialized mobile workspace sync.',
      createdAt: '2026-12-01T14:30:00Z',
    },
  ];

  const snapshotMessages: Array<Record<string, unknown>> = [
    {
      id: 'm-user-1',
      role: 'user',
      text: 'Please review the mobile UI architecture and summarize next steps.\n\nAttached files (2):\n- "app.tsx": "apps/mobile/src/app.tsx"\n- "api.ts": "apps/mobile/src/api.ts"',
      createdAt: '2026-12-01T15:00:00Z',
    },
    {
      id: 'm-progress', role: 'assistant', text: 'Checking the mobile layout.',
    },
    {
      id: 'm-action', role: 'tool', toolName: 'read_file', text: 'Read ChatView.tsx',
    },
    {
      id: 'm-assistant-1',
      role: 'assistant',
      model: 'GPT Terra',
      createdAt: '2026-12-01T15:01:00Z',
      thinking:
        'Inspecting **ChatView**, **MissionView**, and **PlanningBoardView** for mobile parity.\n\n' +
        'Analyzing hidden reasoning trace details. '.repeat(1500),
      thinkingTokens: 342,
      text: [
        '## Mobile Architecture Summary',
        '',
        'All core surfaces are wired to typed RPCs. Review [docs/ROADMAP.md](docs/ROADMAP.md) for release scope:',
        '',
        '```ts',
        'const snapshot = await api.chatSnapshot(agentId);',
        '```',
        '',
        '| Surface | Capability | Status |',
        '| --- | --- | --- |',
        '| Chat | chatSnapshot | Ready |',
        '| Mission | missionGraph | Ready |',
        '| Planning | planningBoard | Ready |',
        '',
        '```mermaid',
        'flowchart LR',
        '  Mobile --> Relay --> Desktop',
        '```',
      ].join('\n'),
      tools: [
        {
          id: 'tool-1',
          name: 'run_tests',
          title: 'Run mobile unit checks',
          status: 'completed',
          output: '\x1b[32mPASS\x1b[0m src/components/MarkdownView.test.ts\r\n\x1b[36m4 tests passed\x1b[0m',
          subagent: 'worker-ui',
        },
        {
          id: 'tool-2',
          name: 'swarm_wait',
          title: 'Wait for worker updates',
          status: 'completed',
          output: 'All workers reported back.',
        },
      ],
    },
  ];

  // Mission Graph state
  const missionState = {
    missionId: 'o1',
    title: 'Build project',
    status: 'running',
    description: 'Coordinate mobile UI verification and release readiness.',
    tasks: [
      {
        id: 't1',
        title: 'Audit chat markdown',
        status: 'done' as const,
        assignee: 'ma-1',
        role: 'UI Auditor',
        route: 'ui-audit',
        description: 'Verify headings, tables, code blocks, and Mermaid cards.',
      },
      {
        id: 't2',
        title: 'Verify planning board',
        status: 'in-progress' as const,
        assignee: 'ma-2',
        role: 'Board Engineer',
        model: 'Claude Sonnet',
        dependencies: ['t1'],
        description: 'Test hierarchical sections, checklist toggles, and 409 conflicts.',
      },
      {
        id: 't3',
        title: 'Release sign-off',
        status: 'blocked' as const,
        assignee: 'ma-1',
        role: 'Release Lead',
        dependencies: ['t2'],
        description: 'Awaiting final approval gate.',
      },
    ],
    agents: [
      {
        id: 'ma-1',
        name: 'Nova',
        displayName: 'Nova (Auditor)',
        role: 'UI Auditor',
        status: 'working' as const,
        currentTaskId: 't1',
        statusMessage: 'Inspecting Light/Dark contrast.',
      },
      {
        id: 'ma-2',
        name: 'Orion',
        displayName: 'Orion (Builder)',
        role: 'Board Engineer',
        status: 'waiting' as const,
        currentTaskId: 't2',
        statusMessage: 'Waiting for schema confirmation.',
      },
    ],
    approvals: [
      {
        id: 'apr-1',
        title: 'Publish mobile release candidate',
        detail: 'Promote build 0.1.0-rc1 after E2E suite passes.',
        agentId: 'ma-2',
        risk: 'medium',
        status: 'pending' as 'pending' | 'approved' | 'rejected',
      },
    ],
    questions: [
      {
        id: 'mq-1',
        prompt: 'Which target environment should receive the RC build?',
        agentId: 'ma-2',
        options: [{ label: 'Staging' }, { label: 'Production' }],
        answered: false,
      },
    ],
    timeline: [
      {
        id: 'tl-1',
        timestamp: '2026-12-01T15:05:00Z',
        title: 'Mission started',
        actor: 'Coordinator',
      },
      {
        id: 'tl-2',
        timestamp: '2026-12-01T15:08:00Z',
        title: 'Completed Audit chat markdown',
        actor: 'Nova',
      },
    ],
  };

  // Planning Board state
  let planRevisionNum = 1;
  const getPlanRevision = () => `rev-${planRevisionNum}`;

  const boardSections = [
    {
      id: 'sec-checklist',
      title: 'Release Checklist',
      kind: 'checklist',
      summary: 'Core pre-release verification tasks.',
      items: [
        {
          id: 'item-chk-1',
          title: 'Verify mobile touch targets',
          status: 'in-progress',
          summary: 'Ensure all interactive controls meet 44px minimum.',
          body: '### Touch Target Audit\n\nAll buttons and chips must be at least `44px` tall.',
          tags: ['a11y', 'mobile'],
        },
        {
          id: 'item-chk-2',
          title: 'Run Playwright suite',
          status: 'done',
          summary: 'All specs green on iPhone & Pixel.',
        },
      ],
    },
    {
      id: 'sec-design',
      title: 'Design & Media',
      kind: 'section',
      summary: 'Visual assets and before/after comparisons.',
      children: [
        {
          id: 'sec-compare',
          title: 'Layout Refinements',
          kind: 'comparison',
          items: [
            {
              id: 'item-cmp-1',
              title: 'Header spacing polish',
              status: 'review',
              summary: 'Tighter mobile header alignment.',
              body: 'Updated header padding and icon button spacing for narrow viewports.',
              compare: {
                mode: 'side-by-side',
                before: 'Old header: 12px padding, wrapping title.',
                after: 'New header: 8px padding, single-line truncated title.',
              },
              source: 'apps/mobile/src/styles.css',
            },
          ],
        },
        {
          id: 'sec-gallery',
          title: 'Mockup Gallery',
          kind: 'gallery',
          items: [
            {
              id: 'item-gal-1',
              title: 'Board Card Preview',
              status: 'idea',
              summary: 'Preview thumbnail and oversized fallback.',
              media: [
                { path: 'assets/preview.png', label: 'Small Preview', alt: 'Small Preview' },
                { path: 'assets/huge-render.png', label: 'Full 4K Render', alt: 'Full 4K Render' },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'sec-research',
      title: 'Research Notes',
      kind: 'research',
      items: [
        {
          id: 'item-res-1',
          title: 'Offline reconnect strategy',
          status: 'blocked',
          summary: 'Blocked on relay heartbeat timeout tuning.',
          body: 'Investigating optimal exponential backoff for WebSocket reconnects.',
        },
      ],
    },
  ];

  const computeBoardSummary = () => {
    let totalItems = 0;
    let doneItems = 0;
    let inProgressItems = 0;
    let blockedItems = 0;
    const visit = (secs: typeof boardSections) => {
      for (const s of secs) {
        for (const it of s.items ?? []) {
          totalItems++;
          if (it.status === 'done') doneItems++;
          else if (it.status === 'in-progress') inProgressItems++;
          else if (it.status === 'blocked') blockedItems++;
        }
        if ((s as { children?: typeof boardSections }).children) {
          visit((s as { children: typeof boardSections }).children);
        }
      }
    };
    visit(boardSections);
    return { totalItems, doneItems, inProgressItems, blockedItems };
  };

  const findSectionById = (secs: typeof boardSections, id: string): (typeof boardSections)[number] | undefined => {
    for (const s of secs) {
      if (s.id === id) return s;
      const children = (s as { children?: typeof boardSections }).children;
      if (children) {
        const found = findSectionById(children, id);
        if (found) return found;
      }
    }
    return undefined;
  };

  const planExecutions: Array<{
    executionId: string;
    target: 'manual' | 'orchestrator';
    targetId: string;
    createdAt: string;
    boardRevision: string;
    planRevision: string;
  }> = [
    {
      executionId: 'exec-1',
      target: 'manual',
      targetId: 'a1',
      createdAt: '2026-12-01T14:50:00Z',
      boardRevision: 'rev-1',
      planRevision: 'p-rev-1',
    },
  ];

  let planChatState = {
    boardId: 'p1',
    status: 'idle',
    streaming: false,
    messages: [
      {
        id: 'pcm-1',
        role: 'assistant' as 'user' | 'assistant',
        text: 'I reviewed the Release plan and prepared a checklist update proposal.',
        createdAt: '2026-12-01T15:02:00Z',
      },
    ],
    proposals: [
      {
        id: 'prop-1',
        title: 'Add i18n smoke check',
        summary: 'Add a checklist item verifying Turkish and English labels.',
        status: 'pending' as 'pending' | 'applied' | 'dismissed',
      },
    ],
    approvals: [],
    questions: [],
    queue: [],
  };

  const docChunks: Record<string, string[]> = {
    'plan.md': [
      '# Release Plan\n\n## Overview\n\nShip the mobile update with full board, chat, and mission support.\n\n## Milestones\n\n- Milestone 1: Rich Chat\n- Milestone 2: Planning Board\n',
      '\n## Verification\n\nRun Playwright on iPhone and Android viewports before release.\n',
    ],
    'research/notes.md': [
      '# Research Notes\n\n## WebSocket Reconnect\n\nExponential backoff keeps battery usage low.\n',
    ],
  };

  const createModelsCatalog = [
    {
      id: 'model-1',
      name: 'GPT Terra',
      runtime: 'opencode',
      available: true,
      reasoning: ['medium', 'high'],
      defaultReasoning: 'high',
    },
    {
      id: 'model-2',
      name: 'Claude Sonnet',
      runtime: 'codex',
      available: true,
      reasoning: ['low', 'medium', 'high'],
      defaultReasoning: 'medium',
    },
  ];
  const plansList: Array<{
    id: string;
    title: string;
    status: string;
    pinned?: boolean;
    boardSummary?: ReturnType<typeof computeBoardSummary>;
  }> = [
    {
      id: 'p1',
      title: 'Release plan',
      status: 'in_progress',
      pinned: true,
      boardSummary: computeBoardSummary(),
    },
  ];
  const missionsList: Array<{ id: string; title: string; status: string }> = [
    { id: 'o1', title: 'Build project', status: 'running' },
  ];
  const createdChatMessages = new Map<string, typeof snapshotMessages>();
  let createCounter = 0;

  return {
    agents,
    getWorkspaces: () => [
      {
        id: 'w1',
        name: 'AtrisAgent',
        agents,
        plans: plansList,
        missions: missionsList,
      },
    ],
    bumpPlanRevision: () => {
      planRevisionNum += 1;
      return getPlanRevision();
    },
    handleRpc: async (method: string, params: Record<string, unknown>, commands: RemoteAgentCommands) => {
      if (method === 'createOptions') {
        return {
          runtimes: [
            { id: 'opencode', label: 'OpenCode', available: true, connected: true },
            { id: 'codex', label: 'Codex', available: true, connected: true },
            { id: 'claude-code', label: 'Claude Code', available: false, connected: false },
          ],
          models: createModelsCatalog,
          teamTemplates: [{ id: 'full-stack', name: 'Full Stack Team', description: 'Planner + Builder + QA' }],
          trustModes: ['ask', 'review', 'auto'],
          workModes: ['auto', 'research', 'plan', 'execute'],
          defaults: {
            runtime: 'opencode',
            modelId: 'model-1',
            teamTemplate: 'full-stack',
            trustProfile: 'review',
            workMode: 'auto',
          },
        };
      }
      if (method === 'createManual') {
        createCounter += 1;
        const workspaceId = String(params.workspaceId || 'w1');
        const catalogId = String(params.catalogId || 'model-1');
        const model = createModelsCatalog.find((m) => m.id === catalogId) ?? createModelsCatalog[0];
        const agentId = String(params.agentId || `a-new-${createCounter}`);
        const conversationId = String(params.conversationId || `c-new-${createCounter}`);
        const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : `Session ${createCounter}`;
        const initialPrompt = typeof params.initialPrompt === 'string' && params.initialPrompt.trim() ? params.initialPrompt.trim() : undefined;
        agents.push({
          id: agentId,
          conversationId,
          name: title,
          runtime: model.runtime,
          model: model.name,
          modelId: model.id,
          reasoning: typeof params.reasoning === 'string' ? params.reasoning : model.defaultReasoning,
          status: 'idle',
          summary: initialPrompt || 'New manual session.',
        });
        createdChatMessages.set(
          agentId,
          initialPrompt && initialPrompt !== 'uncertain'
            ? [{ id: `m-init-${createCounter}`, role: 'user', text: initialPrompt, createdAt: new Date().toISOString() }]
            : [],
        );
        return {
          workspaceId,
          conversationId,
          agentId,
          title,
          model: model.name,
          runtime: model.runtime,
          ...(initialPrompt ? { initialPromptSent: initialPrompt !== 'uncertain' } : {}),
        };
      }
      if (method === 'startMission') {
        createCounter += 1;
        const workspaceId = String(params.workspaceId || 'w1');
        const request = String(params.request || '').trim();
        const missionId = `o-new-${createCounter}`;
        const title = request.slice(0, 48) || `Mission ${createCounter}`;
        missionsList.push({ id: missionId, title, status: 'running' });
        return { workspaceId, missionId, title, status: 'running' };
      }
      if (method === 'createPlan') {
        createCounter += 1;
        const workspaceId = String(params.workspaceId || 'w1');
        const title = String(params.title || '').trim() || `Plan ${createCounter}`;
        const planId = String(params.id || `p-new-${createCounter}`);
        plansList.push({ id: planId, title, status: 'draft', boardSummary: computeBoardSummary() });
        return { workspaceId, planId, title, chatStarted: Boolean(params.initialPrompt) };
      }
      if (method === 'chatSnapshot') {
        const reqAgentId = String(params.agentId || 'a1');
        if (reqAgentId === 'a2') return {
          conversationId:'c2', workspaceId:'w1', agentId:'a2', status:'running',
          messages:[
            {id:'start', role:'user', text:'Review the layout'},
            {id:'interim', role:'assistant', text:'Checking the mobile layout.'},
            {id:'tools', role:'assistant', text:'', tools:[
              {id:'read', name:'read_file', summary:'ChatView.tsx', status:'running'},
            ]},
          ],
        };
        const createdMsgs = createdChatMessages.get(reqAgentId);
        if (createdMsgs) {
          const createdAgent = agents.find((a) => a.id === reqAgentId);
          return {
            conversationId: createdAgent?.conversationId ?? 'c-new',
            workspaceId: 'w1',
            agentId: reqAgentId,
            title: createdAgent?.name ?? 'New session',
            status: 'idle',
            truncated: false,
            capabilities: [...FULL_CAPABILITIES],
            steer: { canQueue: true, canSteer: true, canInterrupt: true, supportsDeliveryMode: true },
            inbox: [],
            swarm: { active: false, workers: [] },
            messages: createdMsgs,
          };
        }
        const limit = typeof params.limit === 'number' ? params.limit : 40;
        const allMsgs = limit > 40 ? [...olderMessages, ...snapshotMessages] : snapshotMessages;
        return {
          conversationId: 'c1',
          workspaceId: 'w1',
          agentId: reqAgentId,
          title: 'Builder',
          status: 'idle',
          truncated: limit <= 40,
          capabilities: [...FULL_CAPABILITIES],
          steer: { canQueue: true, canSteer: true, canInterrupt: true, supportsDeliveryMode: true },
          inbox: inboxItems,
          swarm: {
            active: true,
            title: 'Mobile QA Swarm',
            goal: { title: 'Mobile Parity', line: 'Keep native and Cross-CLI workers visible.' },
            threads: swarmThreads,
            workers: swarmWorkers,
            members: swarmWorkers,
          },
          messages: allMsgs,
        };
      }
      if (method === 'steerInbox') {
        const inboxId = String(params.inboxId || '');
        const item = inboxItems.find((i) => i.id === inboxId);
        inboxItems = inboxItems.filter((i) => i.id !== inboxId);
        if (item) {
          snapshotMessages.push({
            id: `m-steer-${Date.now()}`,
            role: 'user',
            text: item.title,
            createdAt: new Date().toISOString(),
          });
        }
        return { ok: true };
      }
      if (method === 'cancelInbox') {
        const inboxId = String(params.inboxId || '');
        inboxItems = inboxItems.filter((i) => i.id !== inboxId);
        return { ok: true };
      }
      if (method === 'markdownPreview') {
        const rawPath = String(params.path || '').replace(/^\.\//, '');
        const entry = markdownPreviews[rawPath];
        if (!entry) {
          throw new Error(`Markdown file not found: ${rawPath}`);
        }
        return entry;
      }
      if (method === 'workerApprovalsV1') {
        return { approvals: [] };
      }
      if (method === 'swarmBoard') {
        return {
          agentId: String(params.agentId || 'a1'),
          title: 'Mobile QA Swarm',
          goal: { title: 'Mobile Parity', line: 'Keep native and Cross-CLI workers visible.' },
          threads: swarmThreads,
          members: swarmWorkers,
          subagents: [],
          messages: [
            { id: 'bm-1', sender: 'ui-auditor', text: 'Touch targets look good.', time: '15:11' },
          ],
        };
      }
      if (method === 'subagentMessages') {
        const convId = String(params.conversationId || '');
        return subagentMessagesByWorker[convId] ?? [];
      }
      if (method === 'changesSummary') {
        return {
          workspaceId: 'w1',
          branch: 'feat/mobile-ui',
          files: changedFiles,
        };
      }
      if (method === 'changeFileDiff') {
        const filePath = String(params.path || '');
        return {
          path: filePath,
          diff: diffsByPath[filePath] ?? '@@ -1 +1 @@\n-old\n+new',
        };
      }
      if (method === 'resolveChange') {
        const filePath = String(params.path || '');
        changedFiles = changedFiles.filter((f) => f.path !== filePath);
        return { ok: true };
      }
      if (method === 'missionGraph') {
        const reqMissionId = String(params.missionId || 'o1');
        const createdMission = missionsList.find((m) => m.id === reqMissionId && m.id !== 'o1');
        if (createdMission) {
          return {
            ...missionState,
            missionId: createdMission.id,
            title: createdMission.title,
            status: createdMission.status,
          };
        }
        return missionState;
      }
      if (method === 'missionSend') {
        const text = String(params.text || '').trim();
        if (text) {
          missionState.timeline.push({
            id: `tl-${Date.now()}`,
            timestamp: new Date().toISOString(),
            title: `Directive: ${text}`,
            actor: 'User',
          });
        }
        return { ok: true };
      }
      if (method === 'replyMissionQuestion') {
        const qId = String(params.questionId || '');
        const q = missionState.questions.find((item) => item.id === qId);
        if (q) q.answered = true;
        return { ok: true };
      }
      if (method === 'decideApproval') {
        const aId = String(params.approvalId || '');
        const approved = params.approved === true || params.decision === 'approve';
        const apr = missionState.approvals.find((item) => item.id === aId);
        if (apr) apr.status = approved ? 'approved' : 'rejected';
        return { ok: true };
      }
      if (method === 'planBoard') {
        const reqPlanId = String(params.planId || 'p1');
        const createdPlan = plansList.find((p) => p.id === reqPlanId && p.id !== 'p1');
        const planTitle = createdPlan?.title ?? 'Release plan';
        return {
          board: {
            id: reqPlanId,
            title: planTitle,
            workspaceId: 'w1',
            sections: boardSections,
          },
          revision: getPlanRevision(),
          outline: {
            sections: boardSections.map((s) => ({ id: s.id, title: s.title, level: 2 })),
          },
          summary: {
            id: reqPlanId,
            title: planTitle,
            workspaceId: 'w1',
            ...computeBoardSummary(),
          },
          executions: planExecutions,
          files: [
            { path: 'plan.md', byteSize: 420, mimeType: 'text/markdown' },
            { path: 'research/notes.md', byteSize: 180, mimeType: 'text/markdown' },
          ],
          planUpdatedSinceLastRun: true,
        };
      }
      if (method === 'planBoardSection') {
        const secId = String(params.sectionId || '');
        const section = findSectionById(boardSections, secId);
        if (!section) throw new Error('Section not found');
        return { section };
      }
      if (method === 'planDocument') {
        const docPath = String(params.path || 'plan.md');
        const offset = typeof params.offset === 'number' ? params.offset : 0;
        const chunks = docChunks[docPath] ?? ['# Empty'];
        const fullText = chunks.join('');
        if (docPath === 'plan.md' && offset === 0) {
          return {
            path: docPath,
            content: chunks[0],
            hasMore: true,
          };
        }
        const remaining = fullText.slice(offset);
        return {
          path: docPath,
          content: remaining,
          hasMore: false,
        };
      }
      if (method === 'planBoardUpdate') {
        const expected = String(params.expectedRevision || '');
        if (expected !== getPlanRevision()) {
          throw new Error('409 revision_conflict: Board changed on desktop.');
        }
        const op = (params.op ?? {}) as Record<string, unknown>;
        if (op.type === 'setItemStatus') {
          const sec = findSectionById(boardSections, String(op.sectionId || ''));
          const item = sec?.items?.find((i) => i.id === String(op.itemId || ''));
          if (item && typeof op.status === 'string') {
            item.status = op.status;
          }
          planRevisionNum += 1;
        }
        return {
          board: {
            id: 'p1',
            title: 'Release plan',
            workspaceId: 'w1',
            sections: boardSections,
          },
          revision: getPlanRevision(),
        };
      }
      if (method === 'planMedia') {
        const mediaPath = String(params.path || '');
        if (mediaPath.includes('huge')) {
          return {
            path: mediaPath,
            mimeType: 'image/png',
            tooLarge: true,
            byteSize: 8_400_000,
          };
        }
        return {
          path: mediaPath,
          mimeType: 'image/png',
          dataUrl: TINY_PNG_DATA_URL,
          byteSize: 128,
        };
      }
      if (method === 'planChatState') {
        return planChatState;
      }
      if (method === 'planChatSend') {
        const text = String(params.text || '').trim();
        if (text) {
          planChatState = {
            ...planChatState,
            messages: [
              ...planChatState.messages,
              {
                id: `pcm-u-${Date.now()}`,
                role: 'user',
                text,
                createdAt: new Date().toISOString(),
              },
              {
                id: `pcm-a-${Date.now() + 1}`,
                role: 'assistant',
                text: `Noted: "${text}". Updated plan context.`,
                createdAt: new Date().toISOString(),
              },
            ],
          };
        }
        return planChatState;
      }
      if (method === 'planChatApply') {
        const propId = String(params.proposalId || '');
        planChatState = {
          ...planChatState,
          proposals: planChatState.proposals.map((p) =>
            p.id === propId ? { ...p, status: 'applied' } : p,
          ),
        };
        return planChatState;
      }
      if (method === 'planChatStop') {
        return { ok: true };
      }
      if (method === 'planHandoff') {
        const target = params.target === 'orchestrator' ? 'orchestrator' : 'manual';
        planExecutions.unshift({
          executionId: `exec-${Date.now()}`,
          target,
          targetId: target === 'manual' ? 'a1' : 'o1',
          createdAt: new Date().toISOString(),
          boardRevision: getPlanRevision(),
          planRevision: 'p-rev-2',
        });
        return {
          ok: true,
          targetId: target === 'manual' ? 'a1' : 'o1',
          conversationId: target === 'manual' ? 'c1' : undefined,
        };
      }
      if (method === 'setPermissions') {
        permissionMode = String(params.mode || permissionMode);
        return { accepted: true, mode: permissionMode };
      }
      if (method === 'controls') {
        return {
          preferredMode: permissionMode,
          autoApprove: { available: true, enabled: autoApprove },
          permissions: { available: true, mode: permissionMode, runtimeId: 'codex', revision: 1 },
          memory: {
            nodes: [{ id: 'note', title: 'Project decision', summary: 'Keep changes scoped to the workspace.' }],
          },
          questions: questionPending && params.agentId === 'a1'
            ? [
                {
                  id: 'question-1',
                  questions: [
                    {
                      header: 'Continue',
                      question: 'Should the agent continue?',
                      options: [{ label: 'Yes' }, { label: 'No' }],
                    },
                  ],
                },
              ]
            : [],
        };
      }
      if (method === 'replyQuestion') {
        questionPending = false;
        return { accepted: true };
      }
      if (method === 'setAutoApprove') {
        autoApprove = params.enabled === true;
        return { accepted: true };
      }
      if (method === 'send') {
        const res = await commands.send({
          id: String(params.id || ''),
          workspaceId: String(params.workspaceId || ''),
          conversationId: String(params.conversationId || ''),
          agentId: String(params.agentId || ''),
          text: String(params.text || ''),
        });
        return res;
      }
      return undefined;
    },
  };
}

const server = http.createServer((req, res) => {
  void (async () => {
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url || '/', 'http://127.0.0.1:4191');
    if (url.pathname === '/health') {
      res.end('{}');
      return;
    }

    if (url.pathname === '/fixture') {
      // Keep pool below relay's 12-peer-per-account limit while never evicting active workers (workers: 2).
      while (hosts.size >= 5) {
        const oldest = hosts.entries().next().value;
        if (!oldest) break;
        oldest[1].host.close();
        hosts.delete(oldest[0]);
      }

      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const queryCaps = url.searchParams.get('capabilities');
      const requestedCaps = Array.isArray(body.capabilities)
        ? body.capabilities.map(String)
        : queryCaps
          ? queryCaps.split(',').map((s) => s.trim()).filter(Boolean)
          : url.searchParams.get('full') === '1'
            ? [...FULL_CAPABILITIES]
            : [];
      const isFull = requestedCaps.length > 0;
      const customWorkspaces = Array.isArray(body.workspaces) ? body.workspaces : null;

      const pairing = createPairing('ws://127.0.0.1:4190/remote/v1/ws');
      const legacyAgent = {
        id: 'a1',
        conversationId: 'c1',
        name: 'Builder',
        runtime: 'opencode',
        model: 'GPT Terra',
        modelId: 'model-1',
        reasoning: 'high',
        status: 'idle',
      };
      const legacyMessages = [{ id: 'm1', role: 'assistant', text: 'Ready to continue the implementation.' }];
      let legacyAutoApprove = false;
      let legacyQuestionPending = true;

      const fullData = isFull ? createFullCapabilityData() : null;
      const state: HostState = {
        host: undefined!,
        devices: [],
        writes: 0,
        bumpPlanRevision: () => (fullData ? fullData.bumpPlanRevision() : 'rev-1'),
      };

      const commands = new RemoteAgentCommands({
        deliver: async (command) => {
          state.writes++;
          if (command.text === 'uncertain') throw new Error('Lost acknowledgment');
          legacyMessages.push({ id: command.id, role: 'user', text: command.text });
          legacyMessages.push({
            id: `${command.id}-reply`,
            role: 'assistant',
            text: 'The desktop received your message.',
          });
          return 'delivered';
        },
      });

      const host = new RemoteHost(
        pairing,
        async (method, params) => {
          if (method === 'session') {
            return {
              connected: true,
              desktopName: 'Test Desktop',
              ...(isFull ? { capabilities: requestedCaps } : {}),
            };
          }
          if (method === 'workspaces') {
            if (customWorkspaces) return customWorkspaces;
            return fullData
              ? fullData.getWorkspaces()
              : [
                  {
                    id: 'w1',
                    name: 'AtrisAgent',
                    agents: [legacyAgent],
                    plans: [{ id: 'p1', title: 'Release plan', status: 'draft' }],
                    missions: [{ id: 'o1', title: 'Build project', status: 'running' }],
                  },
                ];
          }
          if (method === 'planDetail') {
            return { content: '# Release plan\nShip the mobile update.', truncated: false };
          }
          if (method === 'missionDetail') {
            return {
              description: 'Build the project.',
              tasks: [{ id: 't1', title: 'Run tests', status: 'running', description: 'Verify changes.' }],
            };
          }
          if (method === 'messages') return legacyMessages;
          if (method === 'models') {
            return [
              {
                id: 'model-1',
                name: 'GPT Terra',
                runtime: 'opencode',
                available: true,
                selected: true,
                reasoning: ['medium', 'high'],
              },
            ];
          }
          if (method === 'setModel') {
            const target = fullData
              ? fullData.agents.find((a) => a.id === params.agentId) ?? fullData.agents[0]
              : legacyAgent;
            target.reasoning = String(params.reasoning);
            return target;
          }

          if (fullData) {
            const handled = await fullData.handleRpc(method, params, commands);
            if (handled !== undefined) return handled;
          }

          if (method === 'send') {
            return commands.send({
              id: String(params.id || ''),
              workspaceId: String(params.workspaceId || ''),
              conversationId: String(params.conversationId || ''),
              agentId: String(params.agentId || ''),
              text: String(params.text || ''),
            });
          }
          if (method === 'controls') {
            return {
              preferredMode: null,
              autoApprove: { available: true, enabled: legacyAutoApprove },
              memory: {
                nodes: [{ id: 'note', title: 'Project decision', summary: 'Keep changes scoped to the workspace.' }],
              },
              questions: legacyQuestionPending
                ? [
                    {
                      id: 'question-1',
                      questions: [
                        {
                          header: 'Continue',
                          question: 'Should the agent continue?',
                          options: [{ label: 'Yes' }, { label: 'No' }],
                        },
                      ],
                    },
                  ]
                : [],
            };
          }
          if (method === 'replyQuestion') {
            if (JSON.stringify(params.answers) !== JSON.stringify([['Yes']])) {
              throw new Error('Invalid test answer');
            }
            legacyQuestionPending = false;
            return { accepted: true };
          }
          if (method === 'setAutoApprove') {
            if (params.expectedEnabled !== legacyAutoApprove) throw new Error('Conflict');
            legacyAutoApprove = params.enabled === true;
            return { accepted: true };
          }
          throw new Error('Unsupported');
        },
        (devices) => {
          state.devices = devices;
        },
        (address) => new WebSocket(address) as unknown as SocketLike,
      );

      state.host = host;
      await host.connect('test-owner');
      hosts.set(pairing.hostId, state);
      res.end(JSON.stringify({ code: encodePairing(pairing), id: pairing.hostId }));
      return;
    }

    const hostActionMatch = url.pathname.match(/^\/hosts\/([^/]+)\/(drop-host|reconnect-host|bump-plan-rev)$/);
    if (hostActionMatch) {
      const hostId = decodeURIComponent(hostActionMatch[1]);
      const action = hostActionMatch[2];
      const hostState = hosts.get(hostId);
      if (!hostState) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      if (action === 'drop-host') {
        hostState.host.close();
        res.end(JSON.stringify({ ok: true, dropped: true }));
        return;
      }
      if (action === 'reconnect-host') {
        await hostState.host.connect('test-owner');
        res.end(JSON.stringify({ ok: true, reconnected: true }));
        return;
      }
      if (action === 'bump-plan-rev') {
        const revision = hostState.bumpPlanRevision();
        res.end(JSON.stringify({ ok: true, revision }));
        return;
      }
    }

    const state = hosts.get(url.searchParams.get('id') || '');
    if (!state) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    if (url.pathname === '/approve') {
      state.devices.forEach((device) => state.host.approve(device.id));
      res.end(JSON.stringify({ devices: state.devices }));
      return;
    }
    if (url.pathname === '/revoke') {
      state.devices.forEach((device) => state.host.disconnectDevice(device.id));
      res.end('{}');
      return;
    }
    if (url.pathname === '/stats') {
      res.end(JSON.stringify({ writes: state.writes, devices: state.devices }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  })().catch(() => {
    res.statusCode = 500;
    res.end('{}');
  });
});

server.listen(4191, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    for (const state of hosts.values()) state.host.close();
    void relay.close();
    server.close();
  });
}
