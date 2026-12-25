type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function resolveSessionId(record: JsonObject | undefined): string {
  if (!record) return '';
  if (typeof record.sessionID === 'string' && record.sessionID) return record.sessionID;
  if (typeof record.sessionId === 'string' && record.sessionId) return record.sessionId;
  return '';
}

function resolveErrorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  const errObj = object(value);
  if (typeof errObj?.message === 'string' && errObj.message.trim()) return errObj.message;
  return fallback;
}

/** Convert a session-scoped v2 event into the adapter's internal event format. */
export function normalizeV2Event(raw: unknown, toolName?: string) {
  const event = object(raw);
  const data = object(event?.data);
  if (!event || !data) return;

  if (event.type === 'form.created' || event.type === 'form.replied' || event.type === 'form.cancelled') {
    const form = object(data.form) || data;
    const sessionID = resolveSessionId(form) || resolveSessionId(data);
    const id = typeof form.id === 'string' ? form.id : (typeof data.id === 'string' ? data.id : '');
    if (!sessionID || !id) return;

    if (event.type === 'form.created') {
      if (!Array.isArray(form.fields)) return;
      return {
        type: 'form.created',
        properties: {
          sessionID,
          id,
          title: typeof form.title === 'string' ? form.title : 'Question',
          fields: form.fields,
        },
      };
    }

    if (event.type === 'form.replied') {
      const answers = Array.isArray(data.answers)
        ? data.answers
        : Array.isArray(form.answers) ? form.answers : [];
      const answer = data.answer !== undefined ? data.answer : form.answer;
      return {
        type: 'question.replied',
        properties: {
          sessionID,
          requestID: id,
          answers,
          ...(answer !== undefined ? { answer } : {}),
        },
      };
    }

    return {
      type: 'question.rejected',
      properties: { sessionID, requestID: id },
    };
  }

  const sessionID = resolveSessionId(data);
  if (!sessionID) return;
  const wrap = (type: string, fields: JsonObject = {}) => ({ type, properties: { sessionID, ...fields } });

  switch (event.type) {
    case 'session.text.delta':
    case 'session.reasoning.delta': {
      if (typeof data.delta !== 'string' || !data.delta) return;
      const partID = typeof data.partID === 'string' && data.partID
        ? data.partID
        : (typeof data.partId === 'string' && data.partId ? data.partId : undefined);
      const messageID = typeof data.messageID === 'string' && data.messageID
        ? data.messageID
        : (typeof data.messageId === 'string' && data.messageId ? data.messageId : undefined);
      const part: JsonObject = {
        type: event.type === 'session.text.delta' ? 'text' : 'reasoning',
        ...(partID ? { id: partID } : {}),
      };
      return wrap('message.part.updated', {
        delta: data.delta,
        part,
        ...(partID ? { partID } : {}),
        ...(messageID ? { messageID } : {}),
      });
    }
    case 'session.tool.called':
    case 'session.tool.success':
    case 'session.tool.failed': {
      if (typeof data.id !== 'string' || !data.id) return;
      const resolvedTool = (typeof data.tool === 'string' && data.tool)
        || (typeof data.name === 'string' && data.name)
        || toolName;
      const state = event.type === 'session.tool.called' ? { status: 'running', input: object(data.input) }
        : event.type === 'session.tool.success' ? { status: 'completed', output: data.content }
        : { status: 'error', error: resolveErrorMessage(data.error, 'OpenCode tool failed') };
      return wrap('message.part.updated', { part: { type: 'tool', id: data.id, tool: resolvedTool, state } });
    }
    case 'permission.asked': {
      const action = (typeof data.action === 'string' && data.action)
        || (typeof data.permission === 'string' && data.permission)
        || (typeof data.type === 'string' && data.type)
        || '';
      if (typeof data.id !== 'string' || !data.id || !action) return;
      const title = data.message !== undefined ? data.message : data.title;
      return wrap('permission.asked', { id: data.id, type: action, title, metadata: data.metadata });
    }
    case 'session.usage.updated':
      // These are session totals. Replace the previous snapshot under the same key.
      return wrap('message.updated', { info: { id: sessionID, tokens: data.tokens, cost: data.cost } });
    case 'session.execution.succeeded':
      return wrap('session.idle');
    case 'session.execution.failed':
      return wrap('session.error', { error: resolveErrorMessage(data.error, 'OpenCode session failed') });
    case 'session.execution.interrupted':
      return wrap('session.error', { error: typeof data.reason === 'string' ? `OpenCode session interrupted (${data.reason})` : 'OpenCode session interrupted' });
  }
}
