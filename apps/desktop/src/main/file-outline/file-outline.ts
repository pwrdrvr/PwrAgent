import { createHash } from "node:crypto";
import path from "node:path";
import type { parser as rust } from "@lezer/rust";
import type ts from "typescript";
import { outlineLanguage } from "./file-outline-language.ts";

type Span = { start: number; end: number; kind: string; name: string };
type Node = ReturnType<typeof rust.parse>["topNode"];

// Navigation kinds describe the binding (e.g. property or const). Match the
// declaration span to its initializer to distinguish named callbacks from data.
function functionBindingStarts(ts: typeof import("typescript"), tree: ts.SourceFile): Set<number> {
  const starts = new Set<number>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
      let value = node.initializer;
      while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)
        || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value) || ts.isNonNullExpression(value))) {
        value = value.expression;
      }
      if (value && (ts.isFunctionExpression(value) || ts.isArrowFunction(value))) starts.add(node.getStart(tree));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return starts;
}

async function typescriptSpans(filename: string, source: string): Promise<Span[]> {
  const { default: ts } = await import("typescript");
  const file = path.resolve(filename).split(path.sep).join("/");
  const snapshot = ts.ScriptSnapshot.fromString(source);
  const service = ts.createLanguageService({
    getScriptFileNames: () => [file],
    getScriptVersion: () => "0",
    getScriptSnapshot: (name) => name === file ? snapshot : undefined,
    getCurrentDirectory: () => path.dirname(file),
    getCompilationSettings: () => ({ allowJs: true, noLib: true, noResolve: true }),
    getDefaultLibFileName: () => "",
    fileExists: (name) => name === file,
    readFile: (name) => name === file ? source : undefined,
  });
  const spans: Span[] = [];
  const callable = new Set(["function", "method", "constructor", "getter", "setter"]);
  let bindings: Set<number> | undefined;
  function collect(items: readonly ts.NavigationTree[] = [], parent = "") {
    for (const item of items) {
      if (item.kind === "alias") continue;
      const text = item.text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
      const name = parent ? parent + "." + text : text;
      for (const { start, length } of item.spans) {
        if (parent && ["property", "const", "let", "var"].includes(item.kind)) {
          // Stay syntactic: asking the service for a Program would construct a
          // type-checking project just to inspect the initializer.
          bindings ??= functionBindingStarts(ts, ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
        }
        if (!parent || callable.has(item.kind) || bindings?.has(start)) {
          spans.push({ start, end: start + length, kind: item.kind, name });
        }
      }
      collect(item.childItems, name);
    }
  }
  try {
    collect(service.getNavigationTree(file).childItems);
    return spans;
  } finally {
    service.dispose();
  }
}

const kinds: Readonly<Record<string, string>> = {
  // Python
  ClassDefinition: "class", FunctionDefinition: "function", TypeDefinition: "type", AssignStatement: "var",
  // Go
  FunctionDecl: "function", MethodDecl: "method", MethodElem: "method", TypeSpec: "type", ConstSpec: "const", VarSpec: "var",
  // Rust
  ModItem: "mod", StructItem: "struct", EnumItem: "enum", UnionItem: "union", TraitItem: "trait",
  ImplItem: "impl", FunctionItem: "fn", TypeItem: "type", ConstItem: "const", StaticItem: "static",
  MacroDefinition: "macro",
};

function declarationName(node: Node, source: string): string | undefined {
  const text = (child: Node | null | undefined) => child ? source.slice(child.from, child.to) : undefined;
  if (node.name === "ImplItem") {
    // Preserve the trait in a trait impl to distinguish two implementations on the same type.
    const first = node.getChild("TypeParamList")?.nextSibling ?? node.getChild("impl")?.nextSibling;
    const last = (node.getChild("WhereClause") ?? node.getChild("DeclarationList"))?.prevSibling;
    return first && last ? source.slice(first.from, last.to).replace(/\s+/g, " ") : undefined;
  }
  if (node.name === "MethodDecl") {
    const method = text(node.getChild("FieldName"));
    const param = node.getChild("Parameters")?.getChild("Parameter");
    const receiver = text(param?.lastChild)?.replace(/^\*/, "").split("[")[0];
    return receiver && method ? receiver + "." + method : method;
  }
  if (node.name === "MethodElem") return text(node.getChild("FieldName"));
  return text(node.getChild("DefName") ?? node.getChild("BoundIdentifier") ?? node.getChild("TypeIdentifier")
    ?? node.getChild("VariableName") ?? node.getChild("Identifier"));
}

function assignmentNames(statement: Node, source: string): string[] {
  const names = new Set<string>();
  function collect(target: Node) {
    if (target.name === "VariableName") names.add(source.slice(target.from, target.to));
    if (["TupleExpression", "ArrayExpression", "ParenthesizedExpression"].includes(target.name)) {
      for (let child = target.firstChild; child; child = child.nextSibling) collect(child);
    }
  }
  // Everything preceding the final '=' is on the binding side of the chain.
  // An annotation without a value ends at its TypeDef instead.
  const end = statement.getChildren("AssignOp").at(-1) ?? statement.getChild("TypeDef");
  for (let child = statement.firstChild; child && end && child.from < end.from; child = child.nextSibling) {
    collect(child);
  }
  return [...names];
}

const grammars = {
  go: () => import("@lezer/go"),
  python: () => import("@lezer/python"),
  rust: () => import("@lezer/rust"),
};

async function grammarSpans(language: keyof typeof grammars, source: string): Promise<Span[]> {
  const { parser } = await grammars[language]();
  const spans: Span[] = [];
  const parents: string[] = [];
  const scopeEnds: number[] = [];
  parser.parse(source).iterate({
    enter(node) {
      const kind = kinds[node.name];
      if (!kind) return;
      // Only top-level variable and constant bindings belong in the outline.
      if ((node.name === "VarSpec" || node.name === "ConstSpec" || node.name === "AssignStatement") && parents.length) return;
      const syntax = node.node;
      const found = node.name === "AssignStatement" ? assignmentNames(syntax, source)
        : node.name === "VarSpec" || node.name === "ConstSpec"
        ? syntax.getChildren("DefName").map((child) => source.slice(child.from, child.to))
        : [declarationName(syntax, source)];
      const names = language === "go" ? found.filter((name) => name !== "_") : found;
      if (language === "go" && !names.length) return false;
      let declaration = syntax;
      while (declaration.parent?.name === "DecoratedStatement" || declaration.parent?.name === "AttributeItem") {
        declaration = declaration.parent;
      }
      const start = declaration.from;
      // Python suite nodes may include the newline after the final statement.
      let end = syntax.to;
      while (end > start && /\s/.test(source[end - 1])) end--;
      for (const name of names) {
        if (name) spans.push({ start, end, kind, name: [...parents, name].join(".") });
      }
      if (names.length === 1 && names[0]) {
        parents.push(names[0]);
        scopeEnds.push(syntax.from);
      }
    },
    leave(node) {
      if (kinds[node.name] && scopeEnds.at(-1) === node.from) {
        parents.pop();
        scopeEnds.pop();
      }
    },
  });
  return spans;
}

export type OutlinePage = { offset: number; text: string };

async function parseOutline(file: string, bytes: Uint8Array) {
  const language = outlineLanguage(file);
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("File outlines require UTF-8 source text.");
  }
  if (language === "python") {
    const [first, second] = source.split(/\r\n|\r|\n/, 2);
    const cookie = /^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)/;
    const encoding = cookie.exec(first) ?? (/^[ \t\f]*(?:#|$)/.test(first) && second ? cookie.exec(second) : null);
    if (encoding && !/^utf[-_]?8(?:[-_]sig)?$/i.test(encoding[1])) throw new Error("File outlines require UTF-8 source text.");
  }
  // Lezer grammars consume LF input. Keep the digest over the original file.
  const parsedSource = language === "typescript" ? source : source.replace(/\r\n?/g, "\n");
  const spans = (language === "typescript" ? await typescriptSpans(file, source) : await grammarSpans(language, parsedSource))
    .sort((a, b) => a.start - b.start);
  const starts = [0];
  for (const newline of parsedSource.matchAll(/\r\n|[\r\n]/g)) starts.push(newline.index + newline[0].length);
  function lineAt(position: number): number {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (starts[mid] <= position) low = mid;
      else high = mid;
    }
    return low + 1;
  }
  return {
    spans: spans.map(({ start, end, kind, name }) => ({
      startLine: lineAt(start), endLine: lineAt(Math.max(start, end - 1)), kind, name,
    })),
    lineCount: parsedSource.length ? lineAt(parsedSource.length - 1) : 0,
  };
}

/** Every declaration in the file, with inclusive line numbers starting at 1. */
export async function outlineSpans(file: string, bytes: Uint8Array) {
  return (await parseOutline(file, bytes)).spans;
}

export async function outlinePages(
  file: string, bytes: Uint8Array, query = "", offset = 0,
  { maxPages = 64, digest }: { maxPages?: number; digest?: string } = {},
): Promise<OutlinePage[]> {
  const outline = await parseOutline(file, bytes);
  const filter = query.toLowerCase();
  const spans = outline.spans.filter(({ name }) => name.toLowerCase().includes(filter));
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= spans.length)) throw new Error("Offset exceeds the matching span count.");
  const revision = (digest ?? createHash("sha256").update(bytes).digest("hex")).slice(0, 12);
  const header = `${outline.lineCount} lines | ${spans.length} matching spans | sha256 ${revision}\n`;
  const pages: OutlinePage[] = [];
  let output = header;
  let pageBytes = Buffer.byteLength(header);
  let pageStart = offset;
  for (let index = offset; index < spans.length; index++) {
    const { startLine, endLine, kind, name } = spans[index];
    const row = `${startLine}-${endLine} ${kind} ${name}`.replace(/\s+/g, " ");
    let label = row;
    if (row.length > 200) {
      let cut = 199;
      const high = row.charCodeAt(cut - 1);
      if (high >= 0xd800 && high <= 0xdbff) cut--;
      label = row.slice(0, cut) + "…";
    }
    const size = Buffer.byteLength(label);
    if (pageBytes + size + 32 > 4096) {
      pages.push({ offset: pageStart, text: output + `next --offset ${index}\n` });
      if (pages.length >= maxPages) return pages;
      pageStart = index;
      pageBytes = Buffer.byteLength(header);
      output = header;
    }
    pageBytes += size + 1;
    output += label + "\n";
  }
  pages.push({ offset: pageStart, text: output });
  return pages;
}

export async function outlineSource(file: string, bytes: Uint8Array, query = "", offset = 0): Promise<string> {
  return (await outlinePages(file, bytes, query, offset, { maxPages: 1 }))[0].text;
}
