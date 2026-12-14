# Investigate and fix a bug

Use this workflow when current behavior differs from the intended contract.

1. Capture the trigger, input, observed result, and expected result. Identify the affected path in the [verification index](../verification/README.md) and reproduce it on a known revision when possible.
2. Trace the failing path to its owner in the [design index](../design/README.md). Check neighboring inputs and callers that rely on the same behavior so the fix covers the relevant cases.
3. Add a regression assertion that fails for the observed behavior on the base. Make the fix and run the same assertion again. Use [the regression test procedure](../../CONTRIBUTING.md#prove-the-fix) for how to compare revisions and report a baseline you could not exercise.
4. Run [verification](verification.md) and record the failing assertion, passing result, and any unverified cases in the PR.
