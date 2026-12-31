import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const endpoint = process.env.ATRIS_CONTROL_PLANE_URL || '';
const token = process.env.ATRIS_CONTROL_PLANE_TOKEN || '';
const runtimeToken = process.env.ATRIS_RUNTIME_TOKEN || '';
const workerOnly = token.startsWith('aw.');
const manual = workerOnly || process.env.ATRIS_MANUAL_COORDINATION === '1';

function assertLoopbackEndpoint(value) {
  const url = new URL(value);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || hostname !== '127.0.0.1') {
    throw new Error('Atris control-plane MCP bridge only connects to an HTTP loopback endpoint.');
  }
  return url.origin;
}

if (!endpoint || !token) {
  throw new Error('ATRIS_CONTROL_PLANE_URL and ATRIS_CONTROL_PLANE_TOKEN are required.');
}

const origin = assertLoopbackEndpoint(endpoint);
const server = new Server(
  { name: 'atris-control-plane', version: '0.3.0' },
  {
    capabilities: { tools: {} },
    ...(workerOnly ? {instructions:'Worker communication only. Ask the coordinator for clarification and wait for the matching answer.'} : manual
      ? {
          instructions: [
            'Coordinate with other agents in this workspace and follow capability-based hybrid delegation.',
            'Before editing shared files, check workspace state/messages, join, and claim exact workspace-relative paths. Stop on conflicts; release claims when done; never share source/secrets.',
            'Efficiency: use atris_batch to combine multi-step planning/board/workspace calls into 1 turn, board_read({compact:true}) or focusQuery to avoid reading whole boards, and atris_tools_find({name:"board_edit",describe:true}) for detailed metadata schemas.',
            'Hybrid delegation: use agent_list_models/agent_spawn/agent_await/agent_send_message/agent_read_messages/agent_list/agent_stop for cross-CLI execution, isolated builders, guaranteed model/account routing, approval control, or review/QA gates.',
          ].join(' '),
        }
      : {
          instructions: 'Capability-Based Hybrid Delegation: Use agent_spawn for cross-CLI workers, isolated builders, guaranteed model/account routing, or reviewer/QA gates; same-CLI informational research without those guarantees may use native subagents. Never merge directly; use request_workspace_apply after Reviewer and QA gates pass.',
        }),
  },
);

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const tools = [
  ...['agent_ask','agent_clarify','agent_report_blocker','agent_request_input'].map(name=>({
    name,description:name==='agent_request_input'?'Request a decision from your coordinator.':'Send a question to the mission coordinator. Use agent_wait_answer before proceeding.',
    inputSchema:{type:'object',properties:{question:{type:'string'},options:{type:'array',items:{type:'string'}},blocking:{type:'boolean'}},required:['question']},
  })),
  {name:'agent_wait_answer',description:'Wait up to 15 seconds for an answer.',inputSchema:{type:'object',properties:{questionId:{type:'string'},timeoutMs:{type:'integer',minimum:0,maximum:15000}},required:['questionId']}},
  {name:'agent_escalate',description:'Coordinator only. Forward a pending worker question only when user input is necessary.',inputSchema:{type:'object',properties:{questionId:{type:'string'}},required:['questionId']}},
  {name:'agent_questions',description:'Coordinator only. Check pending web worker questions for this mission.',inputSchema:{type:'object',properties:{}}},
  {name:'agent_answer',description:'Coordinator only. Reply to a question with one array of answers per prompt.',inputSchema:{type:'object',properties:{questionId:{type:'string'},answers:{type:'array',items:{type:'array',items:{type:'string'}}}},required:['questionId','answers']}},
  {
    name: 'agent_get_context',
    description: 'Read your server-bound mission identity, current task, active team, activity state, and unread coordination count.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_list',
    description: 'List agents in your current mission, including status, role, task, parent relationship and model when available.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_list_models',
    description: 'List connected CLIs and available models with their catalogId, runtimeType, displayName, supportedReasoning, and supportedRoles.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        cli: { type: 'string', description: 'Optional CLI filter (e.g. "codex", "claude_code", "antigravity", "opencode", "openai_compatible").' },
      },
    },
  },
  {
    name: 'agent_spawn',
    description: 'Delegate bounded work to a child agent. Atris enforces role, depth, parallelism, workspace isolation, and model-routing policy.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['builder', 'reviewer', 'researcher', 'qa'] },
        instruction: { type: 'string' },
        displayName: { type: 'string' },
        specialty: { type: 'string' },
        spawnReason: { type: 'string' },
        capabilities: { type: 'array', items: { type: 'string' } },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Optional upstream task IDs that must complete before this child runs.' },
        parentTaskId: { type: 'string', description: 'Optional parent task ID for DAG lineage.' },
        accessMode: { type: 'string', enum: ['read-only', 'workspace-write'], description: 'Workspace access mode (non-builder roles are always read-only).' },
        scope: {
          type: 'object',
          description: 'Structured scope boundaries for the child task brief.',
          properties: {
            allowedPaths: { type: 'array', items: { type: 'string' } },
            forbiddenPaths: { type: 'array', items: { type: 'string' } },
            nonGoals: { type: 'array', items: { type: 'string' } },
          },
        },
        deliverables: { type: 'array', items: { type: 'string' }, description: 'Expected concrete deliverables for the child task.' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria used to evaluate completion.' },
        artifactRefs: { type: 'array', items: { type: 'string' }, description: 'Relevant mission artifact IDs to attach to the brief.' },
        modelCatalogId: { type: 'string', description: 'Orchestrator-only route override. Other roles are routed by Atris policy.' },
        model: { type: 'string', description: 'Orchestrator-only natural-language model name or ID (e.g. "GPT 5.2 medium", "claude-opus-4-6", "gemini-4-neon"). Resolved against connected models.' },
        cli: { type: 'string', description: 'Orchestrator-only target CLI/runtime hint (e.g. "codex", "claude_code", "antigravity", "opencode", "openai_compatible").' },
        runtimeType: { type: 'string', description: 'Orchestrator-only alias for cli runtime hint.' },
        accountProfileId: { type: 'string', description: 'Orchestrator-only account route override.' },
        reasoningLevel: { type: 'string' },
        fallbackCatalogIds: { type: 'array', items: { type: 'string' } },
        routeSelectionMode: { type: 'string', enum: ['auto', 'prefer', 'fixed'] },
      },
      required: ['role', 'instruction'],
    },
  },
  {
    name: 'agent_send_message',
    description: 'Send a provider-independent coordination message to another agent in the same mission.',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string' },
        content: { type: 'string' },
        kind: { type: 'string', enum: ['message', 'handoff', 'review_request', 'summary'] },
        replyToMessageId: { type: 'string' },
      },
      required: ['toAgentId', 'content'],
    },
  },
  {
    name: 'agent_steer',
    description: 'Steer a running agent live when supported, or queue a durable follow-up directive and coordination message for another agent in the same mission.',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Target agent instance ID in the current mission.' },
        content: { type: 'string', description: 'Steering instruction or follow-up directive.' },
        urgent: { type: 'boolean', default: false, description: 'Mark the steering directive as urgent.' },
      },
      required: ['toAgentId', 'content'],
    },
  },
  {
    name: 'agent_stop',
    description: 'Stop/cancel a running agent in the current mission and mark its task cancelled. Allowed for the orchestrator or the agent parent.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target agent instance ID to stop.' },
        reason: { type: 'string', description: 'Optional audit reason for stopping the agent.' },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'agent_read_messages',
    description: 'Read messages addressed to your current agent identity. You cannot read another agent mailbox.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        unreadOnly: { type: 'boolean', default: true },
        markRead: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'agent_await',
    description: 'Wait for one or more agents in the same mission to complete, fail, or be cancelled. Maximum wait per call is 120 seconds. Returns terminal result summaries, errors, and artifact IDs.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        agentIds: { type: 'array', items: { type: 'string' }, maxItems: 8 },
        waitFor: { type: 'string', enum: ['all', 'any'], default: 'all' },
        timeoutMs: { type: 'number', minimum: 50, maximum: 120000 },
      },
    },
  },
  {
    name: 'agent_request_review',
    description: 'Ask an existing Reviewer or spawn an independent Reviewer for your work.',
    inputSchema: {
      type: 'object',
      properties: {
        reviewerAgentId: { type: 'string' },
        request: { type: 'string' },
        specialty: { type: 'string' },
        spawnReason: { type: 'string' },
        reasoningLevel: { type: 'string' },
      },
    },
  },
  {
    name: 'agent_handoff',
    description: 'Send a structured handoff to another same-mission agent and mark yourself waiting for that agent.',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string' },
        summary: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['toAgentId', 'summary'],
    },
  },
  {
    name: 'agent_report_progress',
    description: 'Report progress for your server-bound task. The task ID cannot be overridden by the model.',
    inputSchema: {
      type: 'object',
      properties: {
        progress: { type: 'string' },
        percentage: { type: 'number', minimum: 0, maximum: 100 },
        details: { type: 'object' },
      },
      required: ['progress'],
    },
  },
  {
    name: 'agent_attach_context',
    description: 'Record that a mission/task/research/artifact context source was attached to your agent context ledger.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string' },
        sourceType: { type: 'string' },
        sourceId: { type: 'string' },
        tokenEstimate: { type: 'number', minimum: 0 },
      },
      required: ['label', 'sourceType'],
    },
  },
  {
    name: 'task_revise',
    description: 'Orchestrator-only. Append structured revision findings to a Builder task and re-queue/retry it in its existing worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Target Builder task ID in the current mission.' },
        instruction: { type: 'string', description: 'Revision instruction explaining what must be fixed.' },
        findings: { type: 'array', items: { type: 'string' }, description: 'Optional concrete review/QA findings to address.' },
      },
      required: ['taskId', 'instruction'],
    },
  },
  {
    name: 'plan_mutate',
    description: 'Orchestrator-only. Mutate the active mission plan DAG by adding a task, cancelling a task, or adding a dependency edge.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add_task', 'cancel_task', 'add_dependency'] },
        title: { type: 'string', description: 'Task title (for add_task).' },
        description: { type: 'string', description: 'Task description/instruction (for add_task).' },
        role: { type: 'string', enum: ['builder', 'reviewer', 'researcher', 'qa'], description: 'Assigned role (for add_task).' },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Upstream task IDs (for add_task).' },
        parentTaskId: { type: 'string', description: 'Parent task ID (for add_task).' },
        accessMode: { type: 'string', enum: ['read-only', 'workspace-write'] },
        specialty: { type: 'string' },
        taskId: { type: 'string', description: 'Target task ID (for cancel_task or add_dependency).' },
        dependsOnTaskId: { type: 'string', description: 'Upstream dependency task ID (for add_dependency).' },
        reason: { type: 'string', description: 'Audit reason for the plan mutation.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'artifact_list',
    description: 'List durable artifacts produced in the current mission, optionally filtered by taskId or type.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional task ID filter.' },
        type: { type: 'string', description: 'Optional artifact type filter (e.g. diff, review_pack, test_report, log, report).' },
      },
    },
  },
  {
    name: 'artifact_read',
    description: 'Read a mission-scoped artifact by ID (bounded content size).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Durable artifact ID within the current mission.' },
        maxChars: { type: 'number', minimum: 256, maximum: 200000, description: 'Optional character limit for returned content.' },
      },
      required: ['artifactId'],
    },
  },
  {
    name: 'task_get_changed_files',
    description: 'Inspect changed files in a Builder task worktree via Atris WorktreeManager. Omit taskId to auto-resolve the upstream Builder task.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional Builder task ID in the current mission.' },
      },
    },
  },
  {
    name: 'task_get_diff',
    description: 'Read a bounded unified diff from a Builder task worktree via Atris WorktreeManager. Omit taskId to auto-resolve the upstream Builder task.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional Builder task ID in the current mission.' },
        path: { type: 'string', description: 'Optional relative file path within the worktree.' },
        maxChars: { type: 'number', minimum: 256, maximum: 200000, description: 'Optional max character count for the returned diff.' },
      },
    },
  },
  {
    name: 'request_workspace_apply',
    description: 'Orchestrator-only. Request deterministic workspace apply for a reviewed Builder candidate at its exact verified revision. Never executes a direct git merge; routes through Atris apply/approval gates.',
    inputSchema: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: 'Builder candidate task ID within the current mission.' },
        expectedRevision: { type: 'string', description: 'Exact Git commit SHA or persisted candidate revision that was reviewed and verified.' },
        summary: { type: 'string', description: 'Optional summary of verified changes for user/apply approval.' },
      },
      required: ['candidateId', 'expectedRevision'],
    },
  },
  {
    name: 'register_continuation_barrier',
    description: 'Orchestrator-only. Register a durable continuation barrier over delegated child attempt IDs so the coordinator resumes deterministically when children reach terminal state.',
    inputSchema: {
      type: 'object',
      properties: {
        coordinatorThreadId: { type: 'string', description: 'Coordinator execution thread ID owned by the current mission.' },
        childAttemptIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 64,
          description: 'Child attempt IDs to wait on.',
        },
        condition: {
          type: 'string',
          enum: ['all-terminal', 'any-terminal'],
          default: 'all-terminal',
          description: 'Barrier completion condition.',
        },
      },
      required: ['coordinatorThreadId', 'childAttemptIds'],
    },
  },
  {
    name: 'plan_board_update',
    description: 'Orchestrator-only. Persist structured plan board items and emit a redacted plan board update event.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
              role: { type: 'string' },
              taskId: { type: 'string' },
              attemptId: { type: 'string' },
              summary: { type: 'string' },
            },
            required: ['title'],
          },
          description: 'Structured plan board items.',
        },
        summary: { type: 'string', description: 'Optional summary of the plan board state.' },
      },
      required: ['items'],
    },
  },
  {
    name: 'workspace_get_rules',
    description: 'Read Atris workspace safety and agent concurrency policy for this runtime.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: { type: 'object', properties: {} },
  },
];

const manualTools = [
  ...tools.filter(tool => tool.name === 'workspace_get_rules'),
  ...['agent_status','agent_result'].map(name=>({name,description:'Read state/output of a managed worker.',inputSchema:{type:'object',properties:{agentId:{type:'string'}},required:['agentId']}})),
  {name:'workspace_get_state',description:'List active agents and file claims.',inputSchema:{type:'object',properties:{}}},
  {name:'workspace_join',description:'Announce your task summary to workspace agents.',inputSchema:{type:'object',properties:{summary:{type:'string'}},required:['summary']}},
  {name:'workspace_claim_paths',description:'Atomically claim workspace-relative paths before editing.',inputSchema:{type:'object',properties:{paths:{type:'array',items:{type:'string'}},intent:{type:'string'}},required:['paths','intent']}},
  {name:'workspace_release_paths',description:'Release file claims by ID.',inputSchema:{type:'object',properties:{claimIds:{type:'array',items:{type:'string'}}},required:['claimIds']}},
  {name:'workspace_send_message',description:'Message an agent or broadcast to workspace.',inputSchema:{type:'object',properties:{toAgentId:{type:'string'},body:{type:'string'}},required:['body']}},
  {name:'workspace_read_messages',description:'Read unread workspace messages.',inputSchema:{type:'object',properties:{}}},
  {
    name: 'agent_list_models',
    description: 'List connected CLIs and available models with catalogId and reasoning levels.',
    inputSchema: {
      type: 'object',
      properties: {
        cli: { type: 'string', description: 'Optional CLI filter (codex, claude_code, antigravity, opencode).' },
      },
    },
  },
  {
    name: 'agent_spawn',
    description: 'Spawn a cross-CLI subagent on any connected CLI/model (shown live in Swarm & Subagents).',
    inputSchema: {
      type: 'object',
      properties: {
        instruction: { type: 'string', description: 'Task prompt.' },
        role: { type: 'string', description: 'worker, builder, researcher, reviewer, or qa (default worker).' },
        name: { type: 'string', description: 'Short worker name.' },
        displayName: { type: 'string', description: 'Alias for name.' },
        model: { type: 'string', description: 'Model name, ID, or description.' },
        modelCatalogId: { type: 'string', description: 'Exact catalogId from agent_list_models.' },
        cli: { type: 'string', description: 'codex, claude_code, antigravity, opencode, or openai_compatible.' },
        runtimeType: { type: 'string', description: 'Alias for cli.' },
        reasoningLevel: { type: 'string', description: 'none, minimal, low, medium, high, xhigh, max.' },
        accessMode: { type: 'string', enum: ['read-only', 'workspace-write'], description: 'Workspace access mode.' },
        swarmTitle: { type: 'string', description: 'Optional Swarm bar title.' },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'agent_list',
    description: 'List spawned subagents with CLI, model, state, and latest output.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'agent_send_message',
    description: 'Message a spawned subagent by ID or name (wakes waiting workers).',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Subagent ID or worker name.' },
        content: { type: 'string', description: 'Message or instruction.' },
      },
      required: ['toAgentId', 'content'],
    },
  },
  {name:'agent_escalate',description:'Forward a pending worker question to desktop when user input is needed.',inputSchema:{type:'object',properties:{questionId:{type:'string'}},required:['questionId']}},
  {name:'agent_questions',description:'List pending questions from active workers.',inputSchema:{type:'object',properties:{}}},
  {name:'agent_answer',description:'Answer a worker question (one array of answers per prompt).',inputSchema:{type:'object',properties:{questionId:{type:'string'},answers:{type:'array',items:{type:'array',items:{type:'string'}}}},required:['questionId','answers']}},
  {
    name: 'agent_read_messages',
    description: 'Read replies and updates from spawned subagents.',
    inputSchema: {
      type: 'object',
      properties: {
        unreadOnly: { type: 'boolean', default: true },
        markRead: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'agent_await',
    description: 'Wait up to 20s for spawned subagent(s) to finish their turn.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Subagent ID or name.' },
        agentIds: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Multiple IDs or names.' },
        waitFor: { type: 'string', enum: ['all', 'any'], default: 'all' },
        timeoutMs: { type: 'number', minimum: 50, maximum: 20000 },
      },
    },
  },
  {
    name: 'agent_stop',
    description: 'Stop one running subagent (or all if agentId omitted).',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        reason: { type: 'string', description: 'Optional stop reason.' },
        cleanupInactive: { type: 'boolean', description: 'Also remove inactive workers.' },
      },
    },
  },
  {
    name: 'agent_cleanup',
    description: 'Remove inactive subagents from active roster.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Optional inactive subagent ID or name.' },
        includeArchived: { type: 'boolean', default: true, description: 'Also clear archived history.' },
      },
    },
  },
  {
    name: 'atris_batch',
    description: 'Run 1-12 Atris MCP calls in one turn (sequential with $steps.<id>.<path> refs or parallel). Use select/omitResult to filter intermediate data.',
    inputSchema: {
      type: 'object',
      properties: {
        parallel: { type: 'boolean', description: 'Run steps concurrently (no $steps refs).' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Step ID for $steps.<id> refs (default s1..sN).' },
              tool: { type: 'string', description: 'Atris MCP tool name.' },
              arguments: { type: 'object', description: 'Tool args; supports "$steps.<id>.<path>" refs.' },
              select: { type: 'array', items: { type: 'string' }, description: 'Dot-paths to keep in returned result.' },
              omitResult: { type: 'boolean', description: 'Omit step output from response (still usable via $steps).' },
              onError: { type: 'string', enum: ['stop', 'continue'] },
            },
            required: ['tool'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'atris_tools_find',
    description: 'Search available Atris/integration tools or fetch full schema/examples with describe:true.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        name: { type: 'string' },
        describe: { type: 'boolean' },
      },
    },
  },
  {
    name: 'atris_tool_call',
    description: 'Call a discovered tool by name with arguments.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['name'],
    },
  },
];
server.setRequestHandler(ListToolsRequestSchema, async () => {
  try {
    const response = await fetch(`${origin}${manual ? '/api/internal/manual-coordination/call' : '/api/internal/control-plane/call'}`, {
      method:'POST', headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(runtimeToken ? {'X-Atris-Runtime-Token':runtimeToken} : {})},
      body:JSON.stringify({tool:'integration_list'}), signal:AbortSignal.timeout(8_000),
    });
    const payload = await response.json();
    if (response.ok && payload?.result && typeof payload.result === 'object' && !Array.isArray(payload.result) && payload.result.replaceBaseTools === true && Array.isArray(payload.result.tools)) {
      return { tools: payload.result.tools };
    }
    return { tools: workerOnly ? [] : [...(manual ? manualTools : tools), ...(response.ok && Array.isArray(payload?.result) ? payload.result : [])] };
  } catch { return { tools: workerOnly ? [] : manual ? manualTools : tools }; }
});

async function manualHeartbeat() {
  try {
    await fetch(`${origin}/api/internal/manual-coordination/call`, {method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(runtimeToken ? {'X-Atris-Runtime-Token':runtimeToken} : {})},body:JSON.stringify({tool:'heartbeat'}),signal:AbortSignal.timeout(5000)});
  } catch { /* A later heartbeat can recover until the lease expires. */ }
}
if (manual && !workerOnly) {
  void manualHeartbeat();
  const heartbeat = setInterval(manualHeartbeat, 20_000);
  heartbeat.unref();
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const controller = new AbortController();
  const toolArgs = request.params.arguments || {};
  const effectiveToolName = request.params.name === 'atris_tool_call' && typeof toolArgs.name === 'string'
    ? toolArgs.name.trim()
    : request.params.name;
  const requestTimeoutMs = effectiveToolName === 'agent_await' || effectiveToolName === 'atris_batch' || (manual && /^(workspace_|asset_|mission_|plan_|planning_|board_)/.test(effectiveToolName))
    ? 130_000
    : effectiveToolName.startsWith('github__')
      ? 65_000
      : 30_000;
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    let targetPath = manual ? '/api/internal/manual-coordination/call' : '/api/internal/control-plane/call';
    let requestBody;
    if (!manual && request.params.name === 'register_continuation_barrier') {
      targetPath = '/internal/control-plane/continuation-barrier';
      requestBody = toolArgs;
    } else if (!manual && request.params.name === 'plan_board_update') {
      targetPath = '/internal/control-plane/plan-board';
      requestBody = toolArgs;
    } else if (request.params.name.startsWith('github__')) {
      requestBody = { tool: 'integration_call', arguments: { name: request.params.name, arguments: toolArgs } };
    } else {
      requestBody = { tool: request.params.name, arguments: toolArgs };
    }

    const response = await fetch(`${origin}${targetPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(runtimeToken ? { 'X-Atris-Runtime-Token': runtimeToken } : {}),
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }));
    if (!response.ok || payload?.ok === false) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: payload?.error || `HTTP ${response.status}` }) }],
      };
    }
    if (request.params.name.startsWith('github__')) return payload.result;
    return {
      content: [{ type: 'text', text: JSON.stringify(payload.result ?? null) }],
    };
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? 'Atris control-plane request timed out.'
      : error?.message || String(error);
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message }) }] };
  } finally {
    clearTimeout(timer);
  }
});

await server.connect(new StdioServerTransport());
