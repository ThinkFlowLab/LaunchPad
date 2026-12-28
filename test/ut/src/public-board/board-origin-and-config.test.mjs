import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { openStore, seed } from '../../../fixtures/store.mjs';
import {
  deploymentBoardOrigin,
  hostMatchesOrigin,
  originHostname,
  parseHostHeader,
  sameOriginHostname,
} from '../../../../dist/onboarding/public-url.js';
import {
  BUILTIN_BOARD_TABS,
  defaultProjectBoardConfig,
  normalizeStoredBoardConfig,
  parseProjectBoardConfigInput,
  readProjectBoardSettings,
} from '../../../../dist/public-board/config.js';
import {
  boardOriginView,
  boardStatus,
  configurePublicBoard,
  effectiveBoardOrigin,
  independentBoardOrigin,
  publishedRepositories,
} from '../../../../dist/public-board/state.js';
import { Onboarding } from '../../../../dist/onboarding/service.js';

test('BOT_PUBLIC_BOARD_ORIGIN validates format, rejects console hostname collisions, and is wired in compose.yaml', () => {
  assert.equal(deploymentBoardOrigin({}), undefined);
  assert.equal(deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: '   ' }), undefined);
  assert.equal(deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: 'https://boards.example.com/' }), 'https://boards.example.com');
  assert.equal(deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: 'https://boards.example.com' }, 'https://bot.example.com'), 'https://boards.example.com');
  // Local dev/test allows localhost vs 127.0.0.1 because they are distinct hostnames and do not share cookies.
  assert.equal(deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: 'http://localhost:8791' }, 'http://127.0.0.1:8791'), 'http://localhost:8791');
  assert.equal(deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: 'http://127.0.0.1:8791' }, 'http://localhost:8791'), 'http://127.0.0.1:8791');

  // Same hostname (even with different ports or casing) is rejected to prevent cookie sharing across ports.
  for (const [board, consoleOrigin] of [
    ['https://bot.example.com', 'https://bot.example.com'],
    ['https://BOT.EXAMPLE.COM', 'https://bot.example.com'],
    ['https://bot.example.com:8443', 'https://bot.example.com'],
    ['http://127.0.0.1:8792', 'http://127.0.0.1:8791'],
  ]) {
    assert.throws(
      () => deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: board }, consoleOrigin),
      /different hostname/,
      `${board} vs ${consoleOrigin}`,
    );
  }

  for (const bad of [
    'http://boards.example.com',
    'https://boards.example.com/path',
    'https://boards.example.com?a=1',
    'https://user:pass@boards.example.com',
    'not-a-url',
    'http://192.168.1.5:8791',
  ]) {
    assert.throws(() => deploymentBoardOrigin({ BOT_PUBLIC_BOARD_ORIGIN: bad }), /BOT_PUBLIC_BOARD_ORIGIN/, bad);
  }

  const compose = parseYaml(readFileSync('docker/compose.yaml', 'utf8'));
  const botEnv = compose?.services?.bot?.environment ?? {};
  assert.equal(botEnv.BOT_PUBLIC_BOARD_ORIGIN, '${BOT_PUBLIC_BOARD_ORIGIN:-}');
});

test('Host header parsing and hostname matching handle ports, casing, trailing dots, and malformed inputs', () => {
  assert.deepEqual(parseHostHeader('Boards.Example.COM:443'), { host: 'boards.example.com:443', hostname: 'boards.example.com' });
  assert.deepEqual(parseHostHeader('boards.example.com.'), { host: 'boards.example.com.', hostname: 'boards.example.com' });
  assert.deepEqual(parseHostHeader('localhost:8791'), { host: 'localhost:8791', hostname: 'localhost' });
  for (const bad of [undefined, '', '  ', 'evil.com/path', 'user@boards.example.com', 'a b.com', 'boards.example.com\r\nX-Test: 1']) {
    assert.equal(parseHostHeader(bad), null, String(bad));
  }

  assert.equal(originHostname('https://Boards.Example.com.'), 'boards.example.com');
  assert.equal(sameOriginHostname('https://boards.example.com', 'https://BOARDS.example.com:8443'), true);
  assert.equal(sameOriginHostname('https://boards.example.com', 'https://bot.example.com'), false);
  assert.equal(hostMatchesOrigin('boards.example.com', 'https://boards.example.com'), true);
  assert.equal(hostMatchesOrigin('BOARDS.EXAMPLE.COM:443', 'https://boards.example.com'), true);
  assert.equal(hostMatchesOrigin('bot.example.com', 'https://boards.example.com'), false);
  assert.equal(hostMatchesOrigin('localhost:12345', 'http://localhost:12345'), true);
  assert.equal(hostMatchesOrigin('127.0.0.1:12345', 'http://localhost:12345'), false);
});

test('parseProjectBoardConfigInput validates bounds, rejects invalid fields, and round-trips non-default back to default', () => {
  const base = defaultProjectBoardConfig();
  assert.deepEqual(base, {
    title_label: null,
    stale_days: 30,
    review_sla_days: 3,
    pr_idle_days: 14,
    branch_lines: [],
    internal_contributors: [],
    builtin_tabs: BUILTIN_BOARD_TABS.map(id => ({ id, enabled: true })),
  });

  // Update every field to non-default values.
  const custom = parseProjectBoardConfigInput({
    expected_revision: 1,
    title_label: '  Staging Board  ',
    stale_days: 14,
    review_sla_days: 5,
    pr_idle_days: 21,
    branch_lines: [
      { key: 'release-1-2', ref: 'release/1.2', historical_refs: [{ ref: 'v1.2', before: '2026-06-01T00:00:00+08:00' }] },
      { key: 'dev', ref: 'develop' },
    ],
    internal_contributors: ['Alice', 'bob', 'alice', 'bot-helper[bot]'],
    builtin_tabs: [
      { id: 'ci', enabled: true },
      { id: 'overview', enabled: true },
      { id: 'management', enabled: true },
      { id: 'prs', enabled: false },
      { id: 'issues', enabled: true },
    ],
  }, base);
  assert.equal(custom.title_label, 'Staging Board');
  assert.equal(custom.stale_days, 14);
  assert.equal(custom.review_sla_days, 5);
  assert.equal(custom.pr_idle_days, 21);
  assert.deepEqual(custom.branch_lines, [
    { key: 'release-1-2', ref: 'release/1.2', historical_refs: [{ ref: 'v1.2', before: '2026-05-31T16:00:00Z' }] },
    { key: 'dev', ref: 'develop' },
  ]);
  assert.deepEqual(custom.internal_contributors, ['Alice', 'bob', 'bot-helper[bot]']);
  assert.deepEqual(custom.builtin_tabs, [
    { id: 'ci', enabled: true },
    { id: 'overview', enabled: true },
    { id: 'management', enabled: true },
    { id: 'prs', enabled: false },
    { id: 'issues', enabled: true },
  ]);

  // Omitting untouched fields preserves saved values without overwriting them.
  const partial = parseProjectBoardConfigInput({ expected_revision: 2, stale_days: 45 }, custom);
  assert.equal(partial.stale_days, 45);
  assert.equal(partial.title_label, 'Staging Board');
  assert.deepEqual(partial.branch_lines, custom.branch_lines);
  assert.deepEqual(partial.internal_contributors, custom.internal_contributors);
  assert.deepEqual(partial.builtin_tabs, custom.builtin_tabs);

  // Explicit reset back to defaults round-trips cleanly, and internal_contributors: null restores bundled repo defaults.
  const reverted = parseProjectBoardConfigInput({
    expected_revision: 3,
    title_label: '',
    stale_days: 30,
    review_sla_days: 3,
    pr_idle_days: 14,
    branch_lines: [],
    internal_contributors: [],
    builtin_tabs: BUILTIN_BOARD_TABS.map(id => ({ id, enabled: true })),
  }, partial);
  assert.deepEqual(reverted, base);
  const bundledRestored = parseProjectBoardConfigInput({
    expected_revision: 4,
    internal_contributors: null,
  }, reverted, 'openJiuwen-ai/DigitalMate');
  assert.ok(bundledRestored.internal_contributors.includes('huben0423-hw'));

  // Strict rejections for unknown fields, out-of-range values, duplicates, and all-tabs-disabled.
  const badCases = [
    [{ unknown_field: 1 }, /unknown_field|unexpected/i],
    [{ title_label: 'a'.repeat(65) }, /invalid_board_title_label/],
    [{ title_label: 'bad\nline' }, /invalid_board_title_label/],
    [{ stale_days: 0 }, /invalid_board_stale_days/],
    [{ stale_days: 3651 }, /invalid_board_stale_days/],
    [{ stale_days: 7.5 }, /invalid_board_stale_days/],
    [{ review_sla_days: 0 }, /invalid_board_review_sla_days/],
    [{ review_sla_days: 366 }, /invalid_board_review_sla_days/],
    [{ pr_idle_days: 0 }, /invalid_board_pr_idle_days/],
    [{ pr_idle_days: 3651 }, /invalid_board_pr_idle_days/],
    [{ branch_lines: [{ key: 'BadKey', ref: 'main' }] }, /invalid_branch_line_key/],
    [{ branch_lines: [{ key: 'rel', ref: 'bad ref' }] }, /invalid_branch_line_ref/],
    [{ branch_lines: [{ key: 'rel', ref: 'a..b' }] }, /invalid_branch_line_ref/],
    [{ branch_lines: [{ key: 'dup', ref: 'r1' }, { key: 'dup', ref: 'r2' }] }, /duplicate_branch_line_key/],
    [{ branch_lines: [{ key: 'k1', ref: 'same' }, { key: 'k2', ref: 'same' }] }, /duplicate_branch_line_ref/],
    [{ branch_lines: [{ key: 'rel', ref: 'release/1', historical_refs: [{ ref: 'old', before: '2026-01-01' }] }] }, /invalid_branch_line_historical_refs/],
    [{ branch_lines: Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, ref: `r/${i}` })) }, /invalid_branch_lines/],
    [{ internal_contributors: ['bad login!'] }, /invalid_internal_contributors/],
    [{ internal_contributors: Array.from({ length: 501 }, (_, i) => `user${i}`) }, /invalid_internal_contributors/],
    [{ builtin_tabs: [{ id: 'overview', enabled: true }] }, /invalid_builtin_tabs/],
    [{ builtin_tabs: [
      { id: 'overview', enabled: false },
      { id: 'management', enabled: false },
      { id: 'issues', enabled: false },
      { id: 'prs', enabled: false },
      { id: 'ci', enabled: false },
    ] }, /at_least_one_tab_required/],
  ];
  for (const [input, pattern] of badCases) {
    assert.throws(() => parseProjectBoardConfigInput(input, base), pattern, JSON.stringify(input));
  }

  // Legacy 4-tab stored configs seamlessly backfill 'management' right after 'overview' while preserving custom order.
  const legacy4Default = normalizeStoredBoardConfig(JSON.stringify({
    builtin_tabs: [
      { id: 'overview', enabled: true },
      { id: 'issues', enabled: true },
      { id: 'prs', enabled: false },
      { id: 'ci', enabled: true },
    ],
  }));
  assert.deepEqual(legacy4Default.config.builtin_tabs, [
    { id: 'overview', enabled: true },
    { id: 'management', enabled: true },
    { id: 'issues', enabled: true },
    { id: 'prs', enabled: false },
    { id: 'ci', enabled: true },
  ]);
  const legacy4CustomFirst = normalizeStoredBoardConfig(JSON.stringify({
    builtin_tabs: [
      { id: 'ci', enabled: true },
      { id: 'overview', enabled: true },
      { id: 'issues', enabled: true },
      { id: 'prs', enabled: true },
    ],
  }));
  assert.deepEqual(legacy4CustomFirst.config.builtin_tabs.map(t => t.id), ['ci', 'overview', 'management', 'issues', 'prs']);

  // Corrupt stored config_json degrades safely to defaults instead of throwing.
  const corrupt = normalizeStoredBoardConfig('{not-valid-json');
  assert.deepEqual(corrupt.config, base);
  const allOff = normalizeStoredBoardConfig(JSON.stringify({
    builtin_tabs: BUILTIN_BOARD_TABS.map(id => ({ id, enabled: false })),
  }));
  assert.equal(allOff.config.builtin_tabs[0].enabled, true, 'corrupt all-disabled tabs keep first tab visible');
});

test('preserves explicit visibility and separates config-only edits from visibility overrides', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => store.closeAsync());
  await store.pg.sql`INSERT INTO public_board_settings(repository_id,enabled,enabled_explicit,config_json,revision)
    VALUES('101',1,1,'{}',1), ('202',0,1,'{}',1)`;
  const r101 = await readProjectBoardSettings(store, '101');
  assert.equal(r101.enabled_explicit, true);
  assert.equal(r101.enabled, true);
  assert.equal(r101.revision, 1);
  assert.deepEqual(r101.config, defaultProjectBoardConfig());

  const r202 = await readProjectBoardSettings(store, '202');
  assert.equal(r202.enabled_explicit, true);
  assert.equal(r202.enabled, false);

  const accountId = 'a'.repeat(48);
  await seed(store, `INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,'bot_account',?,?)`,
    accountId, 'Bot', store.secrets.seal({ token: 'secret-token' }, `account:${accountId}`), new Date().toISOString(),
  );
  const now = new Date().toISOString();
  // 101: private repo with explicit enabled=1 (must stay published).
  // 202: public repo with explicit enabled=0 (must stay hidden).
  // 303: public repo with config_json saved (enabled_explicit=0) -> published while public, stops when turned private.
  await seed(store, `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at) VALUES
    (?,'101','1','octo/explicit-on','10','octo',1,1,?),
    (?,'202','1','octo/explicit-off','10','octo',0,1,?),
    (?,'303','1','octo/config-only','10','octo',0,1,?)`, accountId, now, accountId, now, accountId, now);
  await seed(store,
    `INSERT INTO public_board_settings(repository_id,enabled,enabled_explicit,config_json,revision) VALUES('303',0,0,?,2)`,
    JSON.stringify({ stale_days: 10 }),
  );

  assert.deepEqual((await publishedRepositories(store)).map(r => String(r.repository_id)), ['303', '101']);

  // Turning 303 private automatically removes it because enabled_explicit=0 (config edit did NOT grant public visibility).
  await seed(store, "UPDATE installed_repositories SET private=1 WHERE repository_id='303'");
  assert.deepEqual((await publishedRepositories(store)).map(r => String(r.repository_id)), ['101']);

  // Without an independent board origin, public boards NEVER fall back to onboarding.public:
  // effectiveBoardOrigin stays empty and boardStatus reports state='origin_required' with url=null.
  await store.settings.set('onboarding.public', { origin: 'https://bot.example.com' });
  assert.equal(independentBoardOrigin(store), undefined);
  assert.equal(effectiveBoardOrigin(store), '');
  assert.deepEqual(await boardStatus(store, '101'), { enabled: true, state: 'origin_required', url: null });
  assert.deepEqual(await boardStatus(store, '202'), { enabled: false, state: 'off', url: null });

  // Independent board origin priority: console setting overrides env deployment origin; boardStatus uses independent origin only.
  configurePublicBoard(store, { publicBoardOrigin: 'https://env-boards.example.com' });
  assert.equal(independentBoardOrigin(store), 'https://env-boards.example.com');
  assert.equal(effectiveBoardOrigin(store), 'https://env-boards.example.com');
  assert.equal(boardOriginView(store).source, 'deployment');
  assert.deepEqual(await boardStatus(store, '101'), {
    enabled: true,
    state: 'collecting',
    url: 'https://env-boards.example.com/boards/octo/explicit-on/',
  });

  await store.settings.set('public_board.origin', { origin: 'https://saved-boards.example.com', checked_at: now });
  assert.equal(independentBoardOrigin(store), 'https://saved-boards.example.com');
  assert.equal(effectiveBoardOrigin(store), 'https://saved-boards.example.com');
  assert.equal(boardOriginView(store).source, 'console');
  assert.equal((await boardStatus(store, '101')).url, 'https://saved-boards.example.com/boards/octo/explicit-on/');

  // F2 regression: when onboarding.public differs from deployment BOT_PUBLIC_ORIGIN (e.g. during domain migration),
  // neither checkBoardOrigin nor boardOriginView may treat BOT_PUBLIC_ORIGIN's hostname as an independent board origin.
  configurePublicBoard(store, { publicOrigin: 'https://deploy-console.example.com', publicBoardOrigin: 'https://env-boards.example.com' });
  const onboarding = new Onboarding(store, { probe: async () => ({ status: 200, body: '{}' }) });
  await assert.rejects(
    () => onboarding.checkBoardOrigin('https://deploy-console.example.com', ['https://bot.example.com']),
    err => err?.status === 400 && err?.code === 'board_origin_must_differ_from_console',
  );
  // Even if an old settings row matches BOT_PUBLIC_ORIGIN, boardOriginView refuses it and falls back cleanly.
  await store.settings.set('public_board.origin', { origin: 'https://deploy-console.example.com', checked_at: now });
  assert.equal(independentBoardOrigin(store), 'https://env-boards.example.com');
  assert.equal(boardOriginView(store).source, 'deployment');
});
