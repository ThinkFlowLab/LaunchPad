// Fails on a statement that drops a Promise (or another thenable) without handling it, under src/ and manager/:
//
//   db.sql`UPDATE …`;          // never sent: a postgres.js query only runs once awaited
//   repo.save(task);           // the caller goes on before the write, and its error is lost
//
// Await it, return it, or mark a deliberate fire-and-forget with `void` and handle its rejection there. `.catch(handler)`
// and `.then(onFulfilled, onRejected)` count as handled. A Promise returned inside `try` must be awaited there too:
//
//   try { return s.pg.transaction(…); } finally { release(); }   // releases before the commit, and catch never sees its error
//
// Database access is asynchronous everywhere, so this check stands in for typescript-eslint's no-floating-promises and
// return-await (in-try-catch), which the repository does not use.
import ts from 'typescript';
import { relative } from 'node:path';

const root = process.cwd();
const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
const manager = ts.sys.readDirectory(root + '/manager', ['.mjs']);
const program = ts.createProgram([...parsed.fileNames, ...manager], { ...parsed.options, noEmit: true, allowJs: true });
const checker = program.getTypeChecker();

function thenable(type, at) {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  if (type.isUnion()) return type.types.some(member => thenable(member, at));
  const then = type.getProperty('then');
  return !!then && checker.getTypeOfSymbolAtLocation(then, at).getCallSignatures().length > 0;
}

function handled(expression) {
  if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)) return false;
  const method = expression.expression.name.text;
  // .finally() passes on the outcome of what it follows, so it is handled when that is.
  if (method === 'finally') return handled(expression.expression.expression);
  return (method === 'catch' && expression.arguments.length >= 1) || (method === 'then' && expression.arguments.length >= 2);
}

// Whether a return at this node leaves a try block whose catch or finally should still see the outcome, before leaving
// its function.
function guarded(node) {
  for (let child = node, parent = node.parent; parent && !ts.isFunctionLike(parent); child = parent, parent = parent.parent) {
    if (!ts.isTryStatement(parent)) continue;
    if (child === parent.tryBlock && (parent.catchClause || parent.finallyBlock)) return true;
    if (child === parent.catchClause && parent.finallyBlock) return true;
  }
  return false;
}

const findings = [];
for (const file of program.getSourceFiles()) {
  if (file.isDeclarationFile || !/^(src|manager)\//.test(relative(root, file.fileName))) continue;
  const visit = node => {
    if (ts.isExpressionStatement(node)) {
      let expression = node.expression;
      while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
      if ((ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression) || ts.isNewExpression(expression))
        && !handled(expression) && thenable(checker.getTypeAtLocation(expression), expression)) {
        const { line } = file.getLineAndCharacterOfPosition(expression.getStart(file));
        findings.push(`${relative(root, file.fileName)}:${line + 1}: ${expression.getText(file).split('\n')[0].slice(0, 100)}`);
      }
    }
    if (ts.isReturnStatement(node) && node.expression && guarded(node)) {
      let expression = node.expression;
      while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
      if (!ts.isAwaitExpression(expression) && thenable(checker.getTypeAtLocation(expression), expression)) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        findings.push(`${relative(root, file.fileName)}:${line + 1}: ${node.getText(file).split('\n')[0].slice(0, 100)} (return await inside try)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}
if (findings.length) {
  console.error(`Unhandled Promises (await, return, or \`void\` with a .catch) — scripts/check-floating-promises.mjs:\n${findings.map(line => '  ' + line).join('\n')}`);
  process.exit(1);
}
console.log('No unhandled Promises under src/ and manager/');
