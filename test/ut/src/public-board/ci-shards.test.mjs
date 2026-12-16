import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addObsoleteCiShards } from '../../../../dist/public-board/ci-shards.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'board-ci-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prev = join(root, 'previous'), stage = join(root, 'staging');
  await mkdir(join(stage, 'board/data'), { recursive: true });
  return { prev, stage, snapshot: join(stage, 'board/data/snapshot.json'), ci: join(prev, 'board/data/ci') };
}

test('CI reuse keeps shards referenced by any line and excludes removed workflows and lines', async t => {
  const { prev, stage, snapshot, ci } = await fixture(t);
  for (const line of ['release', 'retired']) await mkdir(join(ci, line), { recursive: true });
  for (const path of ['wf-1.json', 'wf-1.json.gz', 'wf-2.json', 'wf-2.json.gz', 'release/wf-1.json', 'release/wf-1.json.gz', 'retired/wf-1.json', 'retired/wf-1.json.gz']) {
    await writeFile(join(ci, path), '{}');
  }
  await writeFile(join(prev, 'board/data/other.json'), '{}');
  const sections = shards => ({ ci: { data: { workflow_shards: shards } } });
  await writeFile(snapshot, JSON.stringify({
    schema_version: 6,
    sections: sections({ 1: './data/ci/wf-1.json', 2: './data/other/wf-2.json' }),
    line_sections: { main: sections({}), release: sections({ 1: './data/ci/release/wf-1.json', 2: null }) },
  }));
  const skip = new Set(['board/apps/disabled']);
  await addObsoleteCiShards(skip, prev, stage);
  assert.deepEqual(skip, new Set([
    'board/apps/disabled',
    'board/data/ci/wf-2.json',
    'board/data/ci/wf-2.json.gz',
    'board/data/ci/retired/wf-1.json',
    'board/data/ci/retired/wf-1.json.gz',
  ]));
});

test('missing, malformed and pre-v6 snapshots preserve shards while an empty v6+ catalog retires them', async t => {
  const { prev, stage, snapshot, ci } = await fixture(t);
  const skip = new Set();
  await writeFile(snapshot, '{"schema_version":6}');
  await addObsoleteCiShards(skip, prev, stage);
  assert.equal(skip.size, 0);
  await mkdir(ci, { recursive: true });
  await writeFile(join(ci, 'wf-1.json'), '{}');
  await rm(snapshot);
  for (const content of [undefined, '{', '{}', '{"schema_version":"6"}', '{"schema_version":5}']) {
    if (content !== undefined) await writeFile(snapshot, content);
    await addObsoleteCiShards(skip, prev, stage);
    assert.equal(skip.size, 0, content);
  }
  await writeFile(snapshot, '{"schema_version":7,"sections":{}}');
  await addObsoleteCiShards(skip, prev, stage);
  assert.deepEqual(skip, new Set(['board/data/ci/wf-1.json']));
});
