# Feature verification

Start at the entry the user or caller would use. Use [the development checks](../../CONTRIBUTING.md#set-up-and-check-the-project) to install the locked dependencies and rebuild before verifying generated code.

## Choose what to verify

Open the page for the changed feature and run the reachable paths the change can affect. When behavior spans features, run the connected path from its starting action through the resulting state. For a broad regression pass, work through the index in order and finish with any journeys that cross features.

1. [Greeting CLI](greeting.md)

## Write a feature page

| Section | What readers need |
| --- | --- |
| User entry and setup | How to reach the behavior, which build to run, and the prerequisites or fixture state. |
| Cases | The command or user action and its observable result. Cover applicable defaults, errors, cancellation, or persistence. |
| Evidence | The assertion or observation that proves the outcome and the automated test, when one exists. |
| Pitfalls | A stale build, misleading signal, or environment limitation that can affect the result. |

Use the real application boundary for each check. A fixture can stand in for an external dependency at its normal boundary while the behavior under test still runs. When a path needs another platform, account, or integration, report that path and the reason it was unrun. Put the results for the tested commit in the PR and keep these pages focused on repeatable instructions.
