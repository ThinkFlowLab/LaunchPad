import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { fail, type Json } from '../core/security.js';
import { assignDecision, clearDecisionAssignment } from './assign.js';
import { decisionEvents, myDecisions, projectDecisions } from './queries.js';

// The decision routes (#55 §4). The reads answer from the durable projection and the current sources; the two writes
// authorize themselves inside their own transaction, because the generic guard of `src/server.ts` knows no project for
// a path that names an item rather than a repository.

export const decisionPaths = {
  mine: /^\/api\/decisions\/mine$/,
  project: /^\/api\/repositories\/([^/]+)\/decisions$/,
  events: /^\/api\/decisions\/([^/]+)\/events$/,
  assign: /^\/api\/decisions\/([^/]+)\/assign$/,
};

/** Whether an address is one of the four above, so the server can dispatch it before its generic guard. */
export const isDecisionPath = (path: string): boolean =>
  decisionPaths.mine.test(path) || decisionPaths.project.test(path) || decisionPaths.events.test(path) || decisionPaths.assign.test(path);

const itemId = (raw: string): string => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(raw)) fail(404, 'decision_not_found');
  return raw;
};

/** `undefined` for any other address, so the server answers 404 for it. */
export async function decisionsApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const path = url.pathname;
  if (decisionPaths.mine.test(path)) {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return myDecisions(store, user, url);
  }
  const project = decisionPaths.project.exec(path);
  if (project) {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return projectDecisions(store, user, project[1]!, url);
  }
  const events = decisionPaths.events.exec(path);
  if (events) {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return decisionEvents(store, user, itemId(events[1]!), url);
  }
  const assign = decisionPaths.assign.exec(path);
  if (assign) {
    const id = itemId(assign[1]!);
    if (method === 'POST') return assignDecision(store, user, id, input);
    if (method === 'DELETE') return clearDecisionAssignment(store, user, id, url.searchParams.get('revision'));
    fail(405, 'method_not_allowed');
  }
  return undefined;
}
