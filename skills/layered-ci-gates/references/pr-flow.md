# Choosing when to spend CI resources

Use the team's names in the recommendation. First identify what must pass **before merge**, what an external contributor can trigger on every push, and what consumes scarce hardware, a dedicated cluster or paid calls. Compare feasible options and ask the maintainer to choose. The stages, label, command, scoring and notifications below are examples.

## Map the team's layers

This stratification is advisory rather than rigid. Some teams call the first expensive suite **L2** because L2 already requires dedicated resources or incurs material run cost, while **L3 is a higher-cost superset of L2** that runs across multiple PRs (for example post-merge or several times per day) rather than per PR. Under that model, **every layer from L2 upward must wait for controlled review before running**; if a team considers its L2 cheap enough to run unconditionally on every PR, it is effectively operating at the L1 tier. In this guide “controlled L2” means that first gated per-PR suite. The [cumulative profiles](layers.md) call the cheap PR suite L2 and the queue gate L3. Map **commands, events and trust** before comparing numbers. Give the mapping once, then use one vocabulary throughout the plan. For example, if L3 means post-merge, call the earlier gate “queue validation” throughout. Keep the cheap suite running even when access to an expensive runner is gated.

| Team term | Example scope and trigger | Fit with the cumulative profiles |
|---|---|---|
| Common | Contribution guide, PR checklist, test conventions and a failure guide with owners and reproduction steps | Use for self-checks, project review and Actions diagnosis across layers |
| L1 | Lint and local logic/unit tests on PR open and update | Static L1 and fast hermetic parts of PR L2 |
| Controlled L2 | Core E2E, service startup or mandatory scarce-resource tests gated per PR before merge | Cheap, hermetic cases stay in PR L2. Gate costly cases as below, typically via label or queue L3 |
| L3 | Higher-cost superset of L2 running post-merge or across batches of multiple PRs (several times per day): real data and deployment combinations, correctness baselines, p99 latency and throughput | Post-merge or multi-PR batch feedback. Keep any merge blockers in the pre-merge gate |
| L4 | Nightly full matrix, load and performance trends, runnable documentation examples | Daily L4 |
| L5 | Weekly or pre-release soak, leak detection, dependency loss and recovery under resource pressure | Scheduled reliability runs and release L5. Keep publication separate |

Example feedback targets are minutes for L1, under 15 minutes through controlled L2, 30 minutes for post-merge and three hours nightly. Size these from actual runs. For L3–L5 name an owner, a failure destination (Actions diagnosis linked to an issue or Feishu alert), and a recovery check. For example, page the service owner on an accuracy regression and verify the fix on main before release. Split slow suites with approval, track flaky tests to a responsible owner and never count quarantine as success.

## Walk through a PR

1. On open and each push, repository Actions run cheap checks first. Failures block progress and link to the local command.
2. Use the Common checklist for project review. A LaunchPad event trigger can target the PR after a successful L1 workflow or job (`target_mode: "pull_request"`). Check for duplicate review triggers. Explain the current stage, blockers and next action using the configured Check Run (e.g. `launchpad/code-review`). A blocking finding turns the check red. Require green before proceeding. A score can inform the verdict. Never require a fixed `score` field.
3. Match changed paths and requested reviewers or teams against CODEOWNERS. After prerequisites pass, each owner reviews under their own identity and can approve or escalate.
4. For the label route, a maintainer verifies approvals and green checks for the current head, then adds an agreed label such as `PR-ready`.
5. Actions validate the grant and run controlled L2 for that head. Require a successful result on the current SHA before merge.
6. Periodically send maintainers a Feishu group or private digest of merge-ready PRs. A human confirms the merge. For queue routes replace steps 4–6 with a digest of **ready to enqueue** PRs, maintainer confirmation, then candidate checks and automatic merge under the ruleset.

Code owners and maintainers can each use a private personal skill and delegate. Start in `shadow` for previews. Active actions need explicit personal authorization, live GitHub permissions and an allowlist (e.g. `label.add:PR-ready`). Escalate self-review, sensitive files or missing authority to a human. When contributors reply to dispute or clarify a delegate's finding, enabling PR comment rebuttal (`issue_comment.created`) lets the delegate re-evaluate safely under a per-head round cap and anti-injection guardrails (by default, replies may post a `COMMENT` explanation, while any waiver, `APPROVE` or label override escalates to the human owner via Feishu DM). For a configured assistant with `merge-digest`, use `list_open_pull_requests` when available and stay silent on empty scheduled results (`stay_silent`). A digest grants no permission. Interactive merge or `enqueue` requires the user's own permission and confirmation bound to the current `head_sha`. Keep workflow changes for human review and merge on GitHub.

## Compare the routes

| Route | When to suggest it | Effect and trade-off |
|---|---|---|
| Direct PR | Cheap, isolated and credential-free | Fastest feedback with no manual step. Every push spends resources |
| Label | No queue, or a green PR result is required before handoff | Visible before merge. Maintainer acts twice (grant, merge). A push needs a fresh grant, the base can move, and adding a queue may repeat the work |
| A — Merge Queue | Queue enabled, reliable L1 and review, high first-pass rate | One enqueue decision. Skip the expensive PR run and test the candidate including the current base and earlier PRs. Slow or failed candidates delay the queue and can cause rebuilds |
| B — Queue with optional preflight | Busy queue where large or risky changes often disrupt later entries | Use A normally. A maintainer can request one early run via e.g. `/run-l2` or a label removed on consumption. Budget for another workflow and both runs on selected changes. A preflight never substitutes for candidate checks |

For A and B require review before enqueue. Use [one aggregate check](github-setup.md#one-stable-aggregate-check) on both events. On the PR require the cheap profile and verify review separately. On `merge_group: checks_requested` rerun it and require the expensive suite on the **group SHA**. Never wait for a queue-only result before enqueue. Estimate cost from candidate builds including retries, plus preflights. Tune build concurrency to runner capacity. [GitHub merge limits](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) can batch merges and reduce downstream deployments. They do not combine candidate builds.

## Validate the proposed gate

- For labels and commands, use a trusted controller to verify the actor's current authority, PR state, approvals and prerequisite checks. Bind a single grant to the reviewed PR head, deduplicate deliveries and recheck before dispatch. On `synchronize` remove the label, invalidate the grant and cancel obsolete work. Reject a replay, a stale result or an unverified SHA. For blocking label runs, keep a required check outstanding on each new head until that head passes. A label or skipped job cannot satisfy it.
- Keep privileged event handlers metadata-only. Run PR code in isolated, disposable workers without secrets or write access. Reserve credentialed suites for trusted profiles with [Environment controls](github-setup.md#credentials). If a PR run cannot be isolated safely, propose a local fake and keep the real blocker on a reviewed candidate. Consider requiring approval for all outside collaborators on fork workflows.
- With explicit approval, restrict expensive work to relevant paths [inside the gate](github-setup.md#documentation-only-changes). Test a docs-only change, an unknown diff, an unauthorized request, a push after approval and a failed candidate. Show which check reports on which SHA and who can retry.
