import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { HttpError, type Json } from '../core/security.js';
import { sqlFingerprint, type ReadStore, type Row, type SlowSqlOp, type SlowSqlSample } from './sql-telemetry.js';
import { queryCosts, type CostsQueryInput } from '../metrics/costs-query.js';
import { queryBoardIssueDetail, queryBoardIssuesList, type BoardIssueDetailQuery, type BoardIssuesListQuery } from '../board/issues.js';
import { queryBoardPrDetail, queryBoardPrsList, type BoardPrDetailQuery, type BoardPrsListQuery } from '../board/prs.js';
import {
  queryGlobalWorkbench,
  queryRepoWorkbench,
  queryRepoWorkbenchStatus,
  type GlobalWorkbenchQuery,
  type RepoWorkbenchQuery,
  type RepoWorkbenchStatusQuery,
} from '../board/workbench.js';
import { computeStorageDbSnapshot, type StorageDbSnapshotInput, type StorageDbSnapshotResult } from '../app/storage-snapshot.js';
import { planWorkspaceSweep, type WorkspaceSweepPlanInput, type WorkspaceSweepPlanResult } from '../projects/workspace-cleanup.js';
import { readAuditList, readTasksList, type AuditListQueryInput, type TasksListQueryInput } from '../app/queries-read.js';
import { recentProjectLogs, type RecentProjectLogsInput } from '../projects/recent-logs.js';

export interface RawReadQueryInput {
  mode: 'get' | 'all';
  sql: string;
  args?: SQLInputValue[];
}

export interface ReadWorkerJobMap {
  costs: { input: CostsQueryInput; output: Json };
  'board.issues.list': { input: BoardIssuesListQuery; output: Json };
  'board.issues.detail': { input: BoardIssueDetailQuery; output: Json };
  'board.prs.list': { input: BoardPrsListQuery; output: Json };
  'board.prs.detail': { input: BoardPrDetailQuery; output: Json };
  'board.workbench.repo': { input: RepoWorkbenchQuery; output: Json };
  'board.workbench.status': { input: RepoWorkbenchStatusQuery; output: Json };
  'board.workbench.global': { input: GlobalWorkbenchQuery; output: Json };
  'storage.refresh': { input: StorageDbSnapshotInput; output: StorageDbSnapshotResult };
  'workspace.plan': { input: WorkspaceSweepPlanInput; output: WorkspaceSweepPlanResult };
  'queries.tasks': { input: TasksListQueryInput; output: Json };
  'queries.audit': { input: AuditListQueryInput; output: Json };
  'projects.recent_logs': { input: RecentProjectLogsInput; output: Row[] };
  'query.raw': { input: RawReadQueryInput; output: unknown };
}

export type ReadWorkerJobKind = keyof ReadWorkerJobMap;

export type ReadWorkerRequest =
  | { type: 'run'; id: number; kind: ReadWorkerJobKind; payload: unknown }
  | { type: 'close' };

export interface SerializedWorkerError {
  kind: 'http' | 'error';
  message: string;
  status?: number;
  code?: string;
  field?: string;
  detail?: Json;
  errcode?: number;
}

export type ReadWorkerResponse =
  | { type: 'result'; id: number; ok: true; value: unknown; slowSql: SlowSqlSample[] }
  | { type: 'result'; id: number; ok: false; error: SerializedWorkerError; slowSql: SlowSqlSample[] }
  | { type: 'closed' };

interface WorkerInitData {
  dbPath: string;
  slowSqlMs: number;
}

class WorkerReadStore implements ReadStore {
  readonly db: DatabaseSync;
  private readonly slowSqlMs: number;
  private txDepth = 0;
  private txStatements = 0;
  private txSlowReported = false;
  private collected: SlowSqlSample[] = [];

  constructor(dbPath: string, slowSqlMs: number) {
    this.slowSqlMs = slowSqlMs;
    this.db = new DatabaseSync(dbPath, { readOnly: true });
    this.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-32768;');
  }

  drainSlowSql(): SlowSqlSample[] {
    if (!this.collected.length) return [];
    const items = this.collected;
    this.collected = [];
    return items;
  }

  private noteSlow(ms: number, op: SlowSqlOp, detail: string | (() => string)): boolean {
    if (ms < this.slowSqlMs) return false;
    const fingerprint = typeof detail === 'function' ? detail() : detail;
    this.collected.push({ source: 'worker', op, ms, fingerprint, at: Date.now() });
    return true;
  }

  private measure<T>(op: 'get' | 'all', sql: string, fn: () => T): T {
    if (this.txDepth) this.txStatements++;
    const started = performance.now();
    try { return fn(); }
    finally {
      if (this.noteSlow(performance.now() - started, op, () => sqlFingerprint(sql)) && this.txDepth) {
        this.txSlowReported = true;
      }
    }
  }

  get(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.measure('get', sql, () => this.db.prepare(sql).get(...args));
  }

  all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.measure('all', sql, () => this.db.prepare(sql).all(...args));
  }

  hasTable(name: string): boolean {
    return !!this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);
  }

  readTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    const started = performance.now();
    this.db.exec('BEGIN DEFERRED');
    this.txDepth = 1;
    this.txStatements = 0;
    this.txSlowReported = false;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    } finally {
      const statements = this.txStatements;
      const childReported = this.txSlowReported;
      this.txDepth = 0;
      this.txStatements = 0;
      this.txSlowReported = false;
      if (!childReported) {
        this.noteSlow(performance.now() - started, 'transaction', () => `(${statements ? `${statements} statements, ` : ''}read snapshot)`);
      }
    }
  }

  close(): void {
    this.db.close();
  }
}

function serializeError(error: unknown): SerializedWorkerError {
  if (error instanceof HttpError) {
    return {
      kind: 'http',
      message: error.message,
      status: error.status,
      code: error.code,
      field: error.field,
      detail: error.detail,
    };
  }
  const err = error as { message?: unknown; code?: unknown; errcode?: unknown } | null;
  return {
    kind: 'error',
    message: typeof err?.message === 'string' ? err.message : String(error),
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    ...(typeof err?.errcode === 'number' ? { errcode: err.errcode } : {}),
  };
}

function executeJob(store: WorkerReadStore, kind: ReadWorkerJobKind, payload: unknown): unknown {
  switch (kind) {
    case 'costs':
      return queryCosts(store, payload as CostsQueryInput);
    case 'board.issues.list':
      return queryBoardIssuesList(store, payload as BoardIssuesListQuery);
    case 'board.issues.detail':
      return queryBoardIssueDetail(store, payload as BoardIssueDetailQuery);
    case 'board.prs.list':
      return queryBoardPrsList(store, payload as BoardPrsListQuery);
    case 'board.prs.detail':
      return queryBoardPrDetail(store, payload as BoardPrDetailQuery);
    case 'board.workbench.repo':
      return queryRepoWorkbench(store, payload as RepoWorkbenchQuery);
    case 'board.workbench.status':
      return queryRepoWorkbenchStatus(store, payload as RepoWorkbenchStatusQuery);
    case 'board.workbench.global':
      return queryGlobalWorkbench(store, payload as GlobalWorkbenchQuery);
    case 'storage.refresh':
      return computeStorageDbSnapshot(store, payload as StorageDbSnapshotInput);
    case 'workspace.plan':
      return planWorkspaceSweep(store, payload as WorkspaceSweepPlanInput);
    case 'queries.tasks':
      return readTasksList(store, payload as TasksListQueryInput);
    case 'queries.audit':
      return readAuditList(store, payload as AuditListQueryInput);
    case 'projects.recent_logs':
      return recentProjectLogs(store, payload as RecentProjectLogsInput);
    case 'query.raw': {
      const req = payload as RawReadQueryInput;
      const args = Array.isArray(req.args) ? req.args : [];
      return req.mode === 'get' ? store.get(req.sql, ...args) : store.all(req.sql, ...args);
    }
    default:
      throw new Error(`unknown_read_worker_job: ${String(kind)}`);
  }
}

if (!isMainThread && parentPort && workerData && typeof workerData === 'object' && 'dbPath' in workerData) {
  const init = workerData as WorkerInitData;
  const store = new WorkerReadStore(init.dbPath, Number.isFinite(init.slowSqlMs) ? init.slowSqlMs : 100);
  parentPort.on('message', (message: ReadWorkerRequest) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'close') {
      try { store.close(); } catch {}
      parentPort!.postMessage({ type: 'closed' } satisfies ReadWorkerResponse);
      parentPort!.close();
      return;
    }
    if (message.type === 'run') {
      try {
        const value = executeJob(store, message.kind, message.payload);
        parentPort!.postMessage({
          type: 'result',
          id: message.id,
          ok: true,
          value,
          slowSql: store.drainSlowSql(),
        } satisfies ReadWorkerResponse);
      } catch (error) {
        parentPort!.postMessage({
          type: 'result',
          id: message.id,
          ok: false,
          error: serializeError(error),
          slowSql: store.drainSlowSql(),
        } satisfies ReadWorkerResponse);
      }
    }
  });
}
