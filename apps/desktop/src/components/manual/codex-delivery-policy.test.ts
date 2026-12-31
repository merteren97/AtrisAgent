import assert from 'node:assert/strict';
import {
  canManuallySendCodexQueue,
  decideCodexQueuedDispatch,
  decideCodexSendAction,
} from './codex-delivery-policy';

// 1. Sending a new prompt to Codex:
// Network failure / undefined state respects cachedBusy and fails closed otherwise.
assert.deepEqual(
  decideCodexSendAction({ freshState: undefined, liveAttention: false, inputReady: true, cachedBusy: true }),
  { action: 'enqueue' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: undefined, liveAttention: false, inputReady: false, cachedBusy: false }),
  { action: 'status_unavailable' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: undefined, liveAttention: false, inputReady: true, cachedBusy: false }),
  { action: 'status_unavailable' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'future_unrecognized_state', liveAttention: false, inputReady: true }),
  { action: 'status_unavailable' },
);

// Regression: when RPC activity is 'unknown' (e.g. "Activity unavailable") while the
// terminal is open and not startup-locked, queue if cachedBusy is true; otherwise
// NEVER silently enqueue into an infinite queue.
assert.deepEqual(
  decideCodexSendAction({ freshState: 'unknown', liveAttention: false, inputReady: true, cachedBusy: true }),
  { action: 'enqueue' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'unknown', liveAttention: false, inputReady: true, cachedBusy: false }),
  { action: 'direct', rpcReady: false },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'unknown', liveAttention: false, inputReady: true }),
  { action: 'direct', rpcReady: false },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'unknown', liveAttention: false, inputReady: undefined }),
  { action: 'direct', rpcReady: false },
);
// While startup is still locked (`inputReady === false`) and RPC is not live, keep draft with startup error.
assert.deepEqual(
  decideCodexSendAction({ freshState: 'unknown', liveAttention: false, inputReady: false }),
  { action: 'starting_error' },
);
// Verified RPC ready/completed unlocks startup lock via rpcReady=true.
assert.deepEqual(
  decideCodexSendAction({ freshState: 'ready', liveAttention: false, inputReady: false }),
  { action: 'direct', rpcReady: true },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'completed', liveAttention: false, inputReady: true }),
  { action: 'direct', rpcReady: false },
);
// Active working turn always enqueues so it appears in ManualQueuePanel with the Steer button
// (clicking Steer calls decideCodexQueuedDispatch with allowSteer: true).
assert.deepEqual(
  decideCodexSendAction({ freshState: 'working', steerTurnId: 'turn-1', liveAttention: false, inputReady: true }),
  { action: 'enqueue' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'working', liveAttention: false, inputReady: true }),
  { action: 'enqueue' },
);
// Approval / attention modal always queues safely so we never paste over a modal.
assert.deepEqual(
  decideCodexSendAction({ freshState: 'attention', liveAttention: false, inputReady: true }),
  { action: 'enqueue' },
);
assert.deepEqual(
  decideCodexSendAction({ freshState: 'ready', liveAttention: true, inputReady: true }),
  { action: 'enqueue' },
);

// 2. Dispatching a previously queued Codex prompt:
// Auto-drain (`allowSteer: false, allowUnknownRecovery: false`) stays conservative on 'unknown',
// explicit Retry (`allowSteer: false, allowUnknownRecovery: true`) recovers 'unknown' without steering 'working',
// explicit Steer (`allowSteer: true, allowUnknownRecovery: true`) steers 'working' and recovers 'unknown'.
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'unknown', liveAttention: false, inputReady: true, allowSteer: false }),
  { action: 'keep_queued' },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'unknown', liveAttention: false, inputReady: true, allowSteer: false, allowUnknownRecovery: true }),
  { action: 'direct', rpcReady: false },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'unknown', liveAttention: false, inputReady: true, allowSteer: true }),
  { action: 'direct', rpcReady: false },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'unknown', liveAttention: false, inputReady: false, allowSteer: true }),
  { action: 'keep_queued' },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'working', steerTurnId: 'turn-2', liveAttention: false, inputReady: true, allowSteer: true }),
  { action: 'steer', steerTurnId: 'turn-2' },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'working', steerTurnId: 'turn-2', liveAttention: false, inputReady: true, allowSteer: false, allowUnknownRecovery: true }),
  { action: 'keep_queued' },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'attention', liveAttention: false, inputReady: true, allowSteer: true }),
  { action: 'keep_queued' },
);
assert.deepEqual(
  decideCodexQueuedDispatch({ freshState: 'completed', liveAttention: false, inputReady: false, allowSteer: false }),
  { action: 'direct', rpcReady: true },
);

// 3. Queue panel manual recovery button visibility for Codex:
assert.equal(canManuallySendCodexQueue({ observationState: 'unknown', attention: false, inputReady: true }), true);
assert.equal(canManuallySendCodexQueue({ observationState: 'unknown', attention: false, inputReady: undefined }), true);
assert.equal(canManuallySendCodexQueue({ observationState: 'unknown', attention: false, inputReady: false }), false);
assert.equal(canManuallySendCodexQueue({ observationState: 'unknown', attention: true, inputReady: true }), false);
assert.equal(canManuallySendCodexQueue({ observationState: 'working', attention: false, inputReady: true }), true);
assert.equal(canManuallySendCodexQueue({ observationState: 'completed', attention: false, inputReady: true }), false);

console.log('Codex delivery & queue recovery policy tests passed');
