import assert from 'node:assert/strict';
import { resolveWorkerBindings, routeKey, useExternalRouting } from './external-routing-store';
import { buildMissionCommandOptions, buildMissionRequestBody } from './mission-store';

const routing = useExternalRouting.getState();
routing.saveTeam('first', 'team-a', { builder: 'link-a', qa: 'link-qa', orchestrator: 'bad', reviewer: '' });
routing.saveProfile('first', 'worker-id', 'worker-link');
routing.select('first', 'draft', 'coordinator-id');
const state = useExternalRouting.getState();
assert.equal(state.active[routeKey('first', 'draft')], 'coordinator-id');
assert.equal(state.active[routeKey('second', 'draft')], undefined);
assert.deepEqual(resolveWorkerBindings(state.routes.second, 'team-a', {}), {});
assert.deepEqual(resolveWorkerBindings(state.routes.first, 'team-b', {}), { 'profile:worker-id': 'worker-link' });
assert.deepEqual(resolveWorkerBindings(state.routes.first, 'team-a', {}), {
  builder:'link-a', qa:'link-qa', 'profile:worker-id':'worker-link',
});
const externalMcpRoles = resolveWorkerBindings(state.routes.first, 'team-a', { builder: 'worker-id' });
assert.deepEqual(externalMcpRoles, { builder:'worker-link', qa:'link-qa', 'profile:worker-id':'worker-link' });
assert.deepEqual(buildMissionRequestBody('Start', 'first', { externalMcpRoles }).externalMcpRoles, externalMcpRoles);
assert.deepEqual(buildMissionCommandOptions({ externalMcpRoles })?.externalMcpRoles, externalMcpRoles);
assert(!('externalMcpRoles' in buildMissionRequestBody('Start', 'first', {})));
assert.deepEqual(buildMissionCommandOptions({ externalMcpRoles:{} })?.externalMcpRoles, {});
routing.saveTeam('first', 'team-a', {});
routing.saveProfile('first', 'worker-id');
assert.deepEqual(resolveWorkerBindings(useExternalRouting.getState().routes.first, 'team-a', {}), {});
console.log('External MCP team and specialist routing, workspace isolation and launch serialization passed.');
