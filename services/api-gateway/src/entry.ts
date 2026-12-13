import { CoordinationMCP, getControlPlaneBridgeScriptPath } from '@atris-agent-code/coordination-mcp';
import { configureRuntimeControlPlaneBridge } from '@atris-agent-code/runtime-host';
import { app, server, eventBus, workspaceManager, orchestrator, runtimeHost, shutdownCoordinator, startupRecovery, startBackgroundStartupRecovery, db, manualConversationStore, planningStore } from './index';
import { ControlPlaneGrantRegistry } from './control-plane-grants';
import { installControlPlaneRoutes } from './control-plane-router';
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
const grants = new ControlPlaneGrantRegistry();
const manualIntegrations = new ManualIntegrationGateway(new IntegrationBroker(async call => call.integrationId === 'github'), readGithubCliToken);
const missionIntegrations = new ManualIntegrationGateway(new IntegrationBroker(async call => call.integrationId === 'github'), readGithubCliToken);
manualCoordination.setIntegrationGateway(manualIntegrations);

installControlPlaneRoutes(app, {
  coordination,
  eventBus,
  workspaceManager,
  grants,
  integrations: missionIntegrations,
  planningStore,
  runtimeHost,
  orchestrator,
  db,
});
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
