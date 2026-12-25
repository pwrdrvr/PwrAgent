import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const registryPath = fileURLToPath(new URL("../app-server/backend-registry.ts", import.meta.url));

it("assembles an injected registry without constructing collaborators in its constructor", () => {
  const source = readFileSync(registryPath, "utf8");
  const file = ts.createSourceFile(registryPath, source, ts.ScriptTarget.Latest, true);
  const registry = file.statements.find((node): node is ts.ClassDeclaration =>
    ts.isClassDeclaration(node) && node.name?.text === "DesktopBackendRegistry");
  const constructor = registry?.members.find(ts.isConstructorDeclaration);
  expect(constructor?.body).toBeDefined();
  const constructions: string[] = [];
  function inspect(node: ts.Node): void {
    if (ts.isNewExpression(node)) constructions.push(node.expression.getText(file));
    ts.forEachChild(node, inspect);
  }
  inspect(constructor!.body!);
  expect(constructions).toEqual([]);
  const start = file.getLineAndCharacterOfPosition(constructor!.getStart(file)).line;
  const end = file.getLineAndCharacterOfPosition(constructor!.end).line;
  expect(end - start + 1).toBeLessThan(200);
});

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const productionSources = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !file.split(path.sep).includes("__tests__") && !/\.test\.tsx?$/.test(file))
  .map((file) => path.join(sourceRoot, file));

const sourceCache = new Map<string, string>();

function readSource(file: string): string {
  let source = sourceCache.get(file);
  if (source === undefined) {
    source = readFileSync(file, "utf8");
    sourceCache.set(file, source);
  }
  return source;
}

function unicodeEscapePatternFor(text: string): RegExp {
  const codes = [...new Set(text)].map((char) => char.charCodeAt(0).toString(16));
  const fixed = codes.map((hex) => hex.padStart(4, "0")).join("|");
  const braced = codes.join("|");
  return new RegExp(`\\\\u(?:${fixed}|\\{0*(?:${braced})\\})`, "i");
}

const registryModulesName = "registryModules";
const registryModulesUnicodeEscapePattern = unicodeEscapePatternFor(registryModulesName);

/** Identifiers in code only: comments and string literals do not count. */
function mentionsRegistryModules(file: string, source: string, createSourceFile = ts.createSourceFile): boolean {
  // An identifier can spell any of its characters with a Unicode escape.
  if (!source.includes(registryModulesName)
    && !(source.includes("\\u") && registryModulesUnicodeEscapePattern.test(source))) {
    return false;
  }

  const visit = (node: ts.Node): true | undefined => {
    if (ts.isIdentifier(node) && node.text === registryModulesName) return true;
    return ts.forEachChild(node, visit);
  };
  return visit(createSourceFile(file, source, ts.ScriptTarget.Latest)) === true;
}

it("keeps the composition root's module accessor out of production code", () => {
  const allowed = path.join(sourceRoot, "app-server", "backend-registry-wiring.ts");
  // Any code mention counts, so an aliased or namespace import is caught too.
  const users = productionSources
    .filter((file) => file !== allowed && mentionsRegistryModules(file, readSource(file)))
    .map((file) => path.relative(sourceRoot, file));
  // Importers call the registry's facade members; only tests reach a module directly.
  expect(users).toEqual([]);
});

it("skips AST construction when a source cannot contain the module accessor identifier", () => {
  const createSourceFile = vi.fn(ts.createSourceFile);
  expect(mentionsRegistryModules("unrelated.ts", 'export const unrelated = "\\u2014";', createSourceFile)).toBe(false);
  expect(createSourceFile).not.toHaveBeenCalled();
});

it.each([
  ["an aliased import", "fixture.ts", 'import { registryModules as modules } from "./wiring";', true],
  ["a namespace access", "fixture.ts", "wiring.registryModules", true],
  ["a fixed-width Unicode escape", "fixture.ts", "const \\u0072egistryModules = 0;", true],
  ["a braced Unicode escape", "fixture.ts", "wiring.registry\\u{004d}odules", true],
  ["an escaped identifier in a JSX expression", "fixture.tsx", "<span>{reg\\u0069stryModules}</span>", true],
  ["a comment", "fixture.ts", "// registryModules", false],
  ["a quoted property key", "fixture.ts", 'wiring["registryModules"]', false],
  ["a regular expression", "fixture.ts", "/registryModules/", false],
  ["a template literal", "fixture.ts", "tag(`reg\\u0069stryModules`)", false],
  ["a longer identifier", "fixture.ts", "registryModulesByRegistry", false],
  ["a private identifier", "fixture.ts", "class C { #registryModules = 0; }", false],
])("checks for the exact module accessor identifier in %s", (_description, file, source, expected) => {
  expect(mentionsRegistryModules(file, source)).toBe(expected);
});

/**
 * Reads made while a module is constructed, outside any nested function. The
 * registry's ports are bound only after every module is built, and store ports
 * must be read on each call, so a constructor or field initializer may keep
 * the context and host but never read through them.
 */
function constructionTimeReads(file: ts.SourceFile): string[] {
  const reads: string[] = [];
  const visit = (node: ts.Node, hostNames: ReadonlySet<string>): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    const stores = ts.isPropertyAccessExpression(node) && ["stores", "turnState"].includes(node.name.text)
      || ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && ["stores", "turnState"].includes(node.argumentExpression.text)
      || ts.isBindingElement(node) && ["stores", "turnState"].includes((node.propertyName ?? node.name).getText(file));
    if (stores) reads.push(node.getText(file));
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword ? callee.name.text
          : undefined;
      if (name && hostNames.has(name)) reads.push(node.getText(file));
    }
    ts.forEachChild(node, (child) => visit(child, hostNames));
  };
  for (const statement of file.statements) {
    if (!ts.isClassDeclaration(statement)) continue;
    const constructor = statement.members.find(ts.isConstructorDeclaration);
    const hostParameters = constructor?.parameters
      .filter((parameter) => parameter.type?.getText(file).startsWith("RegistryHost<"))
      .map((parameter) => parameter.name.getText(file)) ?? [];
    // The host counts under its parameter name and any field it is assigned to.
    const hostNames = new Set(hostParameters);
    const collectFields = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword
        && ts.isIdentifier(node.right) && hostParameters.includes(node.right.text)) {
        hostNames.add(node.left.name.text);
      }
      ts.forEachChild(node, collectFields);
    };
    if (constructor?.body) collectFields(constructor.body);
    if (constructor?.body) ts.forEachChild(constructor.body, (child) => visit(child, hostNames));
    for (const member of statement.members) {
      if (ts.isPropertyDeclaration(member) && member.initializer) visit(member.initializer, hostNames);
    }
  }
  return reads;
}

const registryContextSpecifierPattern = /(^|\/)registry-context(\.js)?$/;
const escapedImportSpecifierPattern =
  /(?:(?:^|[^\w$])(?:import|from)|\\u[\w${}]*)(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*(?:"[^"\\\r\n]*\\|'[^'\\\r\n]*\\)/;

function parseRegistryContextModule(
  file: string,
  source: string,
  createSourceFile = ts.createSourceFile,
): ts.SourceFile | undefined {
  // An import specifier can spell characters with string escapes (\u, \x,
  // line continuations, or identity escapes), so only skip AST parsing when
  // neither the literal specifier nor an escaped import string can appear.
  if (!source.includes("registry-context")
    && !(source.includes("\\") && escapedImportSpecifierPattern.test(source))) {
    return undefined;
  }

  const parsed = createSourceFile(file, source, ts.ScriptTarget.Latest);
  const importsContext = parsed.statements.some((statement) =>
    ts.isImportDeclaration(statement)
    && ts.isStringLiteral(statement.moduleSpecifier)
    && registryContextSpecifierPattern.test(statement.moduleSpecifier.text));
  return importsContext ? parsed : undefined;
}

it("lets no extracted module read its host or store ports while it is constructed", () => {
  const composition = new Set(["registry-context.ts", "backend-registry.ts", "backend-registry-wiring.ts", "backend-registry-construction.ts"]
    .map((file) => path.join(sourceRoot, "app-server", file)));
  // Any module that imports the context, from any folder and in any import form.
  const modules: Array<{ file: string; parsed: ts.SourceFile }> = [];
  for (const file of productionSources) {
    if (composition.has(file)) continue;
    const parsed = parseRegistryContextModule(file, readSource(file));
    if (parsed) modules.push({ file, parsed });
  }
  expect(modules.map(({ file }) => path.basename(file))).toEqual(expect.arrayContaining(["forge-tool-bridge.ts", "thread-inspection-tools.ts", "thread-mcp-connections.ts", "managed-review-service.ts", "subagent-monitor-service.ts", "thread-usage-ledger.ts", "thread-archive-coordinator.ts", "thread-workspace-service.ts", "thread-directory-service.ts", "codex-runtime-supervisor.ts"]));
  const violations = modules.flatMap(({ file, parsed }) =>
    constructionTimeReads(parsed).map((read) => `${path.relative(sourceRoot, file)}: ${read}`));
  expect(violations).toEqual([]);
});

it("skips AST construction when a source cannot import registry-context", () => {
  const createSourceFile = vi.fn(ts.createSourceFile);
  const source = 'import { x } from "./other";\nconst re = /\\s+/;\nconst text = "a\\nb";';
  expect(parseRegistryContextModule("unrelated.ts", source, createSourceFile)).toBeUndefined();
  expect(createSourceFile).not.toHaveBeenCalled();
});

it.each([
  ["a relative type import", "fixture.ts", 'import type { RegistryContext } from "./registry-context";', true],
  ["a .js relative import", "fixture.ts", 'import { foo } from "../app-server/registry-context.js";', true],
  ["a side-effect import", "fixture.ts", 'import "./registry-context";', true],
  ["a Unicode-escaped specifier", "fixture.ts", 'import type { RegistryContext } from "./reg\\u0069stry-context";', true],
  ["a braced Unicode-escaped specifier", "fixture.ts", 'import type { RegistryContext } from "./reg\\u{69}stry-context";', true],
  ["a hex-escaped specifier", "fixture.ts", 'import type { RegistryContext } from "./reg\\x69stry-context";', true],
  ["an identity-escaped specifier", "fixture.ts", 'import type { RegistryContext } from "./re\\gistry-context";', true],
  ["a line-continued specifier", "fixture.ts", 'import type { RegistryContext } from "./registry-\\\ncontext";', true],
  ["a Unicode-escaped from keyword and specifier", "fixture.ts", 'import type { RegistryContext } \\u0066rom "./reg\\u0069stry-context";', true],
  ["a Unicode-escaped import keyword and specifier", "fixture.ts", '\\u0069mport "./reg\\u0069stry-context";', true],
  ["a commented escaped specifier", "fixture.ts", 'import type { RegistryContext } from /* c */ "./reg\\u0069stry-context";', true],
  ["a comment", "fixture.ts", '// import type { RegistryContext } from "./registry-context";', false],
  ["a plain string literal", "fixture.ts", 'const target = "./registry-context";', false],
  ["a suffixed module name", "fixture.ts", 'import { x } from "./registry-context-helper";', false],
  ["a prefixed module name", "fixture.ts", 'import { x } from "./my-registry-context";', false],
])("detects registry-context imports in %s", (_description, file, source, expected) => {
  expect(parseRegistryContextModule(file, source) !== undefined).toBe(expected);
});

it("catches extracted modules that read host or store ports during construction", () => {
  const source = [
    'import type { RegistryContext, RegistryHost } from "./registry-context";',
    "export class LeakyModule {",
    "  private readonly eagerStore = this.context.stores;",
    "  private readonly hostField: RegistryHost<unknown>;",
    "  constructor(private readonly context: RegistryContext, host: RegistryHost<unknown>) {",
    "    const { turnState } = context;",
    '    void context["stores"];',
    "    this.hostField = host;",
    "    host();",
    "    this.hostField();",
    "    const deferred = () => [context.stores, this.hostField(), turnState];",
    "    void deferred;",
    "  }",
    "  readLater() {",
    "    return [this.context.stores, this.context.turnState, this.hostField()];",
    "  }",
    "}",
  ].join("\n");
  const parsed = parseRegistryContextModule("leaky-module.ts", source);
  expect(parsed).toBeDefined();
  expect(constructionTimeReads(parsed!)).toEqual([
    "turnState",
    'context["stores"]',
    "host()",
    "this.hostField()",
    "this.context.stores",
  ]);
});

it("allows extracted modules that read host and store ports only after construction", () => {
  const source = [
    'import type { RegistryContext, RegistryHost } from "./registry-context";',
    "export class CleanModule {",
    "  private readonly deferred = () => [this.context.stores, this.host()];",
    "  constructor(private readonly context: RegistryContext, private readonly host: RegistryHost<unknown>) {",
    "    const callback = () => [context.turnState, host()];",
    "    void callback;",
    "  }",
    "  readLater() {",
    "    return [this.context.stores, this.context.turnState, this.host(), this.deferred()];",
    "  }",
    "}",
  ].join("\n");
  const parsed = parseRegistryContextModule("clean-module.ts", source);
  expect(parsed).toBeDefined();
  expect(constructionTimeReads(parsed!)).toEqual([]);
});
