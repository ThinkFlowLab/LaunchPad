---
name: scenario-acceptance-and-refactor
description: Guide refactoring and tech-debt Issue reviews (invariants, compatibility, stale cleanup) and end-to-end scenario acceptance during development, testing, and PR review (usability, 5-second cognitive-tax audit, adjacent guardrails, and cognition sync).
---

# Scenario Acceptance & Refactoring Guardrails

This skill serves two tightly connected quality loops:
- **Mode A — Refactoring / Tech-Debt Issue Review**: Keep internal cleanup reviews strictly technical (invariants, compatibility, stale-path removal) without product-questionnaire friction.
- **Mode B — End-to-End Scenario Acceptance (Development, Testing, UX & PR Review)**: Carry the user scenarios converged at Issue review all the way through implementation, testing, and PR review so deliveries are genuinely smooth to use and do not accrue cognitive tax or stale docs/cognition.

## Mode A: Refactoring & Tech-Debt Issue Review

Use when reviewing an Issue focused on architecture cleanup, dead-code removal, module extraction, dependency migration, or technical debt. Do **not** interrogate the reporter on product positioning or requirement provenance.

Check four concrete technical dimensions:

1. **Feature-Map & Contract Invariants**: Read `feature-map.md` in **LaunchPad Project Knowledge** (outside the Git repository — via the offered LaunchPad knowledge tools or, in a LaunchPad project computer, `/workspace/project-notes/` in shell commands or logical `../notes/` in workspace file tools; do not search inside the code directory for it, and follow `ref:` pointers into trusted in-repo docs) and existing tests to list user-visible behaviors, APIs, persisted schemas, and security boundaries that must remain unchanged.
2. **Backward Compatibility & Migration Safety**: Inspect persisted data, saved configs, URLs/hashes, CLI flags, API fields, and rolling-upgrade paths; identify required shims or safe migration sequences.
3. **Complete Stale-Cleanup Scope**: Enumerate every old code path, deprecated flag, doc section, prompt/skill reference, and LaunchPad Project Knowledge entry that must be cleaned up together so the refactor does not leave two parallel mechanisms behind.
4. **Equivalence & Regression Verification**: Specify existing suites proving behavioral equivalence plus targeted tests for migration or boundary cases.

Conclude `ready_for_development` when invariants, compatibility, and cleanup scope are clear and bounded; use `human_decision_required` only if the refactor breaks public contracts, drops compatibility, or requires choosing between high-impact architectures (with background, options, recommendation, and pros/cons).

## Mode B: End-to-End Scenario Acceptance (Dev, Test, UX & PR Review)

Use during feature/UX development, testing, UX inspection, and PR review to verify that the change works well for real humans — not only that unit tests pass.

### 1. Recover & Walk the Converged User Scenarios

- Read the linked Issue, discussion thread, and Manager brief to recover the aligned **Target User + User Scenario + "Works Smoothly" Criteria** (plus relevant `feature-map.md` nodes and `decisions-and-lessons.md` lessons from **LaunchPad Project Knowledge**, stored outside the Git repository at `/workspace/project-notes/` — or via the offered knowledge tools / workspace-tool logical path `../notes/`).
- Walk the actual end-to-end scenario (via real tests, browser/CLI execution, or complete trace inspection when runtime is unavailable):
  - Does a real user complete the whole scenario cleanly without awkward workarounds?
  - Are empty states, error states, permission-denied states, and edge cases handled coherently?
  - Did the implementation deliver a complete vertical slice rather than unclosed horizontal scaffolding?

### 2. 5-Second First-Screen Clarity & Cognitive-Tax Audit

For any user-visible UI, CLI, config, or workflow change, evaluate it in its real surrounding page/workflow context:

- **5-second clarity**: Can a typical user immediately grasp what the new control, label, or option means in 5 seconds without hunting for a glossary or footnote?
- **No accidental cognitive tax**: Did the change sneak in unnecessary global toggles, redundant pages/tabs, parallel mechanisms duplicating an existing capability, or context-free explanatory blocks pasted onto unrelated screens?
- **Visual & functional integrity**: Verify existing controls/labels remain intact, layout has no overlap/clipping/occlusion, and any UI before/after screenshots strictly follow real `base` vs real `head` full-application capture rules.

Flag genuine scenario gaps, parallel mechanisms, or severe usability/cognitive-tax regressions as concrete actionable findings with user impact (never pad with cosmetic style nitpicks).

### 3. Adjacent Feature-Map Guardrails

- Inspect neighboring capability nodes in `feature-map.md` from **LaunchPad Project Knowledge** (and any `ref:` in-repo docs) that share routes, stores, permissions, or UI components. Confirm their core invariants still hold and are protected by tests.

### 4. Documentation & Living Cognition Sync (Dynamic Single Source)

- Verify in-repo docs (`docs/features/`, `docs/design/`, `docs/prompts/`, `README.md`, `.agents/skills/`) updated or removed stale paths, flags, routes, and renamed contracts.
- When running with a repository checkout and LaunchPad Project Knowledge access (via knowledge tools, `/workspace/project-notes/` in shell commands, or logical `../notes/` in workspace file tools), apply `project-cognition` rules:
  - If the change added authoritative in-repo docs covering a `managed:` entry in LaunchPad Project Knowledge, demote that `managed:` block to `ref: <relative-repo-path>` + concise index/guardrails.
  - If the change removed/renamed capabilities or doc paths, update or prune stale LaunchPad Project Knowledge nodes and `ref:` pointers immediately (never append-only).
  - Keep LaunchPad Project Knowledge strictly outside git commits and free of ephemeral artifacts.
