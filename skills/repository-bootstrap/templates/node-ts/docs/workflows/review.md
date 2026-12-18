# Review a pull request

Use this workflow to assess a candidate change. Work from the task or PR goal and the instructions on the trusted base branch.

1. Record the base and head SHAs. Read the PR description and diff, then follow significant changes through the real entry points and neighboring callers.
2. Compare the claimed before and after results against the [design reference](../design/README.md) and the implementation. Check the compatibility, default, and failure behaviors affected by the change.
3. Check that the [verification evidence](verification.md) reaches the claimed behavior. When execution is permitted, rerun the important cases on the reviewed revision. For a reported fix, check that the new assertion can detect the old behavior.
4. Give each actionable finding a location, trigger, and impact. Report which checks ran and which are still unverified. If the head changes, recheck the affected findings and evidence on the new revision.
