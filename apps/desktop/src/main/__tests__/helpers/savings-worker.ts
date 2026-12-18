import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { vi } from "vitest";
import * as resources from "../../runtime-resources";

// Tests execute from source, without Electron or a prebuilt main directory.
export async function savingsWorker(tempDir: string) {
  const outfile = path.join(tempDir, "savings-worker.cjs");
  const sqlite = createRequire(import.meta.url).resolve("better-sqlite3");
  await build({
    entryPoints: [path.resolve(import.meta.dirname, "../../storage/automation-savings-worker.ts")],
    platform: "node", format: "cjs", bundle: true, outfile,
    plugins: [{
      name: "native-sqlite",
      setup(builder) {
        builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: sqlite, external: true }));
      },
    }],
  });
  // Dreaming also starts the script executor. Only redirect the savings worker.
  const resolveEntry = resources.resolveMainEntryPath;
  return vi.spyOn(resources, "resolveMainEntryPath").mockImplementation((name, directory) =>
    name === "automation-savings-worker.js" ? outfile : resolveEntry(name, directory));
}
