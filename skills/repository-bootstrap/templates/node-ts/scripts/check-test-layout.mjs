import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../test/', import.meta.url));
const suites = new Map([['unit', 0], ['integration', 0]]);

for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.test\.[^.]+$/.test(entry.name)) continue;
  const path = relative(root, join(entry.parentPath, entry.name));
  const [suite] = path.split(sep);
  if (!suites.has(suite) || !entry.name.endsWith('.test.mjs')) {
    console.error(`Uncollected test: test/${path}. Use test/unit or test/integration with the .test.mjs suffix.`);
    process.exitCode = 1;
    continue;
  }
  suites.set(suite, suites.get(suite) + 1);
}

for (const [suite, count] of suites) {
  if (count > 0) continue;
  console.error(`test/${suite} must contain at least one test file.`);
  process.exitCode = 1;
}
