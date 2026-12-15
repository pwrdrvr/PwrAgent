import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["worker disconnected", "failed", "owner killed"])("closes the renderer fixture listener when verification is %s", async (outcome) => {
  const root = mkdtempSync(join(tmpdir(), "pwragent-vite-owner-"));
  const configFile = join(root, "vite.config.mjs");
  writeFileSync(join(root, "index.html"), "<h1>Disposable renderer fixture</h1>");
  writeFileSync(configFile, `
    export default {
      root: ${JSON.stringify(root)},
      server: { watch: { ignoreInitial: true } },
      plugins: [{
        name: "assert-no-fixture-watcher",
        configureServer(server) {
          if (server.config.server.watch !== null) throw new Error("fixture watcher is enabled");
        },
      }],
    };
  `);
  const entry = new URL("./with-renderer-fixture.mjs", import.meta.url);
  const verifier = `
    import { withRendererFixture } from ${JSON.stringify(entry.href)};

    await withRendererFixture(${JSON.stringify(configFile)}, async (url) => {
      await new Promise(resolve => {
        const finish = () => {
          process.off("message", finish);
          process.off("disconnect", finish);
          resolve();
        };
        if (!process.connected) return resolve();
        process.once("message", finish);
        process.once("disconnect", finish);
        process.send(url, (error) => { if (error) finish(); });
      });
      if (${JSON.stringify(outcome)} === "failed") throw new Error("verification failed");
    }).catch((error) => {
      if (error.message !== "verification failed") throw error;
      process.exitCode = 23;
    });
  `;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", verifier], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  // A parent-initiated IPC disconnect can suppress Node's child close event.
  const exited = once(owner, "exit");
  try {
    const [url] = await once(owner, "message", { signal: AbortSignal.timeout(3500) });
    expect(await (await fetch(url)).text()).toContain("Disposable renderer fixture");
    if (outcome === "owner killed") owner.kill("SIGKILL");
    else if (outcome === "worker disconnected") owner.disconnect();
    else owner.send("complete");
    await expect(exited).resolves.toEqual(
      outcome === "owner killed" ? [null, "SIGKILL"] : [outcome === "failed" ? 23 : 0, null],
    );
    await expect(fetch(url)).rejects.toThrow("fetch failed");
  } finally {
    owner.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});
