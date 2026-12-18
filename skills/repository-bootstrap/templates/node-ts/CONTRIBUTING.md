# Contributing

## Set up and check the project

Use Node.js 22.13 or newer. Run these commands from the repository root. GitHub Actions runs the same checks.

```sh
npm ci
npm run check
npm test
npm run test:integration
```

| Command | What it checks |
| --- | --- |
| `npm ci` | Installs the dependencies pinned in `package-lock.json`. |
| `npm run check` | Checks TypeScript types and verifies test discovery. |
| `npm test` | Builds the project and checks the greeting rules with unit tests. |
| `npm run test:integration` | Builds and exercises the actual CLI with Node's test runner. |
| `npm run build` | Refreshes `dist/` before a focused test or manual run. |

Place unit tests in `test/unit/` and tests that launch the built CLI in `test/integration/`. Use the `.test.mjs` suffix so the local scripts and CI discover the same cases.

## Trace the affected behavior

1. Start with the acceptance criteria and choose the affected feature from [the verification index](docs/verification/README.md). Read its [design reference](docs/design/README.md) to find the owning module, its callers, and the relevant contract.
2. Follow one real entry point from the input to the observable result. Identify which neighboring cases the change can affect. For the greeting CLI, check the named argument, the omitted argument, and a blank argument when modifying fallback behavior.
3. Keep the change scoped to the requested behavior. When a responsibility, interface, state transition, or failure behavior changes, update the owning design page with the implementation. When a user path or its expected result changes, update the corresponding verification page in the same PR.

## Prove the fix

For a bug fix, write an executable assertion at the closest boundary that can see the regression. Use inputs representative of what a user or caller actually supplies and choose assertions on output, state, or errors.

1. In an isolated copy of the base, run the new assertion with the old implementation. Record the test and the observable mismatch that makes it fail. A missing dependency, compilation error, or skip gives no evidence of the reported behavior.
2. Run the same assertion on the fix and record the result. If comparison against the base is unavailable, describe the limitation and the check you could run.
3. Run the full local checks above. Keep tests independent of user configuration and live external services. Keep related pre-existing failures visible with the failing command and, when available, the base result or tracking issue.

For a focused greeting check, rebuild first so the assertion runs the current code.

```sh
npm run build
node --test --test-name-pattern="the CLI trims the supplied name" test/integration/cli.test.mjs
```

## Prepare the PR

Use the [PR template](.github/pull_request_template.md) to describe the trigger and the old and new result from the caller's perspective. Link the affected design and verification pages. Record the tested commit, commands or steps, actual outcomes, and the reason for any relevant check left unrun. Include the old and new regression results for fixes. Refresh the affected verification when the PR head changes.

See the [CI layers](docs/design/ci.md) for the checks expected before and after a merge.
