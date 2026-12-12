import test from 'node:test';
import assert from 'node:assert/strict';
import { feishuMarkdown, markdownPosts } from '../../../../dist/channels/format.js';
import { buildFeishuCard, FeishuCardTurn, sanitizeCardMarkdown } from '../../../../dist/channels/cards.js';
import { MentionGate, mentionIds, mentionLimit } from '../../../../dist/channels/mentions.js';

// The group's cached members as ChannelMembers.mentionable returns them: a name, '' for an unnamed member, else undefined.
const members = { ou_alice: '王小明', ou_bob: '' };
const known = id => members[id];
const gate = () => new MentionGate(known);
const posts = (value, mentions) => markdownPosts(value, '', mentions).map(p => p.zh_cn.content[0][0]);

test('post Markdown renders a native mention only for an admitted open_id; everything else stays plain text', () => {
  const out = feishuMarkdown('请 <at user_id="ou_alice">Alice</at> 和 <at id=ou_bob></at> 看下，'
    + '<at user_id="ou_mallory">Mallory</at> <at user_id="all">所有人</at> <at user_id="all"></at> <at user_id="ou_x y">坏</at> <at email=a@b.c>邮件</at>', '', gate());
  // The cached name wins over the model's; an unnamed member keeps whatever name the model wrote.
  assert.match(out, /请 <at user_id="ou_alice">王小明<\/at> 和 <at user_id="ou_bob"><\/at> 看下/);
  // A non-member, `all` and a malformed id all read as plain names; an unsupported shape is escaped like any other raw HTML.
  assert.match(out, /@Mallory @所有人 @所有人 @坏 &lt;at email=a@b.c&gt;邮件&lt;\/at&gt;$/);
  assert.equal((out.match(/<at /g) ?? []).length, 2, out);
  // Models writing Chinese often use curly quotes; the id inside is checked all the same.
  assert.equal(feishuMarkdown('<at user_id=“ou_alice”>A</at> <at user_id=‘ou_mallory’>M</at>', '', gate()), '<at user_id="ou_alice">王小明</at> @M');
  assert.equal(sanitizeCardMarkdown('<at id=“ou_bob”></at>', '', s => s, gate()), '<at id=ou_bob></at>');
  // They also nest curly quotes in ASCII ones. A user_id/id tag that still holds no bare id reads as the name, never as markup.
  assert.equal(feishuMarkdown('<at user_id="“ou_alice”">A</at> <at user_id=\'‘ou_bob’\'>B</at> <at user_id="ou_alice" x="1">X</at>', '', gate()),
    '<at user_id="ou_alice">王小明</at> <at user_id="ou_bob">B</at> @X');
  assert.equal(sanitizeCardMarkdown('<at id="“ou_bob”"></at> <at id="ou_alice" x="1">X</at>', '', s => s, gate()), '<at id=ou_bob></at> @X');
  // Without a gate (private chats, task results, notices) no mention renders, but the name stays readable.
  assert.equal(feishuMarkdown('<at user_id="ou_alice">Alice</at> 你好'), '@Alice 你好');
});

test('mentions never render inside code, never cross the per-message cap, and repeat the same person freely', () => {
  const code = feishuMarkdown('`<at user_id="ou_alice">A</at>`\n\n```\n<at user_id="ou_alice">A</at>\n```', '', gate());
  assert.ok(code.startsWith('`<at user_id="ou_alice">A</at>`') && code.includes('```\n<at user_id="ou_alice">A</at>\n```'), code);
  const many = Object.fromEntries(Array.from({ length: mentionLimit + 2 }, (_, i) => ['ou_m' + i, 'M' + i]));
  const capped = new MentionGate(id => many[id]);
  const text = Object.keys(many).map(id => `<at user_id="${id}">x</at>`).join(' ') + ' <at user_id="ou_m0">again</at>';
  const out = feishuMarkdown(text, '', capped);
  assert.equal((out.match(/<at user_id=/g) ?? []).length, mentionLimit + 1, out);
  assert.match(out, /@x @x <at user_id="ou_m0">M0<\/at>$/);
  assert.equal(capped.refused, 2);
});

test('post chunks keep each mention whole; an oversized block sent as plain text names people without tags', () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `第 ${i} 段 <at user_id="ou_alice">A</at> ` + '内容'.repeat(400));
  const chunks = posts(paragraphs.join('\n\n'), gate());
  assert.ok(chunks.length > 1 && chunks.every(c => c.tag === 'md'));
  for (const c of chunks) assert.equal((c.text.match(/<at user_id="ou_alice">王小明<\/at>/g) ?? []).length, (c.text.match(/第 \d+ 段/g) ?? []).length);
  const huge = posts('<at user_id="ou_alice">A</at> ' + '单'.repeat(30000) + ' <at user_id="ou_bob">Bob</at>', gate());
  assert.ok(huge.length > 1 && huge.every(c => c.tag === 'text'));
  const joined = huge.map(c => c.text).join('');
  assert.ok(joined.startsWith('@王小明 单') && joined.endsWith('单 @Bob') && !joined.includes('<at'), joined.slice(-40));
});

test('card markdown renders admitted mentions natively, writes the rest as text and still escapes every other tag', () => {
  const md = sanitizeCardMarkdown('<at user_id="ou_alice">A</at> <at id=ou_bob></at> <at id="ou_bob">B</at> <at id=all></at> '
    + '<at user_id="ou_mallory">Mallory</at> <at ids=ou_alice,ou_bob></at> <font color="red">ok</font> <img src=x>', '', s => s, gate());
  assert.match(md, /^<at id=ou_alice><\/at> <at id=ou_bob><\/at> <at id=ou_bob><\/at> @所有人 @Mallory /);
  assert.match(md, /&lt;at ids=ou_alice,ou_bob&gt;&lt;\/at&gt; <font color='red'>ok<\/font> &lt;img src=x&gt;$/);
  // The default gate admits nobody.
  assert.equal(sanitizeCardMarkdown('<at id=ou_alice></at> hi'), '@用户 hi');
});

test('a staged card mentions only in markdown and lark_md text, and tells the model which mentions became text', async () => {
  const card = { card: { elements: [
    { tag: 'markdown', content: '<at user_id="ou_alice">A</at> 请处理，<at user_id="ou_eve">Eve</at>' },
    { tag: 'div', text: { tag: 'lark_md', content: '<at id=ou_bob></at>' } },
    { tag: 'table', columns: [{ name: 'who', display_name: '负责人', data_type: 'lark_md' }], rows: [{ who: '<at id=ou_alice></at>' }] },
  ] } };
  const staged = buildFeishuCard(card, { mentions: gate() });
  const [markdown, div, table] = staged.spec.elements;
  assert.equal(markdown.content, '<at id=ou_alice></at> 请处理，@Eve');
  assert.equal(div.text.content, '<at id=ou_bob></at>');
  assert.equal(table.rows[0].who, '@用户');
  const turn = new FeishuCardTurn('', s => s, undefined, () => known), result = (await turn.execute(card));
  assert.equal(result.staged, true);
  assert.equal(result.mentions_as_text, 1);
  assert.match(result.mention_notice, /list_chat_members/);
  // A chat without mentions (a private chat) reports nothing and renders none.
  const personal = new FeishuCardTurn('', s => s);
  assert.equal((await personal.execute(card)).mentions_as_text, undefined);
  assert.ok(!JSON.stringify(personal.staged.spec).includes('<at'));
});

test('mentionIds finds the open_ids a text tries to mention, in both forms', () => {
  assert.deepEqual(mentionIds('<at user_id="ou_a">A</at> <at id=ou_b></at> <at user_id=“ou_c”>C</at> <at user_id="“ou_d”">D</at> <at id=all></at> `x`'),
    ['ou_a', 'ou_b', 'ou_c', 'ou_d']);
});
