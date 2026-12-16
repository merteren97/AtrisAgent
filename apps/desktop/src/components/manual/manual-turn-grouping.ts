import type { ManualMessage, ManualQuestion, ManualToolItem } from '@/stores/manual-store';

export interface ManualTurnProcessStep {
  id: string;
  thinking?: string;
  thinkingTokens?: number;
  tools?: ManualToolItem[];
  interimText?: string;
}

export type GroupedManualTurn =
  | {
      kind: 'message';
      key: string;
      anchorId: string;
      message: ManualMessage;
    }
  | {
      kind: 'assistant_turn';
      key: string;
      firstMessageId: string;
      lastMessageId: string;
      anchorId: string;
      message: ManualMessage;
      processSteps: ManualTurnProcessStep[];
      text: string;
      model?: string;
      allTools: ManualToolItem[];
      question?: ManualQuestion;
      failed?: boolean;
    };

function findPrimaryTextIndex(group: ManualMessage[]): number {
  let lastTextIndex = -1;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    if (group[i].text.trim().length > 0) {
      lastTextIndex = i;
      break;
    }
  }
  if (lastTextIndex < 0 || lastTextIndex === group.length - 1) {
    return lastTextIndex;
  }
  // If tools ran after the last text message, keep that text chronologically inside the step rail as interim narrative.
  const hasToolsAfterText = group.slice(lastTextIndex + 1).some((msg) => Boolean(msg.tools?.length));
  return hasToolsAfterText ? -1 : lastTextIndex;
}

function buildAssistantTurnGroup(group: ManualMessage[]): GroupedManualTurn {
  const firstMessage = group[0];
  const lastMessage = group[group.length - 1];
  const primaryTextIndex = findPrimaryTextIndex(group);
  const text = primaryTextIndex >= 0 ? group[primaryTextIndex].text : '';

  const processSteps: ManualTurnProcessStep[] = [];
  const allTools: ManualToolItem[] = [];

  for (let i = 0; i < group.length; i += 1) {
    const msg = group[i];
    const thinking = msg.thinking?.trim() ? msg.thinking : undefined;
    const thinkingTokens = thinking ? msg.thinkingTokens : undefined;
    const tools = msg.tools?.length ? msg.tools : undefined;
    const interimText = i !== primaryTextIndex && msg.text.trim() ? msg.text : undefined;

    if (tools) {
      allTools.push(...tools);
    }

    if (thinking || tools || interimText) {
      processSteps.push({
        id: msg.id,
        ...(thinking ? { thinking } : {}),
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
        ...(tools ? { tools } : {}),
        ...(interimText ? { interimText } : {}),
      });
    }
  }

  let model: string | undefined;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    const candidate = group[i].model?.trim();
    if (candidate) {
      model = candidate;
      break;
    }
  }

  return {
    kind: 'assistant_turn',
    key: firstMessage.id,
    firstMessageId: firstMessage.id,
    lastMessageId: lastMessage.id,
    anchorId: lastMessage.id,
    message: lastMessage,
    processSteps,
    text,
    ...(model ? { model } : {}),
    allTools,
    ...(lastMessage.question ? { question: lastMessage.question } : {}),
    ...(group.some((msg) => msg.failed) ? { failed: true } : {}),
  };
}

/**
 * Resolves React keys for grouped turns so both pagination prepends (stable lastMessageId)
 * and live tail streaming (stable firstMessageId) keep existing DOM nodes mounted.
 */
export function resolveStableTurnKeys(
  turns: GroupedManualTurn[],
  prevMap: Map<string, string>,
): { keys: string[]; nextMap: Map<string, string> } {
  const nextMap = new Map<string, string>();
  const keys = turns.map((turn, index) => {
    if (turn.kind === 'message') {
      return turn.key;
    }
    const existing = prevMap.get(`first:${turn.firstMessageId}`) ?? prevMap.get(`last:${turn.lastMessageId}`);
    const resolved = existing ?? (index < turns.length - 1 ? turn.anchorId : turn.key);
    nextMap.set(`first:${turn.firstMessageId}`, resolved);
    nextMap.set(`last:${turn.lastMessageId}`, resolved);
    return resolved;
  });
  return { keys, nextMap };
}

/**
 * Coalesces consecutive assistant steps between user/tool/question/failed/model boundaries
 * into a single visual turn while preserving chronological steps and deterministic React keys.
 */
export function groupManualMessagesIntoTurns(messages: ManualMessage[]): GroupedManualTurn[] {
  const result: GroupedManualTurn[] = [];
  let activeGroup: ManualMessage[] = [];
  let activeGroupModel: string | undefined;

  const flush = () => {
    if (activeGroup.length === 0) return;
    result.push(buildAssistantTurnGroup(activeGroup));
    activeGroup = [];
    activeGroupModel = undefined;
  };

  for (const msg of messages) {
    if (msg.role !== 'assistant') {
      flush();
      result.push({ kind: 'message', key: msg.id, anchorId: msg.id, message: msg });
      continue;
    }

    // Question cards and failed error messages must remain visible outside any collapsed activity rail.
    if (msg.question || msg.failed) {
      flush();
      result.push(buildAssistantTurnGroup([msg]));
      continue;
    }

    const nextModel = msg.model?.trim() || undefined;
    if (activeGroup.length > 0 && activeGroupModel && nextModel && activeGroupModel !== nextModel) {
      flush();
    }

    activeGroup.push(msg);
    if (!activeGroupModel && nextModel) {
      activeGroupModel = nextModel;
    }
  }

  flush();
  return result;
}
