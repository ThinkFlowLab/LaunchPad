import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// #333: runtime storage is PostgreSQL only. Current-state prose and comments must not call runtime
// transactions, tables, copies or settings SQLite; historical comparisons, old row shapes and the
// one-time SQLite import stay described as such.
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');

function assertNoPhrases(path, phrases) {
  const text = read(path);
  for (const phrase of phrases) {
    assert.equal(text.includes(phrase), false, `${path} still describes current runtime storage with: ${JSON.stringify(phrase)}`);
  }
}

function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

test('design docs describe PostgreSQL runtime storage and preserve historical SQLite notes', () => {
  assertNoPhrases('docs/design/README.md', ['SQLite + JSONL 哈希链轨迹', '启动压缩与按天回收']);
  assertNoPhrases('docs/design/agent-and-harness-runtime.md', [
    '控制面 SQLite 维护独立 `skills`',
    '`loadConfiguredRedactor` 同步读取 SQLite 只读副本',
  ]);
  assertNoPhrases('docs/design/external-and-public-board.md', [
    '签发前在 SQLite 事务内占用',
    '持久化于 SQLite',
  ]);
  assertNoPhrases('docs/design/dispatch-and-tasks.md', [
    '定时任务在 SQLite 的发生项事务中登记待发送事件',
    'SQLite 公共看板等读取兼容副本',
  ]);
  assertNoPhrases('docs/design/schedules-and-events.md', [
    'SQLite 只保留同步读者仍需要的',
    '启动时 SQLite 旧表若有 PostgreSQL 缺少的行',
  ]);

  assert.match(read('docs/design/README.md'), /PostgreSQL \+ JSONL/);
  assert.match(read('docs/design/agent-and-harness-runtime.md'), /`loadConfiguredRedactor` 同步读取进程内/);
  assert.match(read('docs/design/external-and-public-board.md'), /持久化于 PostgreSQL/);
  assert.match(read('docs/design/dispatch-and-tasks.md'), /Occurrence 事务中登记到期分派事件/);
  assert.match(read('docs/design/dispatch-and-tasks.md'), /没有 SQLite 副本/);
  assert.match(read('docs/design/schedules-and-events.md'), /没有 SQLite 副本/);

  // Legitimate history and migration guidance stays in place.
  assert.match(read('docs/design/storage-and-knowledge.md'), /旧 SQLite 文件只供离线导入/);
  assert.match(read('docs/design/assistants-and-channels.md'), /兼容读取历史内联 SQLite 行/);
  assert.match(read('docs/features/deployment-and-operations.md'), /### 从 SQLite 切换到 PostgreSQL/);
});

test('source comments describe PostgreSQL runtime storage and keep historical or compatibility wording', () => {
  const expected = {
    'src/channels/cards.ts': ['lightweight SQLite row', 'inside SQLite/WAL'],
    'src/schedules/service.ts': ["registration's SQLite transaction"],
    'src/feedback/tool.ts': ['BEFORE SQLite index commit'],
    'src/projects/secrets.ts': ['project-configuration-sqlite.ts', 'SQLite copies synchronously'],
    'src/eval/storage.ts': ['The SQLite part of evaluation', 'stay in the SQLite file for now'],
    'src/roles/role-run.ts': ['task_runs keeps a SQLite copy'],
    'src/feedback/storage.ts': ['existing SQLite index row', 'both SQLite index row'],
    'src/feedback/api.ts': ['touching SQLite or payload files'],
    'src/review/bot-pr-wake.ts': ['saved and checked in one SQLite transaction'],
    'src/roles/merge.ts': ["state is SQLite's"],
    'src/management/service.ts': ["command's SQLite transaction"],
    'src/cluster/storage.ts': ['rebinding (in SQLite)'],
    'src/tasks/commands.ts': ['audit is an SQLite row'],
    'src/triggers/service.ts': ["trigger's SQLite row"],
    'src/app/models.ts': ['shows the SQLite copy', "The copy's columns of a model"],
    'src/app/account-switch.ts': ['(still in SQLite)', 'the SQLite copy, which follows a claim'],
    'src/app/queries-read.ts': ['so the SQLite'],
    'src/channels/service.ts': ['once the SQLite change'],
    'src/db/database.ts': ['such as the SQLite copies'],
    'src/dispatch/store.ts': ['after SQLite expires the delivery archive'],
    'src/identity/directory.ts': ['preview inside an SQLite transaction'],
    'src/installations/archive.ts': ["delivery's own SQLite transaction"],
    'src/installations/repositories.ts': ["caller's SQLite"],
    'src/installations/sync.ts': ["delivery's SQLite transaction", 'as the SQLite copy holds it'],
    'src/memory/consolidation-storage.ts': ["SQLite's `settings`"],
    'src/projects/repo/configuration.ts': ['The SQLite tables of the role configuration'],
    'src/review/continuation.ts': ['the SQLite rows of the round'],
    'src/rules/imported.ts': ['Its SQLite part is done'],
    'src/storage/retention.ts': ['SQLite cleanup yields', 'stays in the SQLite settings', 'the SQLite copy, which may not'],
    'src/storage/trajectories.ts': ['stay in its SQLite column'],
    'src/installations/projection.ts': ['as SQLite keeps them'],
    'src/management/repo.ts': ['as SQLite rows'],
  };
  for (const [path, phrases] of Object.entries(expected)) assertNoPhrases(path, phrases);

  for (const file of sources(join(root, 'src'))) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('project-configuration-sqlite.ts'), false,
      `${relative(root, file)} still references removed src/storage/repo/project-configuration-sqlite.ts`);
  }
  assert.match(read('src/channels/cards.ts'), /pre-upgrade rows whose sealed spec still lives inline in SQLite/);
  assert.match(read('src/app/models.ts'), /Models are written in PostgreSQL/);
  assert.match(read('src/projects/secrets.ts'), /credential-view\.ts/);
  assert.match(read('src/db/import/main.ts'), /imports the SQLite file/);
  assert.match(read('src/db/old-sql.ts'), /SQLite-dialect/);
  assert.match(read('src/tasks/repo/shape.ts'), /SQLite copies are gone/);
  assert.match(read('src/app/queries.ts'), /nothing goes to the SQLite read pool any more/);
});

test('fixture comments do not point at the removed SQLite copy module', () => {
  assertNoPhrases('test/fixtures/table-copies/project-configuration.mjs', ['project-configuration-sqlite.ts']);
});
