# Verify the greeting CLI

## User entry and setup

Run `npm ci` and `npm run build` from the repository root. A user can start the CLI with `npm start -- Ada`. The cases below call the same emitted entry point directly, so standard output contains only the CLI result.

## Cases and evidence

| Case | Command | Expected standard output |
| --- | --- | --- |
| Named recipient | `node dist/cli.js Ada` | One line containing `Hello, Ada!` |
| Surrounding spaces | `node dist/cli.js "  Ada  "` | One line containing `Hello, Ada!` |
| Omitted name | `node dist/cli.js` | One line containing `Hello, world!` |
| Blank name | `node dist/cli.js "  "` | One line containing `Hello, world!` |

Each case exits with status 0. [The integration tests](../../test/integration/cli.test.mjs) spawn the emitted CLI and assert stdout for the surrounding-spaces, omitted-name, and blank-name cases. Run `npm run test:integration` to rebuild and run them together. The [unit tests](../../test/unit/greeting.test.mjs) cover the formatting function directly.

## Pitfalls

| Observation | What to check |
| --- | --- |
| The run shows old output after changing `src/`. | Rebuild before running `npm start` or `node dist/cli.js`. Both use `dist/`. |
| The shell splits or drops the spaces before the CLI runs. | Keep the spaces inside quotes so the process receives them as part of one argument. |
| The process exits successfully. | Also check the greeting line. Exit status alone cannot verify the recipient or the fallback. |
