import { oldShape } from '../db/old-sql.js';
import { MemoryView } from '../db/memory-view.js';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';

// The SSH targets and the projects shared ones are bound to, in memory (design/postgresql W11e3). A grant checks its
// target on every check, signature and tunnel, and on every reconcile, synchronously; the credential redactor reads the
// targets' sealed secrets on every text it cleans. A control plane has a few dozen targets at most, so a write of either
// table reads both back whole: after the writer's commit (`clusterSql` names the write), and in the other processes
// on the `ssh_targets` notification of migration 0029. Rows keep the SQLite shape the copies had (flags 0/1, ISO text).

type Part = 'targets';

export class SshTargetView extends MemoryView<Part> {
  private rows = new Map<string, Row>();
  /** The projects each shared target is bound to. */
  private links = new Map<string, Set<string>>();
  private sorted: Row[] = [];

  constructor(store: Store) { super(store.pg, 'ssh_targets', ['targets'], 'ssh targets'); }

  protected async read(sql: Queryable): Promise<() => void> {
    const rows = oldShape(await sql`SELECT * FROM ssh_targets`) as Row[];
    const links = await sql`SELECT repository_id, target_id FROM ssh_target_projects`;
    return () => {
      this.rows = new Map(rows.map(row => [String(row.id), row]));
      this.sorted = [...rows].sort((a, b) => byAlias(a, b) || compare(String(a.id), String(b.id)));
      this.links = new Map();
      for (const link of links) {
        const target = String(link.target_id);
        let set = this.links.get(target);
        if (!set) this.links.set(target, set = new Set());
        set.add(String(link.repository_id));
      }
    };
  }
  protected parse(): null { return null; }
  /** Another process changed the targets: live grants recheck theirs at once. */
  protected notified(): void {
    // Imported late: the grants read the store, which builds this view.
    void import('./ssh-access.js').then(({ sshAccess }) => sshAccess.reconcile())
      .catch(error => console.error('[ssh targets] grant reconcile failed:', error));
  }

  target(id: string): Row | undefined { this.ready(); return this.rows.get(id); }
  /** Every target, by alias (ignoring ASCII case, as the SQLite column's NOCASE did) and id. */
  all(): Row[] { this.ready(); return this.sorted; }
  /** The repositories a shared target is bound to. */
  projectsOf(targetId: string): string[] { this.ready(); return [...this.links.get(targetId) ?? []].sort(compare); }
  /** Whether a shared target is bound to the project. */
  linked(targetId: string, project: string): boolean { this.ready(); return this.links.get(targetId)?.has(project) ?? false; }
  /** The project's own targets and the shared ones bound to it, by alias. */
  projectTargets(project: string): Row[] {
    return this.all().filter(row => row.owner_project === project || (row.owner_project == null && this.linked(String(row.id), project)));
  }
  /** One of `projectTargets`. */
  projectTarget(project: string, id: string): Row | undefined {
    const row = this.target(id);
    return row && (row.owner_project === project || (row.owner_project == null && this.linked(id, project))) ? row : undefined;
  }
}

// SQLite's NOCASE folds ASCII letters only; aliases are ASCII.
const byAlias = (a: Row, b: Row) => compare(String(a.alias).toLowerCase(), String(b.alias).toLowerCase());
// Code-unit order, as SQLite's ORDER BY gave it.
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

const views = new WeakMap<Store, SshTargetView>();
export function sshTargetView(store: Store): SshTargetView {
  let view = views.get(store);
  if (!view) views.set(store, view = new SshTargetView(store));
  return view;
}
