# Node.js + TypeScript scaffold

Run the versioned `scripts/scaffold.mjs` with Node.js 22.13 or newer in a workspace where you have write access. The script and `templates/node-ts/` both live inside the skill directory. When the skill is mounted, resolve the script from that mount. If only `read_skill` is available, give the maintainer the checkout command below and report that the scaffold has not been generated.

From a LaunchPad checkout:

```sh
node skills/repository-bootstrap/scripts/scaffold.mjs --name example-app --to ../example-app --dry-run
node skills/repository-bootstrap/scripts/scaffold.mjs --name example-app --to ../example-app
cd ../example-app
npm ci
npm run check
npm test
npm run test:integration
npm start -- Ada
```

Choose a lowercase name with letters, digits, and single hyphens between segments. The destination must be a new directory under an existing parent. Dry-run resolves the destination and checks for conflicts without writing. `npm test` builds and runs unit tests. The integration command tests the built CLI, and the start command should print `Hello, Ada!`.

For a GitHub repository, use `main` as the default branch or update the workflow's push filter to match the chosen branch. After the first push and CI run, a maintainer can require the stable `checks` job and enable a merge queue if supported. The generated `docs/design/ci.md` lists PR, queue, main, nightly, and release gates. Follow the [repository creation standard](repository-standard.md) for the complete acceptance record.
