export type CodexSendDecision =
  | { action: 'status_unavailable' }
  | { action: 'starting_error' }
  | { action: 'steer'; steerTurnId: string }
  | { action: 'enqueue' }
  | { action: 'direct'; rpcReady: boolean };

export type CodexQueuedDispatchDecision =
  | { action: 'keep_queued' }
  | { action: 'steer'; steerTurnId: string }
  | { action: 'direct'; rpcReady: boolean };

export const isCodexRpcReady = (state?: string): boolean => state === 'ready' || state === 'completed';
export const isCodexRpcLive = (state?: string): boolean =>
  state === 'ready' || state === 'completed' || state === 'working';

/**
 * Decides how a new user message in Manual Chat should be delivered to Codex.
 *
 * - If `/activity` failed (`freshState === undefined`): queue if cached state says
 *   Codex is busy; otherwise fail closed with `status_unavailable` so the draft stays intact.
 * - While startup is still locked (`inputReady === false`) and RPC is not live: return
 *   `starting_error` so the draft stays intact.
 * - When `freshState === 'working'` (with or without `steerTurnId`), always enqueue
 *   into `ManualQueuePanel` so the user sees the Queued badge and can click Steer
 *   (`decideCodexQueuedDispatch(..., allowSteer: true)` still steers immediately).
 * - When `freshState === 'unknown'` (activity unavailable on an already-open terminal):
 *   enqueue if cached state says Codex is busy so a transient unknown reading does not
 *   bypass the queue; otherwise NEVER silently trap the message in an infinite queue and
 *   deliver directly via `manual_terminal_write` (without `rpcReady`), where native PTY
 *   readiness, bracketed-paste, and acknowledgement checks still protect the terminal.
 */
export function decideCodexSendAction(input: {
  freshState?: string;
  steerTurnId?: string;
  liveAttention: boolean;
  inputReady: boolean | null | undefined;
  cachedBusy?: boolean;
}): CodexSendDecision {
  const { freshState, liveAttention, inputReady, cachedBusy = false } = input;
  if (freshState === undefined) {
    return cachedBusy ? { action: 'enqueue' } : { action: 'status_unavailable' };
  }
  const rpcLive = isCodexRpcLive(freshState);
  if (inputReady === false && !rpcLive) {
    return { action: 'starting_error' };
  }
  if (liveAttention || freshState === 'attention' || freshState === 'working') {
    return { action: 'enqueue' };
  }
  if (isCodexRpcReady(freshState)) {
    return { action: 'direct', rpcReady: inputReady === false };
  }
  if (freshState === 'unknown') {
    return cachedBusy ? { action: 'enqueue' } : { action: 'direct', rpcReady: false };
  }
  return { action: 'status_unavailable' };
}

/**
 * Decides how a previously queued Codex prompt should be dispatched.
 * - `allowSteer`: explicit steer action may steer an active `working` turn via `steerTurnId`.
 * - `allowUnknownRecovery`: explicit user send/retry may deliver directly when RPC activity
 *   is `unknown` and the terminal is not locked (auto-drain leaves this `false`).
 */
export function decideCodexQueuedDispatch(input: {
  freshState?: string;
  steerTurnId?: string;
  liveAttention: boolean;
  inputReady: boolean | null | undefined;
  allowSteer: boolean;
  allowUnknownRecovery?: boolean;
}): CodexQueuedDispatchDecision {
  const {
    freshState,
    steerTurnId,
    liveAttention,
    inputReady,
    allowSteer,
    allowUnknownRecovery = allowSteer,
  } = input;
  if (liveAttention || freshState === 'attention') {
    return { action: 'keep_queued' };
  }
  const rpcReady = isCodexRpcReady(freshState);
  if (inputReady === false && !rpcReady) {
    return { action: 'keep_queued' };
  }
  if (freshState === 'working') {
    if (allowSteer && steerTurnId) {
      return { action: 'steer', steerTurnId };
    }
    return { action: 'keep_queued' };
  }
  if (rpcReady) {
    return { action: 'direct', rpcReady: inputReady === false };
  }
  if (allowUnknownRecovery && freshState === 'unknown' && inputReady !== false) {
    return { action: 'direct', rpcReady: false };
  }
  return { action: 'keep_queued' };
}

export function canManuallySendCodexQueue(input: {
  observationState?: string;
  attention: boolean;
  inputReady: boolean | null | undefined;
}): boolean {
  const { observationState, attention, inputReady } = input;
  if (attention || inputReady === false) return false;
  return observationState === 'unknown' || observationState === 'working';
}
