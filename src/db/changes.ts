// What this process's writers announce after they wrote tables in PostgreSQL: the in-memory views of this process (the
// identity directory, the redactor's credentials, the model catalog, the guards' per-project caches) reload what those
// tables hold once the writer's transaction commits, before that transaction resolves, so the writing process reads its
// own writes. Other processes hear of the same writes through NOTIFY (src/db/notify.ts), sent by the views or by triggers.

export type ChangeObserver = (tables: readonly string[]) => Promise<void>;

export class TableChanges {
  private readonly observers: ChangeObserver[] = [];

  /** Calls `observer` with the tables of every write announced through `changed`. */
  observe(observer: ChangeObserver): void { this.observers.push(observer); }

  /** Called by a repository module after it wrote `tables`, inside its transaction or after it. */
  async changed(...tables: string[]): Promise<void> {
    for (const observer of this.observers) await observer(tables);
  }
}
