import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const template = fileURLToPath(new URL('../templates/node-ts/', import.meta.url));
const templateName = 'launchpad-node-ts';
const usage = 'Usage: node scaffold.mjs --name example-app --to ./example-app [--dry-run]';
const ignored = new Set(['.git', 'dist', 'node_modules']);

function main() {
  const { values } = parseArgs({
    options: {
      name: { type: 'string' },
      to: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { name, to } = values;
  if (!name || name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error('--name must contain 1 to 64 lowercase letters, digits, or single hyphens between segments.');
  }
  if (!to?.trim()) throw new Error('--to must name a new directory.');

  const output = resolve(to);
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`Destination already exists: ${output}`);
  const parent = dirname(output);
  if (!statSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Destination parent must exist: ${parent}`);
  }
  const inside = relative(realpathSync(template), join(realpathSync(parent), basename(output)));
  if (!isAbsolute(inside) && inside.split(sep)[0] !== '..') {
    throw new Error('Destination must be outside the template directory.');
  }
  if (values['dry-run']) {
    console.log(`Would create ${name} at ${output}`);
    return;
  }

  // Claim a new directory before copying. Concurrent invocations targeting it fail at mkdir.
  mkdirSync(output);
  try {
    for (const entry of readdirSync(template)) {
      cpSync(join(template, entry), join(output, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: source => !ignored.has(basename(source)),
      });
    }
    for (const file of ['package.json', 'package-lock.json', 'README.md']) {
      const destination = join(output, file);
      const content = readFileSync(destination, 'utf8');
      writeFileSync(destination, content.replaceAll(templateName, name));
    }
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
  console.log(`Created ${name} at ${output}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  console.error(usage);
  process.exitCode = 1;
}
