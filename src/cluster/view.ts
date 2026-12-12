import { oldShape } from '../db/old-sql.js';
import { MemoryView, type Wanted } from '../db/memory-view.js';
import type { Queryable } from '../db/database.js';
import type { Row, Store } from '../storage/database.js';

// The compute nodes and repository node bindings, in memory (design/postgresql W11e3). The node hub checks whether a
// node is connected on every message it gets from it and routes every project call by its binding, synchronously; both
// tables are small (a node per machine, a binding per project). Rows keep the SQLite shape the copies had (`rowToNode`,
// `rowToBinding`). Writes go through `clusterSql`, which names the rows it wrote; migration 0029 notifies `cluster_view`
// with the table and key of every row any process writes, so the other control planes read it back too.

type Part = 'nodes' | 'bindings';
const tables: Record<Part, { table: string; key: string }> = {
  nodes: { table: 'compute_nodes', key: 'id' },
  bindings: { table: 'repository_node_bindings', key: 'repository_id' },
};
const byPrefix: Record<string, Part> = { n: 'nodes', b: 'bindings' };

export class ClusterView extends MemoryView<Part> {
  private nodeRows = new Map<string, Row>();
  private bindingRows = new Map<string, Row>();

  constructor(store: Store) { super(store.pg, 'cluster_view', ['nodes', 'bindings'], 'cluster'); }

  protected async read(sql: Queryable, part: Part, wanted: Wanted): Promise<() => void> {
    const { table, key } = tables[part];
    const keys = wanted === 'all' ? null : [...wanted];
    const rows = oldShape(await (keys ? sql`SELECT * FROM ${sql(table)} WHERE ${sql(key)} = ANY(${keys}::text[])` : sql`SELECT * FROM ${sql(table)}`)) as Row[];
    return () => {
      const map = part === 'nodes' ? this.nodeRows : this.bindingRows;
      if (!keys) map.clear(); else for (const id of keys) map.delete(id);
      for (const row of rows) map.set(String(row[key]), row);
    };
  }
  protected parse(payload: string): [Part, string] | null {
    const part = byPrefix[payload.slice(0, 1)];
    return part && payload[1] === ':' ? [part, payload.slice(2)] : null;
  }

  node(id: string): Row | undefined { this.ready(); return this.nodeRows.get(id); }
  /** The local node first, then by creation time and id, as the console lists them. */
  nodes(): Row[] {
    this.ready();
    return [...this.nodeRows.values()].sort((a, b) => Number(b.id === 'local') - Number(a.id === 'local')
      || compare(String(a.created_at), String(b.created_at)) || compare(String(a.id), String(b.id)));
  }
  binding(repositoryId: string): Row | undefined { this.ready(); return this.bindingRows.get(repositoryId); }
  bindings(): Row[] { this.ready(); return [...this.bindingRows.values()]; }
}

// Code-unit order, as SQLite's ORDER BY gave it.
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

const views = new WeakMap<Store, ClusterView>();
export function clusterView(store: Store): ClusterView {
  let view = views.get(store);
  if (!view) views.set(store, view = new ClusterView(store));
  return view;
}
