import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { threadProcessEnv } from "../child-process-env";
import { ThreadServers } from "../federation/thread-servers";

describe.skipIf(process.platform === "win32")("on this machine", () => {
  const children: ChildProcess[] = [];
  afterEach(() => { for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });

  async function serve(owner: { backend: string; threadId: string }): Promise<{ child: ChildProcess; port: number }> {
    const child = spawn(process.execPath, ["-e",
      "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setTimeout(()=>process.exit(),20000)"],
    { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...threadProcessEnv(owner) } });
    children.push(child);
    const [data] = await once(child.stdout!, "data") as [Buffer];
    return { child, port: Number(data.toString()) };
  }

  it("finds a real server through its environment and stops only that one", async () => {
    const mine = { backend: "codex" as const, threadId: `servers-${process.pid}` };
    const theirs = { backend: "claude" as const, threadId: `servers-${process.pid}` };
    const [first, second] = await Promise.all([serve(mine), serve(theirs)]);
    const servers = new ThreadServers();
    const [server, ...rest] = await servers.list(mine);
    expect([server?.port, rest]).toEqual([first.port, []]);
    expect(server!.command).toMatch(/node/iu);
    await servers.stop(mine, server!.serverId, first.port);
    expect(first.child.signalCode).toBe("SIGTERM");
    await expect(servers.list(mine)).resolves.toEqual([]);
    expect((await servers.list(theirs)).map(({ port }) => port)).toEqual([second.port]);
  });
});
