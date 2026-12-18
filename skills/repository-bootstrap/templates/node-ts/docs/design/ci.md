# CI layers

The [reusable validation workflow](../../.github/workflows/validate.yml) installs locked dependencies and runs the same commands as local development. The commands discover tests in `test/unit/` and `test/integration/`. The static check rejects missing suites and uncollected tests under `test/`. Integration tests exercise the built CLI with real arguments.

| Stage | Trigger | Required checks |
| --- | --- | --- |
| Pull request | `pull_request` | Type check, build, and unit tests. |
| Merge queue | `merge_group` | PR checks and CLI integration tests on the candidate merge SHA. |
| Post-merge | Push to `main` or manual Checks run | PR checks and CLI integration tests on the tested commit. |
| Nightly | Scheduled or manual run | Post-merge checks on Node.js 22.13 and 24. |
| Release | A version tag matching `package.json` | Nightly-level checks, then build, extract and run the release archive before upload. |

The stable required job is `checks`. It succeeds only when validation passes for the triggering event. Require the job on the default branch when configuring branch protection. Enable a merge queue separately if the repository supports one. The default-branch push still runs integration tests without a queue.

For a release, update the version and lock file, then push the matching tag after the change lands. The [release workflow](../../.github/workflows/release.yml) uploads the verified archive and its SHA-256 checksum. Consult [local commands](../../CONTRIBUTING.md#set-up-and-check-the-project) to reproduce the checks.
