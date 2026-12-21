// Run from the repository root, optionally passing another checkout or archive.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(process.argv[2] ?? ".");
const main = join(root, "apps/desktop/src/main");
const consumers = [];
let calls = 0;
let productionLines = 0;
let federationLines = 0;
const classes = {};
const measured = new Set(["DesktopFederationRuntime", "FederationRemoteBackendClient", "DesktopRemoteBackend"]);

for (const relative of readdirSync(main, { recursive: true })) {
  const file = relative.replaceAll("\\", "/");
  if (file.includes("__tests__/") || !/\.tsx?$/.test(file) || file.endsWith(".test.ts")) continue;
  const source = readFileSync(join(main, file), "utf8");
  const lines = source.split("\n").length - 1;
  productionLines += lines;
  if (!file.startsWith("federation/")) {
    if (/federation-runtime|getDesktopFederationRuntime\(/.test(source)) consumers.push(file);
    calls += source.split("getDesktopFederationRuntime()").length - 1;
    continue;
  }
  federationLines += lines;
  if (!source.includes("class ")) continue;
  const unit = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  for (const node of unit.statements) {
    if (!ts.isClassDeclaration(node) || !measured.has(node.name?.text)) continue;
    const methods = node.members.filter(member => ts.isMethodDeclaration(member) && member.body
      && !(ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)));
    classes[node.name.text] = {
      file, lines, publicMethods: methods.length,
      registrationSitesInFile: source.split(".registerHandler(").length - 1,
    };
  }
}

const registry = join(root, "packages/shared/src/contracts/pwf3-registry.ts");
const unit = ts.createSourceFile(registry, readFileSync(registry, "utf8"), ts.ScriptTarget.Latest);
function variants(name) {
  const builder = unit.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  const value = builder?.body?.statements.find(ts.isReturnStatement)?.expression;
  if (!value || !ts.isObjectLiteralExpression(value) || value.properties.some(ts.isSpreadAssignment)) {
    throw new Error(`Review the registry count for ${name}`);
  }
  return value.properties.length;
}

console.log(JSON.stringify({
  consumers: consumers.sort(), files: consumers.length, calls, productionLines, federationLines, classes,
  queries: variants("buildQueries"), commands: variants("buildCommands"),
}, null, 2));
