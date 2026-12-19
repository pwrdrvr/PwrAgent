// better-sqlite3 blocks writes at iterate(), even before next(). A generator
// wrapping an already open cursor cannot close it if the generator never runs.
// Require the native cursor to enter synchronous for-of immediately so break,
// return and exceptions all run IteratorClose. This is a syntactic guard:
// callbacks and helpers called inside the loop still need read-only tests.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSync, visitorKeys } from "oxc-parser";

function unwrap(node) {
  while (node?.type === "TSAsExpression" || node?.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function walk(node, visit, ancestors = []) {
  if (!node?.type || visit(node, ancestors) === false) return;
  ancestors.push(node);
  for (const key of visitorKeys[node.type] ?? []) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) walk(item, visit, ancestors);
    } else {
      walk(child, visit, ancestors);
    }
  }
  ancestors.pop();
}

function consumingLoop(call, ancestors) {
  let index = ancestors.length - 1;
  while (unwrap(ancestors[index]) === call) index--;
  const parent = ancestors[index];
  if (parent.type === "ForOfStatement" && unwrap(parent.right) === call) return parent;
  if (parent.type !== "VariableDeclarator" || parent.id.type !== "Identifier") return;
  const declaration = ancestors[index - 1];
  const block = ancestors[index - 2];
  if (declaration.kind !== "const" || declaration.declarations.length !== 1 || block.type !== "BlockStatement") return;
  const next = block.body[block.body.indexOf(declaration) + 1];
  if (next?.type === "ForOfStatement" && next.right.type === "Identifier" && next.right.name === parent.id.name) return next;
}

function isFunction(node) {
  return node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration";
}

function suspends(loop, owner) {
  if (loop.await) return true;
  let found = false;
  function check(child) {
    if (found || isFunction(child)) return false;
    if (child.type === "AwaitExpression"
      || (child.type === "ForOfStatement" && child.await)
      || (child.type === "VariableDeclaration" && child.kind === "await using")
      || (child.type === "YieldExpression" && owner?.async && owner.generator)) found = true;
  }
  // The cursor is open while evaluating defaults in the binding pattern.
  walk(loop.left, check);
  walk(loop.body, check);
  return found;
}

function inspect(source, file = "example.ts") {
  const { program, errors } = parseSync(file, source);
  if (errors.length) throw new Error(file + ": " + errors[0].message);
  const findings = [];
  let count = 0;
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
    const member = node.callee;
    if ((member.computed ? member.property.value : member.property.name) !== "iterate") return;
    count++;
    const loop = consumingLoop(node, ancestors);
    if (!loop || suspends(loop, ancestors.findLast(isFunction))) {
      findings.push(file + ":" + source.slice(0, node.callee.property.start).split("\n").length);
    }
  });
  return { findings, count };
}

for (const body of [
  "const rows = stmt.iterate(); return parseReviews(rows);",
  "return stmt.iterate() as Iterable<Row>;",
  "const rows = stmt.iterate(); setup(); for (const row of rows) use(row);",
  "for await (const row of stmt.iterate()) use(row);",
  "for (const row of stmt.iterate()) await use(row);",
]) assert.equal(inspect("async function read() { " + body + " }").findings.length, 1);
assert.deepEqual(inspect([
  "async function read() { for (const { value = await fallback() } of stmt.iterate()) use(value); }",
  "async function* stream() { for (const row of stmt.iterate()) yield row; }",
  "async function* delegate() { for (const row of stmt.iterate()) yield* row; }",
  "async function dispose() { for (const row of stmt.iterate()) { await using handle = use(row); } }",
  "async function* outer() { for (const row of stmt.iterate()) { function* inner() { yield row; } } }",
].join("\n")).findings, ["example.ts:1", "example.ts:2", "example.ts:3", "example.ts:4"]);
assert.deepEqual(inspect("function* read() { const rows = stmt.iterate() as Iterable<Row>; for (const row of rows) yield row; }"),
  { findings: [], count: 1 });
assert.deepEqual(inspect("for (const row of stmt.iterate()) break;"), { findings: [], count: 1 });

const root = resolve(import.meta.dirname, "..");
const findings = [];
let count = 0;
let files = 0;
for (const directory of ["packages/sqlite-storage/src", "apps/desktop/src/main/state"]) {
  for (const entry of readdirSync(resolve(root, directory), { recursive: true })) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    const file = directory + "/" + entry;
    const source = readFileSync(resolve(root, file), "utf8");
    if (!source.includes("iterate")) continue;
    const result = inspect(source, file);
    if (result.count) files++;
    count += result.count;
    findings.push(...result.findings);
  }
}
console.log(`Checked ${count} SQLite iterator calls in ${files} files.`);
if (findings.length) {
  console.error("Consume SQLite iterators immediately with synchronous for-of. Keep awaits outside the loop.");
  for (const location of findings) console.error(location);
  process.exitCode = 1;
}
