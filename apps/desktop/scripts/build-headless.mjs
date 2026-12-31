import { build } from "esbuild";
import { createRequire } from "node:module";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { headlessOutputManifest } from "./headless-output-manifest.mjs";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(desktop, "package.json"));
export const headlessEntries = {
  index: "src/main/headless/index.ts",
  "script-executor": "src/main/scripts/script-executor.ts",
  "file-outline-worker": "src/main/file-outline/file-outline-worker.ts",
  "project-search-worker": "src/main/project-search/project-search-worker.ts",
  "automation-savings-worker": "src/main/storage/automation-savings-worker.ts",
  "storage-maintenance-worker": "src/main/state/storage-maintenance-worker.ts",
  "claude-session-reader-worker": "src/main/claude/claude-session-reader-worker.ts",
  "mcp-connection-bridge": "src/main/mcp-connections/mcp-connection-bridge-entry.ts",
  "token-miser-hook": "src/main/token-miser/token-miser-hook-entry.ts",
  // Loaded by the Outpost daemon's sandbox preflight before the owner starts.
  "outpost-codex-sandbox": "src/main/headless/outpost-codex-sandbox.ts",
};

export async function buildHeadless({ outputDirectory = path.join(desktop, "out/headless"), plugins = [], portable = false, sourcemap = "external", logLevel = "info" } = {}) {
  const outdir = outputDirectory;
  const result = await build({
    metafile: true,
    entryPoints: Object.fromEntries(Object.entries(headlessEntries).map(([name, entry]) => [name, path.join(desktop, entry)])),
    // Portable entries and shared/lazy chunks are native ESM at their public
    // .js paths. Checkout fixtures retain their established CJS graph.
    outdir, bundle: true, platform: "node", target: "node24", format: portable ? "esm" : "cjs", splitting: portable,
    sourcemap, logLevel,
    define: { "process.env.NODE_ENV": '"production"', "import.meta.url": "__pwragentModuleUrl", "import.meta.dirname": "__dirname" },
    // Bundled CommonJS dependencies still need a require relative to their
    // installed chunk, including native modules. All chunks stay beside the
    // runtime manifest and worker entries so existing asset paths keep working.
    banner: { js: portable
      ? 'import { createRequire as __pwragentCreateRequire } from "node:module"; import { fileURLToPath as __pwragentFileURLToPath } from "node:url"; import { dirname as __pwragentDirname } from "node:path"; const require = __pwragentCreateRequire(import.meta.url); const __filename = __pwragentFileURLToPath(import.meta.url); const __dirname = __pwragentDirname(__filename); const __pwragentModuleUrl = import.meta.url;'
      : 'const __pwragentModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [...plugins, { name: "headless-host-dependencies", setup(builder) {
      builder.onResolve({ filter: /^electron(?:\/|$)/ }, () => { throw new Error("The headless runtime cannot import Electron."); });
      // The UMD entry loads ./impl modules through a factory-supplied require.
      // Bundle the package's ESM entry so its scanner imports resolve at build time.
      builder.onResolve({ filter: /^jsonc-parser$/ }, (args) => ({
        path: require.resolve("jsonc-parser/lib/esm/main.js", { paths: [args.resolveDir] }),
      }));
      builder.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === "entry-point" || path.isAbsolute(args.path) || path.win32.isAbsolute(args.path)
          || args.path.startsWith("node:") || args.path.startsWith("@pwragent/") || args.path.startsWith("@pwrdrvr/codex-app-server-protocol")) return;
        if (portable) {
          if (["better-sqlite3", "node-pty", "@napi-rs/canvas", "pdfjs-dist", "electron-log/node", "electron-log/node.js"].some(name => args.path === name || args.path.startsWith(name + "/"))) return { path: args.path, external: true };
          return;
        }
        try {
          const resolved = require.resolve(args.path);
          return {
            path: args.kind === "dynamic-import" && path.isAbsolute(resolved) ? pathToFileURL(resolved).href : resolved,
            external: true,
          };
        } catch { return; }
      });
      builder.onResolve({ filter: /\?raw$/ }, (args) => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: "raw-data" }));
      builder.onLoad({ filter: /.*/, namespace: "raw-data" }, async (args) => ({ contents: await readFile(args.path, "utf8"), loader: "text" }));
    } }],
  });
  const info = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"));
  await mkdir(outdir, { recursive: true });
  if (portable) await writeFile(path.join(outdir, "chunks.json"), JSON.stringify(headlessOutputManifest(result.metafile, headlessEntries)) + "\n");
  await writeFile(path.join(outdir, "package.json"), JSON.stringify({ type: portable ? "module" : "commonjs" }) + "\n");
  await writeFile(path.join(outdir, "runtime.json"), JSON.stringify({ version: 1, appVersion: info.version, appRoot: portable ? ".." : path.relative(outdir, desktop), resources: portable ? "../resources" : path.relative(outdir, path.join(desktop, "resources")) }) + "\n");
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildHeadless();
