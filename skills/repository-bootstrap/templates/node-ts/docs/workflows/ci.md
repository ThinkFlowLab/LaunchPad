# Diagnose or change CI

Use this workflow when a GitHub check fails or when a task changes how repository checks run.

1. Find the workflow, event, job, failing step, and commit in GitHub Actions. For a pull request, record whether the run checked the PR head or a generated merge commit.
2. Use [`checks.yml`](../../.github/workflows/checks.yml) to identify the command and its environment. Reproduce the failing command on the same revision with Node.js 22 and locked dependencies when possible. Use [the bug-fix workflow](bug-fix.md) for a behavior regression.
3. If the workflow needs a change, keep its commands consistent with [local setup and checks](../../CONTRIBUTING.md#set-up-and-check-the-project) and the [CI layer reference](../design/ci.md). Check that the required job name and its trigger coverage still match the repository ruleset, including the default branch and `merge_group` when applicable.
4. Report what failed, what you changed, and the local and GitHub results. Include a link to the completed run when available.
