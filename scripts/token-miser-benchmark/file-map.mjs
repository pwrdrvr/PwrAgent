// Developer prototype. Run in the agent's normal shell so its file permissions apply.
import { open } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { outlineSource } from "../../apps/desktop/src/main/file-outline/file-outline.ts";

const usage = "node scripts/token-miser-benchmark/file-map.mjs FILE [--query NAME] [--offset N]";
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { query: { type: "string" }, offset: { type: "string", default: "0" } },
});

async function main() {
  if (positionals.length !== 1 || !/^\d+$/.test(values.offset)) throw new Error(usage);
  const file = path.resolve(positionals[0]);
  const handle = await open(file, "r");
  let source;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("Expected a regular file of at most 4 MiB.");
    source = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }

  process.stdout.write(outlineSource(file, source, values.query, Number(values.offset)));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
