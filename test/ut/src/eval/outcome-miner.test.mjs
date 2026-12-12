import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignChronologicalSplits,
  selectStratifiedSafeControls,
} from '../../../../dist/eval/outcome-miner.js';

test('assignChronologicalSplits enforces strict chronological train <= validation <= test boundaries', () => {
  // Out-of-order input must be sorted by merged_at ASC before splitting
  const items = [
    { pr_number: 8, merged_at: '2026-08-01T00:00:00.000Z' },
    { pr_number: 1, merged_at: '2026-01-01T00:00:00.000Z' },
    { pr_number: 5, merged_at: '2026-05-01T00:00:00.000Z' },
    { pr_number: 3, merged_at: '2026-03-01T00:00:00.000Z' },
    { pr_number: 6, merged_at: '2026-06-01T00:00:00.000Z' },
    { pr_number: 2, merged_at: '2026-02-01T00:00:00.000Z' },
    { pr_number: 7, merged_at: '2026-07-01T00:00:00.000Z' },
    { pr_number: 4, merged_at: '2026-04-01T00:00:00.000Z' },
  ];

  const assigned = assignChronologicalSplits(items);
  assert.equal(assigned.length, 8);
  const train = assigned.filter(a => a.split === 'train').map(a => a.item);
  const val = assigned.filter(a => a.split === 'validation').map(a => a.item);
  const tst = assigned.filter(a => a.split === 'test').map(a => a.item);

  assert.equal(train.length, 4);
  assert.equal(val.length, 2);
  assert.equal(tst.length, 2);
  assert.deepEqual(train.map(i => i.pr_number), [1, 2, 3, 4]);
  assert.deepEqual(val.map(i => i.pr_number), [5, 6]);
  assert.deepEqual(tst.map(i => i.pr_number), [7, 8]);
  assert.ok(train.at(-1).merged_at < val[0].merged_at);
  assert.ok(val.at(-1).merged_at < tst[0].merged_at);

  // Small sizes
  assert.deepEqual(assignChronologicalSplits([]), []);
  assert.deepEqual(assignChronologicalSplits([items[0]]).map(a => a.split), ['train']);
  assert.deepEqual(assignChronologicalSplits([items[0], items[1]]).map(a => a.split), ['train', 'test']);
  assert.deepEqual(assignChronologicalSplits([items[0], items[1], items[2]]).map(a => a.split), ['train', 'validation', 'test']);
});

test('selectStratifiedSafeControls deterministically samples evenly across timeline', () => {
  const safe = Array.from({ length: 10 }, (_, i) => ({
    pr_number: i + 1,
    merged_at: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
  }));
  const picked = selectStratifiedSafeControls(safe, 4);
  assert.equal(picked.length, 4);
  assert.deepEqual(picked.map(p => p.pr_number), [1, 3, 6, 8]);
  // Repeat call is deterministic
  assert.deepEqual(selectStratifiedSafeControls(safe, 4), picked);
});
