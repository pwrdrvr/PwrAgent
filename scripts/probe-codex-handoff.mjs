#!/usr/bin/env node
// The real CLI belongs to this compatibility driver, never a guarded test
// worker. The worker only gets a private connection to app-server's stdio.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const binary = process.argv[2];
if (!binary || !path.isAbsolute(binary)) throw new Error("Usage: node scripts/probe-codex-handoff.mjs /absolute/path/to/codex");
const root = fileURLToPath(new URL("../", import.meta.url));
const home = await mkdtemp(path.join(tmpdir(), "handoff-"));
const socketPath = path.join(home, "rpc");
let codex;
const server = createServer(socket => {
  server.close();
  // Plugin sync clones a repository into CODEX_HOME. Its git processes outlive
  // app-server and would still be writing while the cleanup below deletes home.
  codex = spawn(binary, ["app-server", "-c", "features.apps=false", "-c", "features.goals=false", "-c", "features.multi_agent=false", "-c", "features.plugins=false"], {
    cwd: home,
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "inherit"],
  });
  socket.pipe(codex.stdin);
  codex.stdout.pipe(socket);
  codex.on("error", error => { console.error(error.message); socket.destroy(); });
  codex.stdin.on("error", () => socket.destroy());
  socket.on("error", () => socket.destroy());
});
try {
  server.listen(socketPath);
  await once(server, "listening");
  const worker = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "scripts/codex-handoff/vitest.config.mts", "--maxWorkers=1"], {
    cwd: root, stdio: "inherit", timeout: 90_000,
    env: { HOME: home, PATH: process.env.PATH, HANDOFF_PROBE_HOME: home, TMPDIR: home },
  });
  const [code] = await once(worker, "exit");
  process.exitCode = code ?? 1;
} finally {
  server.close();
  if (codex?.pid && codex.exitCode === null && codex.signalCode === null) {
    codex.kill();
    await once(codex, "exit");
  }
  await rm(home, { recursive: true, force: true });
}
