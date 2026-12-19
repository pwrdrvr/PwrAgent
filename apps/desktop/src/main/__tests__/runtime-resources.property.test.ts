import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import fc from "fast-check";
import { afterAll, expect, it } from "vitest";
import { readNodeRuntimeMetadata, resolveMainEntryPath, runtimeResourcesPath } from "../runtime-resources";
import { nativeRelayPath } from "../native-relay-path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "node-runtime-resources-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it("resolves both staged relays from the emitted desktop and Outpost layouts", async () => {
  const desktop = fs.realpathSync(root);
  const platform = process.platform + "-" + process.arch;
  const suffix = process.platform === "win32" ? ".exe" : "";
  const bundle = await build({
    entryPoints: [path.resolve(import.meta.dirname, "../native-relay-path.ts")],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const installed = path.join(desktop, "Resources");
  const runtime = path.join(desktop, "outpost/dist");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "runtime.json"), JSON.stringify({
    version: 1, appVersion: "1.0.0", appRoot: "..", resources: "../resources",
  }));
  for (const [caller, resourceRoot, target] of [
    ["out/main/index.mjs", path.join(desktop, "build"), platform],
    ["out/main/chunks/backend-registry-test.mjs", path.join(desktop, "build"), platform],
    ["out/headless/index.mjs", path.join(desktop, "build"), platform],
    ["Resources/app.asar/out/main/chunks/backend-registry-test.mjs", installed, ""],
    ["outpost/dist/chunk-test.mjs", path.join(desktop, "outpost/resources"), ""],
  ] as const) {
    const file = path.join(desktop, caller);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bundle.outputFiles[0]!.contents);
    const relay = createRequire(import.meta.url)(file) as typeof import("../native-relay-path");
    expect(relay.nativeStdioRelayPath(), caller).toBe(path.join(resourceRoot, "mcp-stdio-relay", target, "pwragent-mcp-stdio-relay" + suffix));
    expect(relay.nativeRelayPath(), caller).toBe(path.join(resourceRoot, "mcp-ipc-relay", target, "mcp-ipc-relay" + suffix));
  }
});

it("resolves versions, resources and packaged state from the same layout for each Node entry", () => {
  let id = 0;
  fc.assert(fc.property(
    fc.boolean(),
    fc.boolean(),
    fc.constantFrom("index", "claude-session-reader-worker", "storage-maintenance-worker", "mcp-connection-bridge", "token-miser-hook"),
    (packaged, inChunks, name) => {
      const app = path.join(root, `app-${id++}`);
      const out = path.join(app, "out/headless");
      const callerDir = inChunks ? path.join(out, "chunks") : out;
      fs.mkdirSync(callerDir, { recursive: true });
      if (!packaged) {
        fs.mkdirSync(path.join(app, "src/main"), { recursive: true });
        fs.writeFileSync(path.join(app, "src/main/index.ts"), "");
      }
      fs.writeFileSync(path.join(out, "runtime.json"), JSON.stringify({ version: 1, appVersion: "1.2.3", appRoot: "../..", resources: "../../resources" }));
      const url = pathToFileURL(path.join(callerDir, `${name}.js`)).href;
      expect(readNodeRuntimeMetadata(url)).toEqual({ version: "1.2.3", appRoot: app, resourcesPath: path.join(app, "resources"), isPackaged: packaged });
      expect(runtimeResourcesPath(url)).toBe(path.join(app, "resources"));
    },
  ));
});

it("resolves sibling main entry files from out/main even when the caller is code-split into out/main/chunks", () => {
  let layoutId = 0;
  fc.assert(fc.property(
    fc.boolean(),
    fc.constantFrom(
      "mcp-connection-bridge.js",
      "script-executor.js",
      "automation-savings-worker.js",
      "storage-maintenance-worker.js",
      "claude-session-reader-worker.js",
      "token-miser-hook.js",
    ),
    (inChunks, entryFileName) => {
      const outMain = path.join(root, `main-entry-${layoutId++}`, "out/main");
      const callerDir = inChunks ? path.join(outMain, "chunks") : outMain;
      fs.mkdirSync(callerDir, { recursive: true });
      const expected = path.join(outMain, entryFileName);
      fs.writeFileSync(expected, "");
      expect(resolveMainEntryPath(entryFileName, callerDir)).toBe(expected);
    },
  ));

  const gatewaySource = fs.readFileSync(
    path.resolve(import.meta.dirname, "../mcp-connections/mcp-connection-gateway-service.ts"),
    "utf8",
  );
  // A direct join(__dirname, "mcp-connection-bridge.js") breaks whenever
  // Rolldown emits McpConnectionGatewayService inside out/main/chunks/.
  expect(gatewaySource).not.toContain('join(__dirname, "mcp-connection-bridge.js")');
});

it("resolves the same native relay path whether the caller is at the entry directory or code-split into chunks", () => {
  const filename = process.platform === "win32" ? "mcp-ipc-relay.exe" : "mcp-ipc-relay";
  const relaySubpath = path.join("build/mcp-ipc-relay", `${process.platform}-${process.arch}`, filename);
  let layoutId = 0;

  fc.assert(fc.property(
    fc.constantFrom("main", "headless"),
    fc.boolean(),
    fc.constantFrom("index.js", "backend-registry-Chm0ihDj.js", "mcp-connection-bridge.js"),
    (target, inChunks, moduleFile) => {
      const app = path.join(root, `relay-${layoutId++}`);
      const out = path.join(app, "out", target);
      const callerDir = inChunks ? path.join(out, "chunks") : out;
      fs.mkdirSync(callerDir, { recursive: true });
      fs.mkdirSync(path.join(app, "src/main"), { recursive: true });
      fs.writeFileSync(path.join(app, "src/main/index.ts"), "");
      if (target === "headless") {
        fs.writeFileSync(
          path.join(out, "runtime.json"),
          JSON.stringify({ version: 1, appVersion: "1.2.3", appRoot: "../..", resources: "../../resources" }),
        );
      }
      const url = pathToFileURL(path.join(callerDir, moduleFile)).href;
      expect(nativeRelayPath(url)).toBe(path.join(app, relaySubpath));
    },
  ));

  // Regression example: Electron dev emits nativeRelayPath into out/main/chunks/backend-registry-*.js.
  const devApp = path.join(root, "electron-dev-chunked");
  const chunkUrl = pathToFileURL(path.join(devApp, "out/main/chunks/backend-registry-a868e95d.js")).href;
  expect(nativeRelayPath(chunkUrl)).toBe(path.join(devApp, relaySubpath));
});
