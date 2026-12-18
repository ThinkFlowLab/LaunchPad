# Verification evidence

## Maintain feature documentation

- **Design reference** — Describe the current contract, source of truth, public entry points, and runtime path. Link the owning source files and symbols. Include relevant state, compatibility, and failure behavior as part of that contract.
- **Verification page** — Show how a user or caller reaches the feature, prerequisites for a fresh run, the relevant cases and observable results, and how to check them. Link existing tests. Record common sources of misleading results, such as a stale build or a fixture that bypasses the path under test.
- **Feature index** — Link each feature page and use the index order for a broad regression pass. For a change spanning features, exercise the connected path from the first action to the result. Keep each contract in its owning page and update it with the implementation.

## Record the run

Use one entry per affected behavior in the PR. Link the owning design or verification page when it exists.

- **Entry point and setup** — the command, API call, or user path and any state, fixture, or environment it needs.
- **Expected outcome** — the visible result, resulting state, or error a caller observes. Add another case when it exercises a distinct relevant branch.
- **Evidence** — command or steps, tested SHA when available, and the actual pass, fail, or unrun result. For a regression test, record the observable mismatch on the base and the result of the same assertion with the fix. Use a disposable checkout or fixture when comparing with the old code.
- **Follow-up** — any environment, platform, or live integration that still needs verification. Keep a pre-existing baseline failure distinct from the result for the change.

Use the lightest evidence that proves the behavior. A CLI may need an exit status and an output assertion. An interactive flow may need a targeted assertion plus confirmation that data survives reload. When an external dependency is unavailable, place any test double at its usual boundary and say which part of the real flow was exercised.
