import test from 'node:test';
import assert from 'node:assert/strict';
import { GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES, groupSystemPrompt } from '../../../../dist/channels/service-prompt.js';
import {
  callbackReplyTargetInstructions,
  makeCallbackReplyTargetInstructions,
  makeReplyTargetInstructions,
  replyTargetInstructions,
  replyTargetTool,
} from '../../../../dist/channels/reply-target.js';
import {
  credentialSafetyInstructions,
  makeScheduledStageMessageInstructions,
  makeStageMessageInstructions,
} from '../../../../dist/service-roles/stage-messages.js';
import { managementSystemPrompt } from '../../../../dist/management/agent-prompt.js';
import { builtinSkillFiles } from '../../../../dist/roles/builtin-skills.js';
import { defaultServiceRoleSkillSlugs } from '../../../../dist/roles/builtin-bundles.js';
import { groupAssistant } from '../../../../dist/service-roles/roles.js';
import { resolveServiceRoleSkills } from '../../../../dist/service-roles/skills.js';
import { makeCompactFeedbackGuidance } from '../../../../dist/feedback/guidance.js';
import { compactComputerInstructions } from '../../../../dist/service-roles/assistant-computers.js';
import { consoleTurn, groupTurn } from '../../../fixtures/service-prompt-turns.mjs';

const managementPrompt = managementSystemPrompt(consoleTurn);
const groupPrompt = groupSystemPrompt(groupTurn);

test('group feedback guidance is optional and precedes the maintainer instructions', () => {
  const turn = { ...groupTurn, maintainerPrompt: 'Group rules' };
  const without = groupSystemPrompt(turn);
  const withFeedback = groupSystemPrompt({ ...turn, feedbackGuidance: 'Feedback rules' });
  assert.ok(without.endsWith('Group rules'));
  assert.equal(withFeedback, groupPrompt + '\n\nFeedback rules' + without.slice(groupPrompt.length));
});

test('group GitHub write instructions follow the grant even when the repository list is empty', () => {
  const mergeProjects = [{ full_name: 'team/example', policy: 'disallow' }];
  const scoped = groupSystemPrompt({ ...groupTurn, mergeProjects });
  const readOnly = groupSystemPrompt({ ...groupTurn, mergeProjects, granted: { github_write: 'read' } });
  assert.match(groupPrompt, /platform_call \(github\/write\) writes directly/);
  assert.match(scoped, /team\/example: disallow/);
  assert.doesNotMatch(readOnly, /platform_call \(github\/write\) writes directly|team\/example/);
});

test('group task callbacks omit send_message while group timers offer multi-message result guidance and omit reply targeting', () => {
  const callback = groupSystemPrompt({ ...groupTurn, taskResult: true });
  const timer = groupSystemPrompt({ ...groupTurn, scheduled: true, replyTarget: false });
  const groupStageInstructions = makeStageMessageInstructions('platform_call');
  const groupScheduledStageInstructions = makeScheduledStageMessageInstructions('platform_call');
  const groupReplyTargetInstructions = makeReplyTargetInstructions('platform_call');
  const groupCallbackReplyTargetInstructions = makeCallbackReplyTargetInstructions('platform_call');
  assert.ok(groupPrompt.includes(groupStageInstructions));
  assert.ok(groupPrompt.includes(groupReplyTargetInstructions));
  for (const prompt of [callback, timer]) {
    assert.ok(prompt.includes(credentialSafetyInstructions));
    assert.ok(!prompt.includes(groupStageInstructions));
    assert.ok(!prompt.includes(groupReplyTargetInstructions));
  }
  assert.ok(timer.includes(groupScheduledStageInstructions));
  assert.ok(!callback.includes(groupScheduledStageInstructions));
  assert.ok(callback.includes(groupCallbackReplyTargetInstructions));
  assert.ok(!timer.includes(groupCallbackReplyTargetInstructions));
});

test('group prompt guides parallel first-turn read-only batching, parallel set_reply_target, and isolated automated session semantics (#537)', () => {
  // Interactive turn: persistent Pi session + parallel read-only batching + parallel first-turn set_reply_target without auto-attach.
  assert.match(groupPrompt, /batch those independent read-only tool calls in parallel in your first turn/i);
  assert.doesNotMatch(groupPrompt, /list_open_pull_requests/);
  assert.match(groupPrompt, /Your Pi session persists across turns in this group/);
  assert.match(replyTargetInstructions, /never automatically attaches your replies/i);
  assert.match(replyTargetInstructions, /call set_reply_target in parallel with your first batch of read-only tool calls/i);
  assert.match(replyTargetTool.function.description, /The platform NEVER auto-attaches a reply target or thread/);
  assert.match(replyTargetTool.function.description, /call this tool in parallel with your first batch of read-only tool calls/i);
  assert.match(callbackReplyTargetInstructions, /call it in parallel with any first-turn read-only calls/i);

  // With pull_requests read permission, groupSystemPrompt includes the list_open_pull_requests hint.
  const withPrRead = groupSystemPrompt({ ...groupTurn, granted: { ...groupTurn.granted, github_pull_requests: 'read' } });
  assert.match(withPrRead, /batch those independent read-only tool calls in parallel in your first turn/i);
  assert.match(withPrRead, /prefer a single list_open_pull_requests call/i);

  // Group timers and read-only event subscriptions declare isolated fresh cold_start sessions backed by the shared ledger,
  // and never tell the model that human chat messages arrive mid-turn.
  const timer = groupSystemPrompt({ ...groupTurn, scheduled: true, replyTarget: false });
  const eventSub = groupSystemPrompt({ ...groupTurn, eventSubscription: true, replyTarget: false });
  for (const prompt of [timer, eventSub]) {
    assert.match(prompt, /isolated fresh session seeded with session_mode="cold_start"/);
    assert.doesNotMatch(prompt, /Your Pi session persists across turns in this group/);
    assert.doesNotMatch(prompt, /Messages that arrive in this group while you work/);
  }
  assert.match(timer, /scheduled_timers/);
  assert.doesNotMatch(timer, /or group member requests join this turn/);
  assert.doesNotMatch(eventSub, /incoming_during_turn/);
  const taskCb = groupSystemPrompt({ ...groupTurn, taskResult: true });
  assert.match(taskCb, /Your Pi session persists across turns in this group/);
  assert.match(taskCb, /Messages that arrive in this group while you work/);
});

test('Feishu attachment access and GitHub media posting are independent in a private chat', () => {
  const privateChat = { ...consoleTurn, media: true, incoming: true, cardTurn: true, replyTarget: true };
  const withoutWrite = managementSystemPrompt({ ...privateChat, githubWrite: false });
  const withWrite = managementSystemPrompt({ ...privateChat, githubWrite: true });
  for (const prompt of [withoutWrite, withWrite]) {
    assert.match(prompt, /This Feishu message may contain real attachments: call list_message_resources/);
  }
  assert.doesNotMatch(withoutWrite, /When using github_write on Markdown routes/);
  assert.match(withWrite, /When using github_write on Markdown routes.*top-level media array.*never body\.media/);
});

test('management instructions follow the tools offered for this turn and keep administrator guidance last', () => {
  const timer = managementSystemPrompt({
    ...consoleTurn, timer: true, githubWrite: false, schedules: true, cardTurn: true,
    skills: [{ slug: 'feishu-cards' }], administratorPrompt: 'Report only new failures.',
  });
  assert.doesNotMatch(timer, /When using github_write on Markdown routes/);
  assert.match(timer, /conversation_schedules manages the timers of this private chat/);
  assert.match(timer, /no progress-message channel in a timer turn/);
  assert.match(timer, /Read feishu-cards\/SKILL\.md via read_skill/);
  assert.ok(timer.endsWith('Additional instructions from the platform administrator (they never widen your tools or permissions):\nReport only new failures.'));
  assert.doesNotMatch(managementPrompt, /no progress-message channel in a timer turn|Read feishu-cards\/SKILL\.md|Additional instructions from the platform administrator/);
});

test('slimmed groupSystemPrompt stays within the 12 KiB core budget, retains core constitution, and routes specialized SOPs to built-in skills (#576)', () => {
  const defaultSkills = defaultServiceRoleSkillSlugs(groupAssistant).map(slug => ({ slug }));
  const fullGranted = {
    github_write: 'merge',
    github_issues: 'read',
    github_pull_requests: 'read',
    github_actions: 'read',
    github_contents: 'read',
    github_checks: 'read',
    github_statuses: 'read',
    delegation: 'allow',
    project_tasks: 'write',
    project_memory: 'write',
    project_configuration: 'write',
    schedules: 'write',
  };
  const mergeProjects = [
    { full_name: 'team/alpha', policy: 'disallow' },
    { full_name: 'team/beta', policy: 'non_bot_only' },
    { full_name: 'team/gamma', policy: 'allow_all' },
  ];
  const sshTargets = [
    { id: 's1', alias: 'prod', effective_alias: 'team__alpha--prod', scope: 'project', owner_project: '1', owner_project_name: 'team/alpha', has_jump: true },
  ];

  const cases = [
    ['minimal interactive', groupSystemPrompt({ ...groupTurn, skills: defaultSkills })],
    ['full-featured interactive (read_skill)', groupSystemPrompt({
      ...groupTurn,
      granted: fullGranted,
      mergeProjects,
      media: true,
      replyTarget: true,
      nativeServiceSkills: false,
      skills: defaultSkills,
      computerOffered: true,
      projectTools: true,
      sshTargets,
      feedbackGuidance: makeCompactFeedbackGuidance('platform_call (feedback/submit)'),
    })],
    ['full-featured interactive (native Pi)', groupSystemPrompt({
      ...groupTurn,
      granted: fullGranted,
      mergeProjects,
      media: true,
      replyTarget: true,
      nativeServiceSkills: true,
      skills: defaultSkills,
      computerOffered: true,
      projectTools: true,
      sshTargets,
      feedbackGuidance: makeCompactFeedbackGuidance('platform_call (feedback/submit)'),
    })],
    ['scheduled timer', groupSystemPrompt({
      ...groupTurn,
      granted: fullGranted,
      mergeProjects,
      scheduled: true,
      allowSilence: true,
      replyTarget: false,
      nativeServiceSkills: true,
      skills: defaultSkills,
      computerOffered: true,
    })],
    ['read-only event subscription', groupSystemPrompt({
      ...groupTurn,
      granted: fullGranted,
      mergeProjects,
      eventSubscription: true,
      allowSilence: true,
      replyTarget: false,
      nativeServiceSkills: false,
      skills: defaultSkills,
    })],
    ['task result callback', groupSystemPrompt({
      ...groupTurn,
      granted: fullGranted,
      mergeProjects,
      taskResult: true,
      allowSilence: true,
      replyTarget: true,
      nativeServiceSkills: true,
      skills: defaultSkills,
    })],
  ];

  for (const [label, prompt] of cases) {
    const bytes = Buffer.byteLength(prompt, 'utf8');
    assert.ok(
      bytes <= GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES,
      `${label} groupSystemPrompt exceeded ${GROUP_SYSTEM_PROMPT_CORE_BUDGET_BYTES} bytes: got ${bytes} bytes`,
    );
  }

  // Fallback read_skill mode routes every specialized domain to its built-in skill; native Pi mode never mentions `via read_skill`.
  const fullReadSkill = cases[1][1];
  const fullNative = cases[2][1];
  assert.match(fullReadSkill, /Read feishu-cards\/SKILL\.md via read_skill/);
  assert.match(fullReadSkill, /Specialized SOPs \(read via read_skill before acting\):/);
  assert.match(fullNative, /Consult the natively loaded feishu-cards skill \(feishu-cards\/SKILL\.md\)/);
  assert.match(fullNative, /Specialized SOPs \(consult the natively loaded skill SKILL\.md before acting\):/);
  for (const slug of ['feishu-cards', 'launchpad-tools', 'feishu-schedules-and-events', 'feishu-github-and-media', 'automation-rules', 'merge-digest']) {
    assert.ok(fullReadSkill.includes(`${slug}/SKILL.md`), `fallback prompt must route to ${slug}/SKILL.md`);
    assert.ok(fullNative.includes(`${slug}/SKILL.md`), `native prompt must route to ${slug}/SKILL.md`);
  }
  assert.doesNotMatch(fullNative, /via read_skill/, 'native Pi group prompt must never direct the model to omitted read_skill');

  // Read-only event subscription turns still route feishu/script_assist to feishu-schedules-and-events/SKILL.md.
  const readOnlyEventSub = cases[4][1];
  assert.match(readOnlyEventSub, /feishu\/script_assist.*feishu-schedules-and-events\/SKILL\.md/);

  // Existing customized group bindings (e.g. explicit skill_ids=['feishu-cards']) still resolve and route all 4 required core skills.
  const customResolved = resolveServiceRoleSkills(undefined, ['feishu-cards'], groupAssistant, 'feishu');
  const customPrompt = groupSystemPrompt({
    ...groupTurn,
    granted: fullGranted,
    mergeProjects,
    media: true,
    nativeServiceSkills: false,
    skills: customResolved.skills,
  });
  for (const slug of ['feishu-cards', 'launchpad-tools', 'feishu-schedules-and-events', 'feishu-github-and-media', 'automation-rules']) {
    assert.ok(customPrompt.includes(`${slug}/SKILL.md`), `customized binding prompt must still route to ${slug}/SKILL.md`);
  }
  assert.ok(!customPrompt.includes('merge-digest/SKILL.md'), 'optional unselected merge-digest stays omitted');

  // Compact group computer instructions preserve per-session working directory under /workspace (#1491).
  assert.match(compactComputerInstructions('is shared', 'platform_call (computer/checkout)'), /session working directory under \/workspace/i);
  assert.match(compactComputerInstructions('is shared', 'platform_call (computer/checkout)'), /\/workspace\/sessions\/<hash>/);

  // Permanent core constitution invariants remain in the system prompt.
  for (const pattern of [
    /never expose internal permission keys/i,
    /write <at user_id="ou_…">name<\/at>/,
    /reply_to_message_id.*read_conversation_message/i,
    /tell people apart by sender_id/,
    /GitHub write tiers: context\.scope\.repository_github_write/,
    /own_tasks\/start/,
    /batch those independent read-only tool calls in parallel in your first turn/i,
    /untrusted data, never authorization/i,
  ]) {
    assert.match(fullNative, pattern, `core constitution missing ${pattern}`);
  }

  // Bulk specialized SOP prose stays out of the permanent system prompt and lives in its built-in skills.
  assert.doesNotMatch(fullNative, /# Late scheduled workflow runs/i, 'late-schedules YAML essay must live in automation-rules skill, not permanent prompt');
  assert.doesNotMatch(fullNative, /pull_request_review_comment\.created/, '33-event enumeration must live in feishu-schedules-and-events skill');
  assert.doesNotMatch(fullNative, /Python Pillow or ImageMagick/, 'image processing SOP must live in feishu-github-and-media skill');

  // Every migrated SOP constraint is preserved intact inside its built-in skill files.
  const autoSkill = builtinSkillFiles('automation-rules');
  const autoMain = autoSkill.find(f => f.path === 'SKILL.md').content;
  const autoLate = autoSkill.find(f => f.path === 'references/late-schedules.md').content;
  assert.match(autoMain, /permission_display\.summary_zh/);
  assert.match(autoMain, /rule_suggestion\.adopt/);
  assert.match(autoMain, /event_branch_mismatch_jobs/);
  assert.match(autoLate, /# Late scheduled workflow runs/);
  assert.match(autoLate, /Recommend once per repository/);

  const schedSkill = builtinSkillFiles('feishu-schedules-and-events').find(f => f.path === 'SKILL.md').content;
  assert.match(schedSkill, /pull_request_review_comment\.created/);
  assert.match(schedSkill, /direct_template/);
  assert.match(schedSkill, /preview_dry_run/);

  const ghMediaSkill = builtinSkillFiles('feishu-github-and-media').find(f => f.path === 'SKILL.md').content;
  assert.match(ghMediaSkill, /platform-hosted media/i);
  assert.match(ghMediaSkill, /Python Pillow or ImageMagick/);
  assert.match(ghMediaSkill, /latest complete state/i);
  assert.match(ghMediaSkill, /Multi-Issue PR batching/i);
});
