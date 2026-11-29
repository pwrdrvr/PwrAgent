// Add probes only to the scratch checkout used by this workflow.
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const file = process.argv[2];
const source = readFileSync(file, "utf8");
const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
const changes = [];
const sites = new Map();
const fixtureFunctions = new Set(["fixture", "createFixture", "outsideRegistrationFixture"]);
const fixtureVariables = new Set(["open", "reopen"]);
const hooks = new Map([
  ["beforeAll", "seed"],
  ["beforeEach", "setup"],
  ["afterAll", "cleanup"],
  ["afterEach", "cleanup"],
  ["onTestFinished", "cleanup"],
]);
const operationMethods = new Set([
  "apply", "archiveThread", "auditArchivedCheckouts", "getQueuedTurnsForThread",
  "handleThreadOrchestrationRequest", "hibernate", "hibernateReviewedCheckout",
  "isArchiveCandidateBusy", "listAutoArchiveCandidates", "readCheckoutHibernation",
  "readThread", "recreateThreadWorktree", "refreshArchiveCandidate", "removeArchivedCheckouts",
  "removeLockedThreadWorktrees", "restoreThread", "restoreWorktree",
  "resumeArchiveCleanupsAtStartup", "scan", "setThreadCheckoutHibernation", "startReview",
  "startTurn", "submitTurn", "sweepInactiveThreads", "withThreadLifecycleMutation",
]);
const operationFunctions = new Set([
  "handleOutpostCommand", "inspectHibernationWorkspace", "inspectRegisterableWorktree",
  "runOneTimeArchivedWorktreeRepair",
]);

function insert(start, end, opening, closing) {
  changes.push({ start, end, opening, closing });
}

function record(phase, label) {
  const key = phase + "." + label;
  sites.set(key, (sites.get(key) ?? 0) + 1);
}

function wrapExpression(node, phase, label, method = "wrap") {
  record(phase, label);
  insert(node.getStart(parsed), node.end, "windowsCost." + method +
    "(" + JSON.stringify(phase) + ", " + JSON.stringify(label) + ", " +
    (method === "measure" ? "() => " : ""), ")");
}

function instrumentCallback(node, phase, label) {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) {
    // A hook that uses a function reference in these suites takes no arguments.
    record(phase, label);
    insert(node.getStart(parsed), node.end,
      "() => windowsCost.measure(" + JSON.stringify(phase) + ", " + JSON.stringify(label) + ", () => (",
      ")())");
    return;
  }
  const body = node.body;
  const async = node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
  const inner = (async ? "async " : "") + "() => ";
  const opening = "windowsCost.measure(" + JSON.stringify(phase) + ", " + JSON.stringify(label) + ", " + inner;
  record(phase, label);
  // Keep the hook's original signature so Vitest can resolve its fixtures.
  if (ts.isBlock(body)) {
    insert(body.getStart(parsed) + 1, body.end - 1, "\nreturn " + opening + "{", "\n});\n");
  } else {
    insert(body.getStart(parsed), body.end, opening + "(", "))");
  }
}

function hasOuterAwait(node) {
  if (ts.isAwaitExpression(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  return ts.forEachChild(node, hasOuterAwait) ?? false;
}

function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name && fixtureFunctions.has(node.name.text)) {
    if (!node.body || !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
      throw new Error("Expected an async fixture body: " + node.name.text);
    }
    record("fixture", node.name.text);
    insert(node.body.getStart(parsed) + 1, node.body.end - 1,
      "\nreturn windowsCost.measure(\"fixture\", " + JSON.stringify(node.name.text) + ", async () => {", "\n});\n");
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && fixtureVariables.has(node.name.text)
    && node.initializer && ts.isArrowFunction(node.initializer)) {
    wrapExpression(node.initializer, "fixture", node.name.text);
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && hooks.has(callee.text) && node.arguments.length) {
      instrumentCallback(node.arguments[0], hooks.get(callee.text), callee.text);
    }
    let operation;
    if (ts.isIdentifier(callee) && operationFunctions.has(callee.text)) {
      operation = callee.text;
    } else if (ts.isPropertyAccessExpression(callee) && operationMethods.has(callee.name.text)
      && /(?:^|\.)(?:registry|service|internal)$/.test(callee.expression.getText(parsed))) {
      operation = callee.name.text;
    }
    // An await in an argument must stay in its original async function.
    if (operation && !hasOuterAwait(node)) wrapExpression(node, "operation", operation, "measure");
  }
  ts.forEachChild(node, visit);
}

visit(parsed);
if (![...sites.keys()].some((key) => key.startsWith("fixture."))
  || ![...sites.keys()].some((key) => key.startsWith("operation."))) {
  throw new Error("Missing operation or fixture instrumentation for " + file);
}
const edits = new Map();
for (const item of changes) {
  for (const [offset, part] of [[item.start, { item, start: true }], [item.end, { item, start: false }]]) {
    if (!edits.has(offset)) edits.set(offset, []);
    edits.get(offset).push(part);
  }
}
let output = source;
for (const [offset, parts] of [...edits.entries()].sort(([a], [b]) => b - a)) {
  parts.sort((a, b) => Number(a.start) - Number(b.start)
    || (a.start ? b.item.end - a.item.end : b.item.start - a.item.start));
  output = output.slice(0, offset) + parts.map((part) => part.start ? part.item.opening : part.item.closing).join("")
    + output.slice(offset);
}
output = 'import { createRequire as windowsCostRequire } from "node:module";\n'
  + 'import { afterAll as windowsCostAfterAll } from "vitest";\n'
  + 'const windowsCost = windowsCostRequire(import.meta.url)(process.env.PWRAGENT_COST_MODULE!);\n'
  + 'windowsCostAfterAll(() => windowsCost.flush());\n'
  + output;
const instrumented = ts.createSourceFile(file, output, ts.ScriptTarget.Latest, true);
if (instrumented.parseDiagnostics.length) {
  throw new Error(instrumented.parseDiagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"));
}
writeFileSync(file, output);
console.log("Measurement sites " + JSON.stringify(Object.fromEntries(sites)));
