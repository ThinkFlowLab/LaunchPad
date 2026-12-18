# Working in this repository

This project is a Node.js 22.13+ TypeScript CLI. Its executable starts at [`src/cli.ts`](src/cli.ts), and its behavior tests live in `test/`. The [documentation index](docs/README.md) points to the design and verification references.

## Start here

1. Read the task and identify the expected outcome. For work in a checkout, check `git status --short` and preserve existing changes.
2. Pick the workflow for the current task. Open the linked design or verification page only for the feature involved. If the task moves to another stage, open the next workflow then.
3. Before handing off a code or test change, run `npm run check` and `npm test`. Run `npm run test:integration` for CLI behavior changes. Use `npm ci` when you need to install or refresh dependencies. For a documentation change, check the links and any commands you edited.

## Choose a workflow

| Task | Read next | Output |
| --- | --- | --- |
| Set up a checkout or run the CLI for the first time | [Local setup](CONTRIBUTING.md#set-up-and-check-the-project) | Dependencies installed and baseline checks recorded. |
| Add a feature or refactor existing code | [Development](docs/workflows/development.md) | Scoped change, evidence for the affected behavior, and updated contract where applicable. |
| Investigate or fix a defect | [Bug fixes](docs/workflows/bug-fix.md) | Reproduction, cause, and regression results on the base and the fix. |
| Add tests or verify a change | [Verification](docs/workflows/verification.md) | Relevant cases, tested revision, and actual results. |
| Review a PR | [Review](docs/workflows/review.md) | Actionable findings and verification status tied to the reviewed head. |
| Write or update documentation | [Documentation](docs/workflows/documentation.md) | Updated owning page, working links, and checked commands. |
| Debug or change CI | [CI](docs/workflows/ci.md) | Failing step or proposed gate change, local evidence, and GitHub check results. |
| Prepare a PR for handoff | [PR checklist](CONTRIBUTING.md#prepare-the-pr) | Before and after behavior, relevant references, and a verification record. |

Use the [design index](docs/design/README.md) for contracts and source ownership. Use the [verification index](docs/verification/README.md) for reproducible user paths. Update the relevant page with the change and record checks you could not run in the PR.
