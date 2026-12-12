import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type ExternalBindings = Record<string, string>;
export const workerRoles = ['builder', 'reviewer', 'researcher', 'qa'] as const;
export function workerRole(role: string): boolean {
  return workerRoles.some(candidate => candidate === role);
}

type WorkspaceRouting = {
  teams: Record<string, ExternalBindings>;
  profiles: ExternalBindings;
};
type State = {
  routes: Record<string, WorkspaceRouting>;
  // Navigation is session-local. Persist only opaque link IDs, never credentials or URLs.
  active: Record<string, string>;
  select(workspace: string, scope: string, link?: string): void;
  saveTeam(workspace: string, template: string, roles: ExternalBindings): void;
  saveProfile(workspace: string, profile: string, link?: string): void;
};
export const routeKey = (workspace: string, scope: string) => JSON.stringify([workspace, scope]);

export function resolveWorkerBindings(routing: WorkspaceRouting | undefined, template: string, profiles: Record<string, string | undefined>) {
  const result: ExternalBindings = {};
  if (!routing) return result;
  for (const role of workerRoles) {
    const profile = profiles[role];
    const worker = (profile && routing.profiles[profile]) || routing.teams[template]?.[role];
    if (typeof worker === 'string' && worker) result[role] = worker;
  }
  for (const [id, link] of Object.entries(routing.profiles)) {
    if (id && typeof link === 'string' && link) result['profile:' + id] = link;
  }
  return result;
}

export const useExternalRouting = create<State>()(persist(set => ({
  active: {}, routes: {},
  select: (workspace, scope, link) => set(state => {
    const active = { ...state.active };
    const key = routeKey(workspace, scope);
    if (link) active[key] = link;
    else delete active[key];
    return { active };
  }),
  saveTeam: (workspace, template, roles) => set(state => {
    const current = state.routes[workspace] || { teams: {}, profiles: {} };
    const teams = { ...current.teams };
    const mapped = Object.fromEntries(Object.entries(roles).filter(([role, id]) => workerRole(role) && id));
    if (Object.keys(mapped).length) teams[template] = mapped;
    else delete teams[template];
    return { routes: { ...state.routes, [workspace]: { ...current, teams } } };
  }),
  saveProfile: (workspace, profile, link) => set(state => {
    const current = state.routes[workspace] || { teams: {}, profiles: {} };
    const profiles = { ...current.profiles };
    if (link) profiles[profile] = link;
    else delete profiles[profile];
    return { routes: { ...state.routes, [workspace]: { ...current, profiles } } };
  }),
}), {
  name: 'atris-external-routing', version: 1,
  partialize: ({ routes }) => ({ routes }),
}));
