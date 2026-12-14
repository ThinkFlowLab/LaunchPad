# Verify a change

Use this workflow to add or run tests, or to check a candidate change at its real entry points.

1. Start with the PR or task's behavioral claims. Open the relevant page in the [verification index](../verification/README.md) and use its setup and commands with the revision you are testing.
2. Check the user or caller entry point through its observable result. Cover affected normal, boundary, and failure cases. Add persistence or cancellation cases when the feature has those states. Keep any external fixture behind the same boundary the application normally uses.
3. Run focused tests during development, then [the repository checks](../../CONTRIBUTING.md#set-up-and-check-the-project) before handoff. Rebuild before manual checks that use `dist/`.
4. Record the tested SHA, command or action, and actual result. For a failed check, record the mismatch and whether it also occurs on the base if you verified that. For a relevant check left unrun, name the prerequisite or limitation.
