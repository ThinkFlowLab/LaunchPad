---
name: issue-bug-triage
description: Triage defect, outage, CI failure, and regression Issues efficiently by checking expected behavior against feature maps, reproducing and isolating root causes with path:line proof, and proposing minimal fixes without product questionnaires.
---

# Defect, Outage & Regression Issue Triage

Use this skill when reviewing a bug report, runtime failure, regression, broken UI/API behavior, or CI/automation defect.

## Core Discipline: Fast Technical Signal, Zero Product Interrogation

- **Never** subject a bug reporter to product-positioning, requirement-provenance, or cognitive-tax questionnaires.
- Focus directly on verifying intended behavior, reproducing the fault, tracing the exact `path:line` root cause, and recommending a minimal, testable fix.

## 4-Step Technical Triage Workflow

1. **Verify Intended Behavior Against Feature Map & Repo Truth**
   - Inspect `feature-map.md` in **LaunchPad Project Knowledge** (outside the Git repository — via the offered LaunchPad knowledge tools or, in a LaunchPad project computer, `/workspace/project-notes/` in shell commands or logical `../notes/` in workspace file tools; never search the repository code directory for it, and follow any `ref: <relative-repo-path>` pointers into trusted in-repo docs), plus relevant tests and code contracts to establish the expected behavior.
   - Respect node verification status:
     - A `confirmed` node establishes intended behavior — divergence is a confirmed defect.
     - An `unverified` node (legacy code-inferred note) is **not** proof that strange legacy behavior is intentional; verify against tests, docs, and domain logic so an old bug is never mistaken for a feature.
2. **Complete Missing Details & Reproduce / Isolate**
   - Fill in what the report omits (reproduction steps, expected behavior, affected version/config) from the codebase, tests, and docs, marking each filled item `(inferred)` so the reporter can correct it. Never edit the Issue.
   - Name any still-missing input specifically and explain why it is needed ("the failing webhook JSON payload" beats "more details").
   - Attempt a concrete reproduction using the repository's existing test/lint commands or a minimal isolated script in a temporary directory outside the checkout (`mktemp -d`), keeping the repository checkout completely unchanged.
   - Report the verification status explicitly as **reproduced**, **confirmed by reading code**, **contradicted**, or **could not be confirmed**, citing the exact command run and actual output (never claim a test or reproduction ran unless it actually did).
3. **Trace the `path:line` Root-Cause Chain**
   - Trace the causal chain from trigger input/event -> first divergence point -> observable failure, citing `path:line` for every code claim and marking each link **verified** or **presumed**.
   - Check nearby callers, shared utilities, and recent commits/related Issues (only cite Issues/PRs actually verified; never link, close, or mark duplicates).
4. **Propose Minimal Fix, Blast Radius & Regression Tests**
   - Specify the smallest clean fix at the root of divergence, affected components/contracts/security/data implications, and whether the Issue mixes multiple distinct bugs that should be split.
   - Name the exact regression test(s) that fail before the fix and pass after it.
   - When multiple viable technical fixes exist (for example a localized hotfix vs a broader contract change), briefly compare pros and cons and recommend one.

## Conclusion Discipline

- **`ready_for_development`**: Default for a clear, confirmed (or code-verified) defect with a bounded fix and regression test plan and no unresolved product/contract ambiguity.
- **`needs_information`**: Use only when a concrete missing input genuinely prevents confirming the bug or selecting a safe fix; populate structured `human_decision` (`kind: "missing_info"`, concise `question`, `context`, `missing_items`, optional `resume_hint`) alongside `human_action`.
- **`human_decision_required`**: Use only when fixing the bug forces a breaking contract change, alters ambiguous product semantics, or requires choosing between high-impact trade-offs; provide background, candidate options with one recommended option and pros/cons (omit alternatives for a single-path blocker), `requires_human_decision: true`, `human_action`, and structured `human_decision`.
- **`no_code_change`**: Use when evidence proves the issue is already fixed, works as intended, or is a usage/configuration misunderstanding.
