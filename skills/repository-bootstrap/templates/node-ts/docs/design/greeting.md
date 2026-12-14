# Greeting CLI

## Contract

The first positional argument is the optional display name. The CLI trims leading and trailing whitespace and uses `world` for an omitted or blank name. It writes one greeting line to standard output and exits successfully for these inputs. Extra arguments are ignored. Each run is independent of previous runs.

## Runtime path

1. `npm start` launches the emitted `dist/cli.js`.
2. [`src/cli.ts`](../../src/cli.ts) reads the first positional argument and prints the return value of `formatGreeting`.
3. [`formatGreeting`](../../src/greeting.ts) owns name normalization and the fallback. Changes to naming rules belong there so the CLI and callers share the same contract.

See [greeting verification](../verification/greeting.md) for the real entry point and observable checks.
