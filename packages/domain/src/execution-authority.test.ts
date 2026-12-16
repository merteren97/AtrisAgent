import assert from 'node:assert/strict';
import {
  isKnownAgentRole,
  isStrictReadOnlyRole,
  resolveEffectiveAccessMode,
  roleAllowsWorkspaceWrite,
} from './execution-authority';

// 1. Known role classification
for (const role of ['orchestrator', 'builder', 'reviewer', 'researcher', 'qa'] as const) {
  assert.equal(isKnownAgentRole(role), true, `Known role '${role}' should be recognized`);
}
for (const unknown of [undefined, null, '', '   ', 'worker', 'developer', 'admin', 'hacker', 42, {}]) {
  assert.equal(isKnownAgentRole(unknown), false, `Unknown role '${String(unknown)}' must not be recognized`);
  assert.equal(roleAllowsWorkspaceWrite(unknown), false, `Unknown role '${String(unknown)}' must never allow write`);
  assert.equal(isStrictReadOnlyRole(unknown), true, `Unknown role '${String(unknown)}' must fail closed to read-only`);
}

// 2. Explicit positive grant: only builder allows write
assert.equal(roleAllowsWorkspaceWrite('builder'), true);
assert.equal(roleAllowsWorkspaceWrite('Builder'), true);
assert.equal(isStrictReadOnlyRole('builder'), false);

for (const readOnlyRole of ['orchestrator', 'reviewer', 'researcher', 'qa'] as const) {
  assert.equal(roleAllowsWorkspaceWrite(readOnlyRole), false, `${readOnlyRole} must not allow write by default`);
  assert.equal(isStrictReadOnlyRole(readOnlyRole), true, `${readOnlyRole} must be strict read-only`);
}

// 3. Read-only and unknown roles cannot escalate via requestedAccessMode
for (const role of ['orchestrator', 'reviewer', 'researcher', 'qa', 'unknown', '', undefined] as const) {
  assert.deepEqual(
    resolveEffectiveAccessMode({ role }),
    { allowed: true, accessMode: 'read-only' },
    `${String(role)} defaults to read-only`,
  );
  assert.deepEqual(
    resolveEffectiveAccessMode({ role, requestedAccessMode: 'read-only' }),
    { allowed: true, accessMode: 'read-only' },
    `${String(role)} accepts read-only`,
  );
  const denied = resolveEffectiveAccessMode({ role, requestedAccessMode: 'workspace-write' });
  assert.equal(denied.allowed, false, `${String(role)} cannot escalate to workspace-write`);
  if (!denied.allowed) {
    assert.equal(denied.status, 403);
  }
}

// 4. Builder defaults to workspace-write and may narrow to read-only
assert.deepEqual(
  resolveEffectiveAccessMode({ role: 'builder' }),
  { allowed: true, accessMode: 'workspace-write' },
);
assert.deepEqual(
  resolveEffectiveAccessMode({ role: 'builder', requestedAccessMode: 'workspace-write' }),
  { allowed: true, accessMode: 'workspace-write' },
);
assert.deepEqual(
  resolveEffectiveAccessMode({ role: 'builder', requestedAccessMode: 'read-only' }),
  { allowed: true, accessMode: 'read-only' },
);

// 5. Read-only parent caps children regardless of role or explicitWriteGrant
for (const role of ['builder', 'researcher', 'reviewer', 'qa', 'orchestrator', 'unknown'] as const) {
  assert.deepEqual(
    resolveEffectiveAccessMode({ role, parentMaxAccessMode: 'read-only', explicitWriteGrant: true }),
    { allowed: true, accessMode: 'read-only' },
  );
  const denied = resolveEffectiveAccessMode({
    role,
    requestedAccessMode: 'workspace-write',
    parentMaxAccessMode: 'read-only',
    explicitWriteGrant: true,
  });
  assert.equal(denied.allowed, false);
  if (!denied.allowed) {
    assert.equal(denied.status, 403);
  }
}

// 6. Server-authorized explicitWriteGrant permits non-builder write when parent permits
assert.deepEqual(
  resolveEffectiveAccessMode({
    role: 'researcher',
    requestedAccessMode: 'workspace-write',
    explicitWriteGrant: true,
  }),
  { allowed: true, accessMode: 'workspace-write' },
);
assert.deepEqual(
  resolveEffectiveAccessMode({
    role: 'researcher',
    requestedAccessMode: 'read-only',
    explicitWriteGrant: true,
  }),
  { allowed: true, accessMode: 'read-only' },
);

console.log('Execution authority unit tests passed.');
