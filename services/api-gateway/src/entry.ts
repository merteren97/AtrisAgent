import { CoordinationMCP, getControlPlaneBridgeScriptPath } from '@atris-agent-code/coordination-mcp';
import { configureRuntimeControlPlaneBridge } from '@atris-agent-code/runtime-host';
import { app, server, missionQuestions, eventBus, workspaceManager, orchestrator, runtimeHost, shutdownCoordinator, startupRecovery, startBackgroundStartupRecovery, db, manualConversationStore, planningStore, sharedPlanSync, executionStore, liveCoordinatorV4 } from './index';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import { installControlPlaneRoutes, type ControlPlaneServices, type PlanBoardUpdateRecord } from './control-plane-router';
import { installProjectMemoryRoutes } from './project-memory-routes';
import { installManualMemoryRoutes } from './manual-memory-routes';
import { installManualCoordinationRoutes, manualCoordination } from './manual-coordination';
import { IntegrationBroker } from './integration-broker';
import { ManualIntegrationGateway } from './manual-integration-gateway';
import { readGithubCliToken } from './github-connection';
import {
  emitRuntimeReady,
  gatewayOrigin,
  gatewayVersion,
  resolveGatewayPort,
  runtimeTokenFromEnvironment,
  startParentWatchdog,
} from './runtime-protocol';

const PORT = resolveGatewayPort();
const runtimeToken = runtimeTokenFromEnvironment();

const coordination = new CoordinationMCP({
  workspaceManager,
  orchestrator,
  eventBus,
  db,
  workspacePath: process.cwd(),
});
const grants = new ControlPlaneGrantRegistry(missionQuestions);
const manualIntegrations = new ManualIntegrationGateway(new IntegrationBroker(async call => call.integrationId === 'github'), readGithubCliToken);
const missionIntegrations = new ManualIntegrationGateway(new IntegrationBroker(async call => call.integrationId === 'github'), readGithubCliToken);
manualCoordination.setIntegrationGateway(manualIntegrations);
manualCoordination.rules = () => coordination.getWorkspaceRules();

const controlPlaneServices: ControlPlaneServices = {
  missionQuestions,
  coordination,
  eventBus,
  workspaceManager,
  grants,
  integrations: missionIntegrations,
  planningStore,
  sharedPlanSync,
  runtimeHost,
  orchestrator,
  db,
  executionStore,
  onContinuationBarrierRegistered: (result) => {
    liveCoordinatorV4.scheduleBarrierContinuation(result);
  },
  onPlanBoardUpdate: (update: PlanBoardUpdateRecord) => {
    const thread = executionStore.getExecutionThread(update.agentInstanceId);
    if (thread && thread.mode === 'orchestrator' && thread.missionId === update.missionId) {
      liveCoordinatorV4.planBoardUpdate(thread.id, {
        summary: update.summary,
        items: update.items as any,
      });
    }
  },
};
installControlPlaneRoutes(app, controlPlaneServices);
installManualCoordinationRoutes(app, manualConversationStore);

const projectMemory = orchestrator.getProjectMemoryService();
if (projectMemory) {
  installManualMemoryRoutes(app, manualConversationStore, { memory: projectMemory, workspaceManager });
  installProjectMemoryRoutes(app, {
    memory: projectMemory,
    workspaceManager,
  });
}

function configureBridgeForListeningServer(): string | undefined {
  const address = server.address();
  if (!address || typeof address === 'string') return undefined;
  const origin = gatewayOrigin(address.port);
  manualCoordination.configure({ endpoint: origin, script: getControlPlaneBridgeScriptPath() });
  configureRuntimeControlPlaneBridge({
    endpoint: origin,
    bridgeScriptPath: getControlPlaneBridgeScriptPath(),
    runtimeToken,
    issueGrant: (context) => grants.issue(context),
    revokeAgent: (agentInstanceId) => { grants.revokeAgent(agentInstanceId); void missionIntegrations.revokeAgent(agentInstanceId).catch(() => undefined); },
  });
  liveCoordinatorV4.configureProductionRuntime({
    grants,
    controlPlaneEndpoint: origin,
    controlPlaneBridgeScriptPath: getControlPlaneBridgeScriptPath(),
    controlPlaneServices,
    runtimeToken,
    spawnChildWorker: async (input) => {
      const task = await workspaceManager.createTask({
        id: input.taskId,
        missionId: input.missionId,
        planId: input.coordinatorThreadId,
        title: input.name,
        description: input.instruction,
        assignedRole: input.role,
        priority: 'medium',
        requiredCapabilities: [],
        dependsOn: [],
      });
      const timestamp = new Date().toISOString();
      const unsubDone = eventBus.on('task_completed', (ev: any) => {
        if (ev?.missionId !== input.missionId || ev?.taskId !== task.id) return;
        unsubDone();
        unsubFail();
        liveCoordinatorV4.notifyChildAttemptTerminal({
          coordinatorThreadId: input.coordinatorThreadId,
          missionId: input.missionId,
          attemptId: input.attemptId,
          status: 'completed',
          resultSummary: typeof ev?.result === 'string' ? ev.result : 'Worker task completed.',
        });
      });
      const unsubFail = eventBus.on('task_failed', (ev: any) => {
        if (ev?.missionId !== input.missionId || ev?.taskId !== task.id) return;
        if (ev?.retryable === true || ev?.willRetry === true) return;
        void (async () => {
          const current = await workspaceManager.getTask(task.id).catch(() => null);
          if (current && ['planned', 'ready', 'claimed', 'running'].includes(String(current.status))) {
            return;
          }
          unsubDone();
          unsubFail();
          liveCoordinatorV4.notifyChildAttemptTerminal({
            coordinatorThreadId: input.coordinatorThreadId,
            missionId: input.missionId,
            attemptId: input.attemptId,
            status: 'failed',
            error: typeof ev?.error === 'string' ? ev.error : 'Worker task failed.',
          });
        })();
      });
      eventBus.emit({
        id: `v4-task-created:${task.id}`,
        type: 'task_created',
        missionId: input.missionId,
        taskId: task.id,
        planId: input.coordinatorThreadId,
        title: input.name,
        description: input.instruction,
        assignedRole: input.role,
        timestamp,
      } as any);
      return {
        taskId: task.id,
        attemptId: input.attemptId,
        worktreePath: input.isolation === 'worktree' ? task.worktreeId : null,
      };
    },
  });
  return origin;
}

let controlPlaneCleared = false;
const clearControlPlane = () => {
  if (controlPlaneCleared) return;
  controlPlaneCleared = true;
  grants.clear();
  manualCoordination.configure(undefined);
  configureRuntimeControlPlaneBridge(undefined);
};
shutdownCoordinator.addCleanup(clearControlPlane);
shutdownCoordinator.addCleanup(async () => { manualCoordination.setIntegrationGateway(undefined); await manualIntegrations.closeAll(); });
shutdownCoordinator.addCleanup(async () => { await missionIntegrations.closeAll(); });

const stopParentWatchdog = startParentWatchdog({
  onParentExit: () => { void shutdownCoordinator.shutdown('parent-exit'); },
});
const handleShutdownSignal = () => { void shutdownCoordinator.shutdown('process-signal'); };
if (process.env.NODE_ENV !== 'test') {
  process.once('SIGINT', handleShutdownSignal);
  process.once('SIGTERM', handleShutdownSignal);
}
server.on('close', () => {
  stopParentWatchdog();
  clearControlPlane();
  process.off('SIGINT', handleShutdownSignal);
  process.off('SIGTERM', handleShutdownSignal);
});

async function bootstrap(): Promise<void> {
  try {
    await startupRecovery;
  } catch (error) {
    console.error('[API-Gateway] Startup recovery failed:', error);
    await shutdownCoordinator.shutdown('startup-recovery-failed');
    return;
  }

  if (!shutdownCoordinator.shuttingDown && !server.listening) {
    server.listen(PORT, '127.0.0.1', () => {
      const origin = configureBridgeForListeningServer();
      const ready = emitRuntimeReady(server, gatewayVersion());
      const actualOrigin = ready?.origin || origin || `http://127.0.0.1:${PORT}`;
      console.log(`[API-Gateway] Server running on ${actualOrigin}`);
      console.log(`[API-Gateway] Native CLI control plane ready through session-scoped MCP grants`);
      console.log(`[API-Gateway] WebSocket stream ready at ${actualOrigin.replace(/^http:/, 'ws:')}/ws/events`);
      console.log(`[API-Gateway] SSE event stream ready at ${actualOrigin}/api/events/stream`);
      void startBackgroundStartupRecovery();
    });
  } else {
    configureBridgeForListeningServer();
    emitRuntimeReady(server, gatewayVersion());
  }
}

void bootstrap();

export { coordination, grants };
