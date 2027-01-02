/**
 * Tells commands that check a change (tests, type checks, lint, build) from the rest of what a task runs: looking
 * around, installing, git. The task page, the delivery summary and the pull request cards all count what this accepts.
 */

// A script or make target is a check when one of these is a whole part of its name: `test:unit`, `run-tests.sh`, `type-check`.
const checkName = /(?:^|[-_.:])(?:tests?|specs?|unit|integration|e2e|coverage|lint|checks?|typecheck|types|tsc|build|compile|verify|validate|ci)(?:[-_.:]|$)/i;
// Programs that do nothing else.
const checkers = new Set(['tsc', 'vue-tsc', 'tsd', 'eslint', 'oxlint', 'stylelint', 'markdownlint', 'markdownlint-cli2', 'jest', 'vitest', 'mocha', 'ava', 'tap', 'pytest', 'py.test',
  'unittest', 'py_compile', 'compileall', 'tox', 'nox', 'mypy', 'pyright', 'flake8', 'pylint', 'staticcheck', 'ctest', 'rspec', 'rubocop', 'phpunit', 'shellcheck',
  'actionlint', 'hadolint', 'yamllint', 'ktlint', 'swiftlint']);
// Programs that do so under these first words.
const subcommands: Record<string, RegExp> = {
  playwright: /^test$/, cypress: /^run$/, ruff: /^check$/, biome: /^(check|lint|ci)$/, deno: /^(test|check|lint)$/, go: /^(test|vet|build)$/, cargo: /^(test|nextest|check|clippy|build)$/,
  dotnet: /^(test|build)$/, swift: /^(test|build)$/, mix: /^(test|compile)$/, bazel: /^(test|build)$/, next: /^(build|lint)$/, vite: /^build$/, terraform: /^validate$/, helm: /^lint$/,
  'golangci-lint': /^run$/, 'pre-commit': /^run$/, phpstan: /^analy[sz]e$/, karma: /^(start|run)$/, docker: /^build$/, mvn: /^(test|verify|compile|package|install)$/, mvnw: /^(test|verify|compile|package|install)$/,
};
const packageManagers = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const interpreters = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'dash', 'ruby', 'php', 'perl', 'tsx', 'ts-node']);
const shells = new Set(['bash', 'sh', 'zsh', 'dash']);
// Words that run the command after them.
const wrappers = new Set(['time', 'timeout', 'sudo', 'env', 'nohup', 'exec', 'command', 'nice', 'stdbuf', 'xargs', 'xvfb-run', 'npx', 'bunx', 'pnpx', 'uvx']);
const runners: Record<string, string> = { npm: 'exec', pnpm: 'exec', yarn: 'exec', bun: 'x', uv: 'run', poetry: 'run', pipenv: 'run', bundle: 'exec', corepack: '' };
const keywords = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
// Options whose value is the next word, so that value is not taken for a script or a file. One letter means something else
// to each program: `npm -s run build` is silent, `timeout -s KILL` names a signal.
const valued = new Set(['-C', '--prefix', '--filter', '--workspace', '--cwd', '--dir', '--directory', '--project', '--package', '--with', '--import', '--require', '--loader', '--env-file', '--signal',
  '--kill-after', '--manifest-path']);
const valuedLetters: Record<string, string> = { npm: 'w', pnpm: 'F', npx: 'p', node: 'r', ruby: 'rI', make: 'f', docker: 'fp', mvn: 'f', timeout: 'sk', sudo: 'ug', env: 'u', nice: 'n', xargs: 'nILPd' };
const takesValue = (program: string, option = '') => valued.has(option) || /^-\w$/.test(option) && !!valuedLetters[program]?.includes(option[1]!);
// A program asked about itself, or for what it would do, checks nothing.
const inquiry = new Set(['--version', '-version', '--help', '-help', '-h', '--showConfig', '--listTests', '--listFilesOnly', '--list', '-list', '--collect-only', '--co', '--fixtures', '--markers', '--setup-plan',
  '--print-config', '--inspect-config', '--env-info', '--show-files', '--show-settings', '--show-only', '--init', '--clearCache', '--dry-run', '--dry', '--just-print', '--recon', '--question', '--print-data-base', '--show', '--summary']);
const inquiryWords = /^(version|help|list|init|install|config|rules)$/;
// The same as a short option, which each program spells its own way.
const inquiryLetters: Record<string, RegExp> = { make: /^-\w*[nqpv]/, gmake: /^-\w*[nqpv]/, ninja: /^-\w*[nt]/, just: /^-[nls]$/, task: /^-[nl]$/, gradle: /^-m$/, gradlew: /^-m$/, rake: /^-[nTPDW]$/, go: /^-n$/,
  ctest: /^-N$/, tox: /^-l$/, nox: /^-l$/ };
// `-v` and `-V` ask a checker for its version, except where that letter means verbose.
const verbose: Record<string, string> = { pytest: '-v', 'py.test': '-v', unittest: '-v', tox: '-v', nox: '-v', mypy: '-v', flake8: '-v', pylint: '-v', phpunit: '-v', ctest: '-V', hadolint: '-V' };

/** A command line as the simple commands in it, each a list of unquoted words. Here-document bodies and comments are left out. */
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [[]], bodies: string[] = [];
  let word = '', open = false;
  const endWord = () => { if (open) commands.at(-1)!.push(word); word = ''; open = false; };
  const endCommand = () => { endWord(); if (commands.at(-1)!.length) commands.push([]); };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '\\') { if (line[i + 1] !== '\n') { word += line[i + 1] ?? ''; open = true; } i++; }
    else if (c === "'" || c === '"') {
      open = true;
      for (i++; i < line.length && line[i] !== c; i++) { if (c === '"' && line[i] === '\\') i++; word += line[i] ?? ''; }
    } else if (c === '\n') {
      endCommand();
      for (const end of bodies.splice(0)) {
        for (let done = false; !done && i < line.length;) {
          const next = line.indexOf('\n', i + 1), stop = next < 0 ? line.length : next;
          done = line.slice(i + 1, stop).trim() === end;
          i = stop;
        }
      }
    } else if (/\s/.test(c)) endWord();
    else if (c === '#' && !open) { while (i + 1 < line.length && line[i + 1] !== '\n') i++; }
    else if (c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const end = /^<<-?\s*(["']?)([\w.-]+)\1/.exec(line.slice(i));
      if (end) { bodies.push(end[2]!); i += end[0].length - 1; } else i++;
      endWord();
    } else if (c === '<' || c === '>') {
      // A redirection with its file, such as `2>&1`, `&>` and `> out.log`, is no part of the command's own words.
      if (/^\d*$/.test(word)) { word = ''; open = false; } else endWord();
      const target = /^[<>&|]*\s*(?:"[^"]*"|'[^']*'|[^\s;&|<>()]*)/.exec(line.slice(i))!;
      i += Math.max(target[0].length, 1) - 1;
    } else if (c === '&' && line[i + 1] === '>') endWord();
    else if (';|&()`'.includes(c)) endCommand();
    else { word += c; open = true; }
  }
  endCommand();
  return commands.filter(words => words.length);
}

/** The words that are neither options nor an option's value. */
const operands = (program: string, words: string[]) => words.filter((word, index) => !word.startsWith('-') && !takesValue(program, words[index - 1]));
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function checks(words: string[], depth: number): boolean {
  while (words.length && (keywords.has(words[0]!) || /^\w+=/.test(words[0]!))) words = words.slice(1);
  if (!words.length || depth > 4) return false;
  const program = nameOf(words[0]!), args = words.slice(1), named = operands(program, args), first = named[0] ?? '';
  const after = (from: number) => {
    let at = from;
    while (at < args.length && (args[at]!.startsWith('-') || takesValue(program, args[at - 1]) || /^\d+(\.\d+)?[smhd]?$/.test(args[at]!))) at++;
    return checks(args.slice(at), depth + 1);
  };
  // `command -v pytest` looks a program up.
  if (program === 'command' && /^-\w*[vV]/.test(args[0] ?? '')) return false;
  if (wrappers.has(program)) return after(0);
  if (Object.hasOwn(runners, program) && first === runners[program]) return after(args.indexOf(first) + 1);
  if (program === 'corepack') return after(0);
  if (/^(version|help)$/.test(first) || args.some(word => inquiry.has(word.split('=')[0]!) || inquiryLetters[program]?.test(word))) return false;
  if (checkers.has(program)) return !inquiryWords.test(first) && !args.some(word => /^-[vV]$/.test(word) && word !== verbose[program]);
  if (packageManagers.has(program)) {
    if (first === 'run' || first === 'run-script') return checkName.test(named[1] ?? '');
    // `pnpm ci` and `bun ci` install.
    return program === 'npm' ? /^(test|t|tst)$/.test(first) : first !== 'ci' && checkName.test(first);
  }
  if (Object.hasOwn(subcommands, program)) return subcommands[program]!.test(first) || program === 'docker' && (first === 'compose' && named[1] === 'build' || first === 'buildx' && /^(build|bake)$/.test(named[1] ?? ''));
  if (program === 'prettier' || program === 'black') return args.some(word => word === '--check' || word === '-c');
  if (program === 'cmake') return args.includes('--build');
  if (/^g?make$/.test(program)) { const targets = named.filter(word => !word.includes('=')); return !targets.length || targets.some(word => word === 'all' || checkName.test(word)); }
  if (/^(just|task|ninja|gradlew?|rake)$/.test(program)) return program === 'ninja' && !first || named.some(word => word === 'assemble' || checkName.test(word));
  if (interpreters.has(program)) {
    if (shells.has(program)) {
      const inline = args.findIndex(word => /^-\w*c$/.test(word));
      if (inline >= 0) return isVerificationCommand(args[inline + 1] ?? '', depth + 1);
    }
    if (program === 'node' && args.some(word => word === '--test' || word === '--check' || word === '-c')) return true;
    if (program.startsWith('python') && args.includes('-m')) return checks(args.slice(args.indexOf('-m') + 1), depth + 1);
    if (args.some(word => word === '-c' || word === '-e' || word === '--eval' || word === '--print')) return false;
    return checkName.test(nameOf(first)) || nameOf(first) === 'manage.py' && named[1] === 'test';
  }
  // A script run by its own path.
  return words[0]!.includes('/') && checkName.test(program);
}

/** True when any command in the line, as it was given to the shell, is a test, a type check, lint or a build. */
export function isVerificationCommand(line: unknown, depth = 0): boolean {
  return typeof line === 'string' && depth <= 4 && simpleCommands(line.slice(0, 8192)).some(words => checks(words, depth));
}
