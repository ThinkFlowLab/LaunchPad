import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingPromptCard, bindingSuccessCard, unlinkedReceiptCard, wrongConnectorCard,
} from '../../../../dist/channels/binding-cards.js';

const app = { appName: '<Bot>', enterprise: 'Team' };
const bindUrl = 'https://example.org/#/identity/feishu?bind=app1';

test('binding prompts escape Markdown fields and keep a usable fallback without a console URL', () => {
  const input = { ...app, orgNames: ['<A>', 'B', 'C'], intro: '<Intro>' };
  const { payload, fallbackText } = bindingPromptCard({ ...input, bindUrl });
  assert.equal(payload.header.text_tag_list[0].text.content, '仅限 3 个指定组织');
  const [body, actions] = payload.body.elements;
  assert.match(body.content, /^&lt;Intro&gt;/);
  assert.match(body.content, /&lt;Bot&gt;（Team）/);
  assert.match(body.content, /&lt;A&gt;、B、C/);
  assert.equal(actions.columns[0].elements[0].behaviors[0].default_url, bindUrl);
  assert.ok(fallbackText.includes(bindUrl));
  const offline = bindingPromptCard({ ...input, bindUrl: '' });
  assert.equal(offline.payload, undefined);
  assert.match(offline.fallbackText, /个人设置 → 我的飞书 → 创建个人绑定/);
  assert.match(offline.fallbackText, /<A>、B、C/);
});

test('success receipts preserve the unlink action and distinguish access from reauthorization', () => {
  const input = { ...app, accountName: '<user>', identityId: 'i1', orgNames: ['org'], manageUrl: '' };
  const { payload, fallbackText } = bindingSuccessCard({ ...input, warning: 'no_projects' });
  const [body, actions] = payload.body.elements;
  assert.match(body.content, /&lt;user&gt;/);
  assert.match(body.content, /尚无可访问的项目/);
  assert.match(fallbackText, /组织 org 尚无可访问的项目/);
  assert.equal(actions.columns.length, 1);
  assert.deepEqual(actions.columns[0].elements[0].behaviors, [
    { type: 'callback', value: { card: 'binding:i1', act: 'unlink' } },
  ]);
  const stale = bindingSuccessCard({ ...input, warning: 'reauthorize' });
  assert.match(stale.payload.body.elements[0].content, /GitHub 授权已失效/);
  assert.match(stale.fallbackText, /GitHub 授权已失效/);
  assert.doesNotMatch(stale.fallbackText, /尚无可访问的项目/);
});

test('wrong-connector cards omit the target when no public name was supplied', () => {
  const input = { currentAppName: app.appName, targetAppName: '', bindUrl };
  const { payload, fallbackText } = wrongConnectorCard(input);
  assert.doesNotMatch(payload.body.elements[0].content, /属于全平台机器人/);
  assert.doesNotMatch(fallbackText, /属于全平台机器人/);
  assert.match(fallbackText, /原绑定码未被消费/);
  const offline = wrongConnectorCard({ ...input, bindUrl: '', targetAppName: 'Public' });
  assert.equal(offline.payload, undefined);
  assert.match(offline.fallbackText, /全平台机器人「Public」/);
});

test('unlink receipts offer rebinding only with a console URL', () => {
  const receipt = unlinkedReceiptCard({ ...app, bindUrl });
  assert.equal(receipt.config.enable_forward, false);
  assert.deepEqual(receipt.body.elements[1].columns[0].elements[0].behaviors, [
    { type: 'open_url', default_url: bindUrl },
  ]);
  assert.equal(unlinkedReceiptCard({ ...app, bindUrl: '' }).body.elements.length, 1);
});
