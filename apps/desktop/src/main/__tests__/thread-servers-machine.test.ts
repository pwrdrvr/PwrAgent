import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_CLI_ENV, threadProcessEnv } from "../child-process-env";
import { ThreadServers } from "../federation/thread-servers";
import { isProcessIdAlive } from "../process-tree";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { resolveWindowsBashShell } from "../windows-shell";

const windows = process.platform === "win32";

describe("on this machine", () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  // Another test's servers never share these threads.
  const thread = (backend: "codex" | "claude", name: string) => ({ backend, threadId: `servers-${name}-${process.pid}` });

  /** A real server. `inBackground` leaves it running after the shell that started it. */
  async function serve(env: Record<string, string>, inBackground = false): Promise<{ pid: number; port: number; child: number }> {
    const directory = await mkdtemp(path.join(tmpdir(), "thread-servers-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    await writeFile(path.join(directory, "server.cjs"), `
      const server = require("net").createServer().listen(0, "127.0.0.1", () => {
        const child = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore", windowsHide: true });
        require("fs").writeFileSync("ready.tmp", JSON.stringify({ pid: process.pid, port: server.address().port, child: child.pid }));
        require("fs").renameSync("ready.tmp", "ready");
      });
      setTimeout(() => process.exit(), 20000);`);
    const [file, args] = inBackground
      ? [windows ? resolveWindowsBashShell() : "/bin/bash", ["-c", "\"$SERVER_NODE\" server.cjs > /dev/null 2>&1 &"]]
      : [process.execPath, ["server.cjs"]];
    const child: ChildProcess = spawn(file, args, {
      cwd: directory, detached: !windows, stdio: "ignore", windowsHide: true,
      env: { ...process.env, SERVER_NODE: process.execPath, ...env },
    });
    if (inBackground) await new Promise((resolve) => { child.once("close", resolve); });
    const ready = await vi.waitFor(async () =>
      JSON.parse(await readFile(path.join(directory, "ready"), "utf8")) as { pid: number; port: number; child: number }, { timeout: 4000 });
    for (const pid of [ready.pid, ready.child]) cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* It has exited. */ } });
    return ready;
  }

  /** A server whose two workers inherit its listening socket, as a reloading or pre-forking one's do. */
  async function serveWithWorkers(env: Record<string, string>, endsWorkers: boolean): Promise<{ pid: number; port: number; workers: number[] }> {
    const directory = await mkdtemp(path.join(tmpdir(), "thread-servers-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    await writeFile(path.join(directory, "server.cjs"), `
      const { spawn } = require("child_process");
      const server = require("net").createServer().listen(0, "127.0.0.1", () => {
        const fd = server._handle.fd;
        const workers = [0, 1].map(() => spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "ignore", "ignore", fd] }));
        if (${endsWorkers}) process.on("SIGTERM", () => { for (const worker of workers) worker.kill(); process.exit(); });
        require("fs").writeFileSync("ready.tmp", JSON.stringify({ pid: process.pid, port: server.address().port, workers: workers.map(({ pid }) => pid) }));
        require("fs").renameSync("ready.tmp", "ready");
      });
      setTimeout(() => process.exit(), 20000);`);
    spawn(process.execPath, ["server.cjs"], { cwd: directory, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
    const ready = await vi.waitFor(async () =>
      JSON.parse(await readFile(path.join(directory, "ready"), "utf8")) as { pid: number; port: number; workers: number[] }, { timeout: 4000 });
    for (const pid of [ready.pid, ...ready.workers]) cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* It has exited. */ } });
    return ready;
  }

  it("finds a real server through its environment and stops only that one", async () => {
    const mine = thread("codex", "stop"), theirs = thread("claude", "stop");
    const [first, second] = await Promise.all([serve(threadProcessEnv(mine)), serve(threadProcessEnv(theirs))]);
    const servers = new ThreadServers();
    const [server, ...rest] = await servers.list(mine);
    expect([server?.port, rest]).toEqual([first.port, []]);
    expect(server!.command).toMatch(/node/iu);
    await servers.stop(mine, server!.serverId, first.port);
    expect([isProcessIdAlive(first.pid), isProcessIdAlive(second.pid)]).toEqual([false, true]);
    await expect(servers.list(mine)).resolves.toEqual([]);
    expect((await servers.list(theirs)).map(({ port }) => port)).toEqual([second.port]);
  });

  it.skipIf(windows).each([
    ["that ends its workers itself", true], ["that exits and leaves its workers", false],
  ])("lists a server once, and frees its port, for one %s", async (_name, endsWorkers) => {
    const owner = thread("codex", `workers-${endsWorkers}`);
    const { pid, port, workers } = await serveWithWorkers(threadProcessEnv(owner), endsWorkers);
    const servers = new ThreadServers();
    const listed = await servers.list(owner);
    expect(listed.map((server) => [server.serverId.split(":")[0], server.port])).toEqual([[String(pid), port]]);
    await servers.stop(owner, listed[0]!.serverId, port);
    // Stop has said it worked, so nothing may still hold the port.
    expect(workers.filter(isProcessIdAlive)).toEqual([]);
    await expect(servers.list(owner)).resolves.toEqual([]);
  });

  it("finds a server whose shell has exited", async () => {
    const owner = thread("codex", "background");
    const { port } = await serve(threadProcessEnv(owner), true);
    expect((await new ThreadServers().list(owner)).map((server) => server.port)).toEqual([port]);
  });

  it.runIf(windows)("ends a process by the time it started, with what it started", async () => {
    const owner = thread("codex", "end");
    const { pid, child } = await serve(threadProcessEnv(owner));
    const end = (started: string) => spawnSync(windowsJobLauncherPath()!, ["--end-process", String(pid), started], { encoding: "utf8", windowsHide: true });
    expect([end("1").status, isProcessIdAlive(pid), isProcessIdAlive(child)]).toEqual([0, true, true]);
    const [server] = await new ThreadServers().list(owner);
    const started = server!.serverId.split(":")[1]!;
    expect(end(started).status).toBe(0);
    // Windows leaves a child running when its parent ends, and that child can hold the port.
    await vi.waitFor(() => { expect([isProcessIdAlive(pid), isProcessIdAlive(child)]).toEqual([false, false]); }, { timeout: 4000 });
    // Ending one that has exited is not an error.
    expect(end(started)).toMatchObject({ status: 0, stderr: "" });
  });

  it.runIf(windows)("lists what Claude ran, and neither Claude nor its MCP servers", async () => {
    const owner = thread("claude", "agent");
    const cli = { ...threadProcessEnv(owner), [AGENT_CLI_ENV]: "claude", CLAUDE_CODE_CHILD_SESSION: "" };
    const [command] = await Promise.all([serve({ ...cli, CLAUDE_CODE_CHILD_SESSION: "1" }), serve(cli)]);
    expect((await new ThreadServers().list(owner)).map((server) => server.port)).toEqual([command.port]);
  });
});
