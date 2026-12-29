import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { checkFiles } from "./check-cache.js";

function isDeclaration(statement: ts.Statement) {
  return (
    ts.isVariableStatement(statement) ||
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement)
  );
}

function isTest(statement: ts.Statement) {
  if (
    !ts.isExpressionStatement(statement) ||
    !ts.isCallExpression(statement.expression)
  )
    return false;
  let callee = statement.expression.expression;
  while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee))
    callee = callee.expression;
  return (
    ts.isIdentifier(callee) && ["test", "it", "describe"].includes(callee.text)
  );
}

function needsSpacing(
  left: ts.Statement,
  right: ts.Statement,
  topLevel: boolean,
) {
  if (
    ts.isFunctionDeclaration(left) &&
    !left.body &&
    ts.isFunctionDeclaration(right) &&
    left.name?.text === right.name?.text
  )
    return false;
  return (
    (isTest(left) || (topLevel && isDeclaration(left))) &&
    (isTest(right) || (topLevel && isDeclaration(right)))
  );
}

export function checkSpacing(text: string) {
  const source = ts.createSourceFile("input.ts", text, ts.ScriptTarget.Latest);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines: number[] = [];
  const parts: string[] = [];
  let cursor = 0;

  function separate(left: ts.Statement, right: ts.Statement) {
    const end =
      ts.getTrailingCommentRanges(text, left.end)?.at(-1)?.end ?? left.end;
    const start =
      ts.getLeadingCommentRanges(text, left.end)?.[0]?.pos ??
      right.getStart(source);
    const gap = text.slice(end, start);
    if (/\n\s*\n/.test(gap)) return;
    lines.push(source.getLineAndCharacterOfPosition(start).line + 1);
    parts.push(
      text.slice(cursor, end),
      gap.includes("\n") ? newline : newline.repeat(2),
    );
    cursor = end;
  }

  function visit(node: ts.Node): void {
    if (!ts.isSourceFile(node) && !ts.isBlock(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    let previous: ts.Statement | undefined;
    for (const statement of node.statements) {
      if (previous && needsSpacing(previous, statement, ts.isSourceFile(node)))
        separate(previous, statement);
      previous = statement;
      visit(statement);
    }
  }

  visit(source);
  return { lines, fixed: parts.join("") + text.slice(cursor) };
}

function main(fix: boolean) {
  const files = checkFiles().filter(
    (file) =>
      file === "architecture.ts" ||
      /^(src|scripts|tests)\/.*(?<!\.d)\.ts$/.test(file),
  );
  let count = 0;
  for (const file of files) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const { lines, fixed } = checkSpacing(readFileSync(file, "utf8"));
    if (!lines.length) continue;
    count += lines.length;
    if (fix) writeFileSync(file, fixed);
    else
      for (const line of lines)
        console.error(`${file}:${line}: Missing blank line`);
  }
  if (count && !fix) {
    console.error(`${count} missing blank lines. Run bun run spacing --fix.`);
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.includes("--fix"));
