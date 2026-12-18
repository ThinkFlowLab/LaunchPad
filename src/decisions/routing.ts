import type { Queryable } from '../db/database.js';
import type { IdentityView } from '../identity/directory.js';
import { eligibility } from '../projects/responsibilities.js';
import { routeResponsibility, type RouteCandidate, type RouteResult } from '../projects/responsibility-rules.js';

// Deterministic routing of a decision (#55 §3.3): the first layer with an eligible person takes the item, and everyone
// of that layer shares it. The order itself is `routeResponsibility`; this module only answers what the project's
// configuration and the current grants say about who is in each layer, read in one snapshot of the caller's transaction.

export interface RoutingComponent { id: string; name: string; github_labels: string[]; path_prefixes: string[] }

export interface ProjectRouting {
  components: RoutingComponent[];
  /** Whether a person may still be routed to here: an active person with `tasks.read` on the project. */
  eligible(principal: string): boolean;
  route(components: readonly { id: string; name: string }[], explicit: RouteCandidate | null): RouteResult;
}

export async function loadProjectRouting(sql: Queryable, view: IdentityView, project: string, tenant: string | null): Promise<ProjectRouting> {
  const components = (await sql`SELECT id, name, github_labels, path_prefixes FROM project_components
    WHERE repository_id = ${project} AND archived_at IS NULL ORDER BY name_key, id`)
    .map(row => ({
      id: String(row.id), name: String(row.name),
      github_labels: (row.github_labels as string[]) ?? [], path_prefixes: (row.path_prefixes as string[]) ?? [],
    }));
  const held = await sql`SELECT principal_id, role, component_id FROM project_responsibilities
    WHERE repository_id = ${project} AND revoked_at IS NULL ORDER BY role, principal_id, id`;
  const state = new Map<string, boolean>();
  const routable = (principal: string, role: string) => {
    const key = `${role}\n${principal}`;
    if (!state.has(key)) state.set(key, eligibility(view, principal, tenant, project, role).eligible);
    return state.get(key)!;
  };
  const componentSes: (RouteCandidate & { component_id: string })[] = [];
  const architects: RouteCandidate[] = [];
  let owner: RouteCandidate | null = null;
  for (const row of held) {
    const principal = String(row.principal_id), role = String(row.role);
    const candidate = { principal_id: principal, eligible: routable(principal, role) };
    if (role === 'component_se') componentSes.push({ ...candidate, component_id: String(row.component_id) });
    else if (role === 'architect') architects.push(candidate);
    else owner = candidate;
  }
  return {
    components,
    // An explicitly assigned person needs no responsibility of their own: only the right to read the project.
    eligible: (principal: string) => routable(principal, 'architect'),
    route: (itemComponents, explicit) => routeResponsibility({
      explicit_assignee: explicit,
      components: itemComponents,
      // A component override and the architecture flag are a later slice: an item is routed by what the rules matched.
      architecture_required: false,
      component_ses: componentSes,
      architects,
      owner,
    }),
  };
}
