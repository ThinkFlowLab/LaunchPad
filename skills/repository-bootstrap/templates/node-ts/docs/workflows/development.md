# Implement a feature or refactor

Use this workflow for a new capability, a change to an existing contract, or a refactor. Use [the bug-fix workflow](bug-fix.md) when the task starts with a reported defect.

1. Write down what the user or caller should observe. For a refactor, name the behavior the change must preserve.
2. Open the affected page in the [design index](../design/README.md). Follow the real entry point through its callers and state changes to the result. If the task spans modules, identify which module owns each contract.
3. Implement the smallest change that meets the acceptance criteria. Exercise the affected behavior through the closest real boundary. Add a test when a change introduces behavior, repairs a regression, or leaves an important case uncovered.
4. Follow [verification](verification.md) for the affected cases and repository checks. If the contract or how to verify it changed, follow [the documentation workflow](documentation.md).
5. Summarize the observable result and validation in [the PR checklist](../../CONTRIBUTING.md#prepare-the-pr).
