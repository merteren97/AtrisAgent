import type { RemoteMessageDelivery, RemoteMessageHost } from './remote-agent-commands';

export interface RemoteAgentHostDependencies {
  conversations(workspaceId: string): Promise<Array<{ id: string; workspaceId: string; agents: Array<{ id: string; conversationId: string; runtimeType?: string }> }>>;
  terminalStatus(agentId: string): Promise<{ status: string; inputReady?: boolean | null }>;
  writeMessage(agentId: string, text: string): Promise<void>;
  codexActivity?: (agentId: string) => Promise<{ state: string; steerTurnId?: string }>;
  sendPrompt?: (agentId: string, text: string, delivery: RemoteMessageDelivery, expectedTurnId?: string) => Promise<unknown>;
}

/** Binds remote message delivery to an existing manual conversation and live terminal or API runtime. */
export function createRemoteAgentHost(dependencies: RemoteAgentHostDependencies): RemoteMessageHost {
  return {
    async deliver(command) {
      const conversations = await dependencies.conversations(command.workspaceId);
      const conversation = conversations.find(item => item.id === command.conversationId && item.workspaceId === command.workspaceId);
      const agent = conversation?.agents.find(item => item.id === command.agentId && item.conversationId === command.conversationId);
      if (!agent) return 'unavailable';

      const delivery = command.delivery ?? 'auto';
      if (agent.runtimeType === 'codex' && dependencies.codexActivity) {
        if (delivery === 'queue') return 'unavailable';
        const terminal = await dependencies.terminalStatus(command.agentId);
        if (terminal.status !== 'open' || terminal.inputReady === false) return 'unavailable';
        const activity = await dependencies.codexActivity(command.agentId);
        if (activity.state === 'working' && activity.steerTurnId && dependencies.sendPrompt) {
          await dependencies.sendPrompt(command.agentId, command.text, 'steer', activity.steerTurnId);
        } else if (delivery === 'auto' && ['ready', 'completed'].includes(activity.state)) {
          await dependencies.writeMessage(command.agentId, command.text);
        } else {
          return 'unavailable';
        }
        return 'delivered';
      }
      if (dependencies.sendPrompt && (agent.runtimeType === 'opencode' || delivery === 'queue' || delivery === 'steer')) {
        await dependencies.sendPrompt(command.agentId, command.text, delivery);
        return 'delivered';
      }
      if (delivery !== 'auto') return 'unavailable';

      const terminal = await dependencies.terminalStatus(command.agentId);
      if (terminal.status !== 'open' || terminal.inputReady === false) return 'unavailable';
      await dependencies.writeMessage(command.agentId, command.text);
      return 'delivered';
    },
  };
}
