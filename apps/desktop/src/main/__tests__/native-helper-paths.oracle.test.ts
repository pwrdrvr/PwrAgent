import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { expect, it, onTestFinished } from "vitest";

it("selects the native helper from the build output in development and resources when packaged", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-helper-layout-")));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.resolve(import.meta.dirname, "..");
  const cjsBundle = await build({
    stdin: { contents: 'import { nativeRelayPath } from "./native-relay-path"; console.log(JSON.stringify(nativeRelayPath()));', resolveDir: main, loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", logLevel: "silent",
    define: { "import.meta.url": "__pwragentModuleUrl" },
    banner: { js: 'const __pwragentModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
  });
  const esmBundle = await build({
    stdin: { contents: 'import { nativeRelayPath } from "./native-relay-path"; console.log(JSON.stringify(nativeRelayPath()));', resolveDir: main, loader: "ts" },
    bundle: true, write: false, platform: "node", format: "esm", logLevel: "silent",
  });
  const filename = `mcp-ipc-relay${process.platform === "win32" ? ".exe" : ""}`;
  for (const host of ["node", "electron"] as const) {
    for (const packaged of [false, true]) {
      for (const inChunks of [false, true]) {
        const format = host === "electron" ? "esm" : "cjs";
        const app = path.join(root, "node_modules", `${host}-${packaged ? "packaged" : "development"}-${inChunks ? "chunked" : "entry"}`);
        const out = path.join(app, "out", host === "node" ? "headless" : "main");
        const resources = path.join(app, "resources");
        const targetDir = inChunks ? path.join(out, "chunks") : out;
        fs.mkdirSync(targetDir, { recursive: true });
        if (!packaged) {
          fs.mkdirSync(path.join(app, "src/main"), { recursive: true });
          fs.writeFileSync(path.join(app, "src/main/index.ts"), "");
        }
        if (host === "node") {
          fs.writeFileSync(path.join(out, "runtime.json"), JSON.stringify({ version: 1, appVersion: "1.0.0", appRoot: "../..", resources: "../../resources" }));
        }
        const program = path.join(
          targetDir,
          inChunks ? `backend-registry-chunk.${format === "esm" ? "mjs" : "cjs"}` : `consumer.${format === "esm" ? "mjs" : "cjs"}`,
        );
        fs.writeFileSync(program, (format === "esm" ? esmBundle : cjsBundle).outputFiles[0]!.text);
        const expected = packaged
          ? path.join(resources, "mcp-ipc-relay", filename)
          : path.join(app, "build/mcp-ipc-relay", `${process.platform}-${process.arch}`, filename);
        const bootstrap = host === "electron"
          ? `process.resourcesPath = ${JSON.stringify(resources)}; process.defaultApp = ${!packaged};`
          : "";
        const evalScript = format === "esm"
          ? `${bootstrap} await import(${JSON.stringify(pathToFileURL(program).href)});`
          : `${bootstrap} require(${JSON.stringify(program)});`;
        const output = execFileSync(
          process.execPath,
          format === "esm" ? ["--input-type=module", "-e", evalScript] : ["-e", evalScript],
          { encoding: "utf8" },
        );
        expect(JSON.parse(output), `${host}, packaged=${packaged}, inChunks=${inChunks}`).toBe(expected);
      }
    }
  }

  // Packaged Electron runAsNode helpers do not receive process.resourcesPath
  // and may still execute from a code-split chunk under app.asar/out/main/chunks.
  for (const inChunks of [false, true]) {
    const resources = path.join(root, `electron-runasnode-${inChunks ? "chunked" : "entry"}`, "Resources");
    const targetDir = path.join(resources, "app.asar", "out", "main", ...(inChunks ? ["chunks"] : []));
    fs.mkdirSync(targetDir, { recursive: true });
    const program = path.join(targetDir, "helper.mjs");
    fs.writeFileSync(program, esmBundle.outputFiles[0]!.text);
    const output = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(program).href)});`],
      { encoding: "utf8" },
    );
    expect(JSON.parse(output), `electron runAsNode, inChunks=${inChunks}`).toBe(
      path.join(resources, "mcp-ipc-relay", filename),
    );
  }
});
