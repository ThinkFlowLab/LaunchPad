import { readFileSync } from 'node:fs';

const tag = process.env.RELEASE_TAG;
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (!tag || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag) || tag !== `v${version}`) {
  console.error(`Release tag must match v${version}.`);
  process.exitCode = 1;
}
