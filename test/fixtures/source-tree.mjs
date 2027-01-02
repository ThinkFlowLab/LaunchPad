import ts from 'typescript';

// Reads src/ with the compiler, for tests that check every code the server can write at some kind of call. A pattern over
// the text misses multi-line calls and values chosen by a condition or a typed argument, and such a miss looks like a pass.
let program;
export function sourceProgram() {
  if (!program) {
    const { config } = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
    const { fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
    const host = ts.createProgram(fileNames, { ...options, noEmit: true, skipLibCheck: true });
    program = { checker: host.getTypeChecker(), sources: host.getSourceFiles().filter(source => source.fileName.startsWith(process.cwd() + '/src/')) };
  }
  return program;
}

/** A source file's path from the repository root. */
export const sourceFile = source => source.fileName.slice(process.cwd().length + 1);

/** Calls `visit(call, name, source)` for every call in src/; `name` is the function's or method's own name. */
export function eachCall(visit) {
  for (const source of sourceProgram().sources) {
    const walk = node => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        visit(node, ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '', source);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
}

/**
 * The strings an expression can be, by its type: literals, constants, either side of a condition, and templates and sums
 * of those. A part typed only as `string` cannot be told; its text is returned in `unknown`, for the caller to list by hand.
 */
export function stringValues(expression) {
  const { checker } = sourceProgram(), unknown = new Set();
  const literals = node => {
    const type = checker.getTypeAtLocation(node), parts = type.isUnion() ? type.types : [type];
    const values = [];
    for (const part of parts) {
      if (part.isStringLiteral()) values.push(part.value);
      else if (!(part.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))) return null;
    }
    return values;
  };
  const join = (left, right) => left.flatMap(a => right.map(b => a + b));
  const read = node => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return read(node.expression);
    const known = literals(node);
    if (known) return known;
    if (ts.isConditionalExpression(node)) return [...read(node.whenTrue), ...read(node.whenFalse)];
    if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((all, span) => join(join(all, read(span.expression)), [span.literal.text]), [node.head.text]);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return join(read(node.left), read(node.right));
    unknown.add(expression.getText().replace(/\s+/g, ' '));
    return [];
  };
  const values = read(expression);
  return { values: [...new Set(values)], unknown: [...unknown] };
}
