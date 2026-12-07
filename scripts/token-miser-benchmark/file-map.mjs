// Developer prototype. Run in the agent's normal shell so its file permissions apply.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";

const usage = "node scripts/token-miser-benchmark/file-map.mjs FILE [--query NAME] [--offset N]";
const maxBytes = 4096;
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { query: { type: "string" }, offset: { type: "string", default: "0" } },
});

async function main() {
  if (positionals.length !== 1 || !/^\d+$/.test(values.offset)) throw new Error(usage);
  const file = path.resolve(positionals[0]);
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file)) throw new Error("Expected a JavaScript or TypeScript file.");
  const handle = await open(file, "r");
  let source;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("Expected a regular file of at most 4 MiB.");
    source = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }

  // Ask for the same syntactic navigation tree an editor uses. A one-file
  // language service needs neither a tsconfig nor a project-wide index.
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
  const tree = service.getNavigationTree(file);
  const lineAt = (pos) => service.toLineColumnOffset(file, pos).line + 1;
  const rows = [];
  const query = values.query?.toLowerCase() ?? "";
  const callable = new Set(["function", "method", "constructor", "getter", "setter"]);
  function collect(items, parent = "") {
    for (const item of items ?? []) {
      if (item.kind === "alias") continue;
      const name = parent ? `${parent}.${item.text}` : item.text;
      if ((!parent || callable.has(item.kind)) && name.toLowerCase().includes(query)) {
        for (const { start, length } of item.spans) {
          const first = lineAt(start);
          const last = lineAt(start + Math.max(0, length - 1));
          rows.push({ first, text: `${first}-${last} ${item.kind} ${name}` });
        }
      }
      collect(item.childItems, name);
    }
  }
  collect(tree.childItems);
  rows.sort((a, b) => a.first - b.first);

  const revision = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const lines = source.length ? lineAt(source.length - 1) : 0;
  service.dispose();
  let output = `${lines} lines | ${rows.length} matching spans | sha256 ${revision}\n`;
  let index = Number(values.offset);
  if (!Number.isSafeInteger(index) || index > rows.length) throw new Error("Offset exceeds the matching span count.");
  for (; index < rows.length; index++) {
    // Computed property names can contain arbitrary source text.
    const row = rows[index].text.replace(/\s+/g, " ");
    const label = row.length > 200 ? row.slice(0, 199) + "…" : row;
    if (Buffer.byteLength(output) + Buffer.byteLength(label) + 32 > maxBytes) break;
    output += label + "\n";
  }
  if (index < rows.length) output += `next --offset ${index}\n`;
  process.stdout.write(output);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
