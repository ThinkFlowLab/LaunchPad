import test from 'node:test';
import assert from 'node:assert/strict';
import { isVerificationCommand } from '../../../../dist/tasks/verification-commands.js';

const verifies = [
  'npm test', 'npm t', 'npm test -- test/ut/a.test.mjs', 'npm run check', 'npm run test:e2e', 'npm --prefix runner test', 'npm run lint --silent', 'npm -s run build', 'npm run -s build', 'npm -w web test', 'pnpm -r test', 'make -f ci.mk -C web test', 'docker compose -f a.yaml build', 'pnpm -C web lint', 'pnpm --filter api run build', 'yarn typecheck',
  'bun test', 'npx tsc --noEmit', 'npx --yes playwright test a.spec.mjs', './node_modules/.bin/eslint src', 'pnpm exec vitest run', 'node --test test/a.test.mjs', 'node --import tsx --test a.ts', 'node --check static/app.js',
  'node test/framework/test-sets.mjs a b', 'node scripts/build.mjs --if-needed', 'pytest -v tests', 'python -m pytest', 'python3 -m unittest discover', 'python manage.py test shop', 'uv run ruff check .', 'uv run --with pytest pytest -q',
  'poetry run mypy src', 'go test ./...', 'go vet ./...', 'cargo clippy --all', 'make', 'make -j8 test', 'just lint', './gradlew check', 'mvn -q verify', 'dotnet test', 'cmake --build build', 'docker build -t app .', 'docker compose build',
  'prettier --check .', 'bash scripts/run-tests.sh', './scripts/ci.sh', 'shellcheck install.sh', 'pre-commit run --all-files',
  // `-v` is verbose here, and a lookup beside a real run does not hide it.
  'pytest -v', 'pytest tests -v', 'python -m unittest -v', 'ctest -V', 'mypy -v src', 'go test -v -run TestN ./...', 'ninja -v', 'golangci-lint run -v', 'docker buildx build .', 'pnpm run ci', 'command pytest -v',
  'command -v tsc && tsc --noEmit', 'if command -v shellcheck; then shellcheck a.sh; fi', 'eslint --fix-dry-run src',
  // Alongside other commands, in every way a shell joins them.
  'cd repo && npm test', 'cd repo; npm test; echo $?', 'npm ci && npm run build', 'git diff --stat\nnpm test', 'npm test 2>&1 | tail -40', 'npm test > out.log 2>&1; tail out.log', 'npm run build &>/dev/null || cat log',
  '(cd web && npm run lint)', 'CI=1 NODE_ENV=test npm test', 'timeout 300 npm test', 'timeout -k 5 300s npm test', 'time sudo -u app npm test', "bash -lc 'cd repo && npm test'", '/bin/bash -lc "go test ./..."',
  'for f in a b; do node --test $f; done', 'if npm test; then echo ok; fi', 'git ls-files "*.test.mjs" | xargs node --test', 'ls test | xargs -I {} -n 1 node --test {}', 'timeout -s KILL 60 npm test', 'nice -n 10 make', 'cat > a.test.mjs <<\'EOF\'\nrun it\nEOF\nnode --test a.test.mjs', 'npm \\\n  test',
];
const others = [
  'ls', 'ls && cat file', 'cat package.json', 'git log --oneline -5', 'git status; git diff', 'rg -n "npm test" docs', 'grep -rn test src | head', 'cat test/a.test.mjs', 'sed -n 1,80p scripts/build.mjs', 'ls tests/ build/',
  'find . -name "*.test.js"', 'cd test', 'mkdir -p build', 'rm -rf build', 'head -5 run-tests.sh', 'wc -l test.sh', 'vim scripts/check.sh', 'chmod +x scripts/test.sh',
  'npm ci', 'npm install', 'npm run dev', 'npm ls typescript', 'npm view eslint version', 'pnpm install', 'pnpm add vitest', 'pip install pytest', 'uv sync', 'apt-get install -y build-essential', 'docker ps', 'docker compose up -d', 'make clean', 'make install',
  'npx tsc --version', 'node --version', 'pytest --collect-only', 'npx playwright install', 'node -e "test()"', 'python -c "import unittest"', 'node server.js', 'curl -s https://example.test/build',
  // Looking a program up, asking it about itself, or for what it would do.
  'command -v pytest', 'command -v tsc', 'command -pv tsc', 'command -V eslint', 'which pytest', 'type tsc', 'if command -v shellcheck; then ls; fi', 'tsc -v', 'npx tsc -v', 'eslint -v', 'jest -v', 'pytest -h', 'pytest -V', 'python -m pytest -V',
  'mypy -V', 'actionlint -version', 'vitest list', 'tsc --init', 'pytest --co', 'eslint --print-config=a.js', 'make -v', 'make -n', 'make -n test', 'make test -sn', 'make --dry-run test', 'make --just-print test', 'just --dry-run test', 'just --show test',
  'ninja -n', 'ninja -t targets', 'rake -T test', './gradlew test -m', './gradlew test --dry-run', 'go test -list . ./...', 'go build -n .', 'ctest -N', 'npm test --help', './scripts/test.sh --help', 'docker buildx ls', 'docker buildx version',
  'pnpm ci', 'bun ci', 'yarn ci', 'pre-commit install', 'golangci-lint version', 'golangci-lint linters',
  // The words are there but nothing runs them.
  'echo "npm test"', "echo 'cd repo && npm test'", 'git commit -m "npm test && npm run build"', "git commit -m 'fix; npm test'", 'ls # npm test', 'cat > notes.md <<EOF\nnpm test\nEOF', "cat <<-'END' > run.sh\nnpm test\nEND\nls",
  // Nothing was recorded, or not as text.
  '', '   ', undefined, null, 42, ['npm', 'test'], '（未记录命令）',
];

test('a command that tests, type-checks, lints or builds is a verification, alone or joined to others', () => {
  assert.deepEqual(verifies.filter(command => !isVerificationCommand(command)), []);
});
test('reading, installing, git and a command that only mentions a check are not verification', () => {
  assert.deepEqual(others.filter(command => isVerificationCommand(command)), []);
});
test('a line cut off in the middle of a quote or a here-document still ends', () => {
  assert.equal(isVerificationCommand('npm test && echo "unfinished'), true);
  assert.equal(isVerificationCommand('cat > a <<EOF\nnpm test'), false);
  assert.equal(isVerificationCommand("bash -c 'npm te"), false);
});
