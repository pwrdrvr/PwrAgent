import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["completed", "failed", "owner killed"])("closes the renderer fixture listener when verification is %s", async (outcome) => {
  const root = mkdtempSync(join(tmpdir(), "pwragent-vite-owner-"));
  const configFile = join(root, "vite.config.mjs");
  writeFileSync(join(root, "index.html"), "<h1>Disposable renderer fixture</h1>");
  writeFileSync(configFile, `export default { root: ${JSON.stringify(root)} };`);
  const entry = new URL("./with-renderer-fixture.mjs", import.meta.url);
  const verifier = `
    import { once } from "node:events";
    import { withRendererFixture } from ${JSON.stringify(entry.href)};

    await withRendererFixture(${JSON.stringify(configFile)}, async (url) => {
      const complete = once(process, "message");
      process.send(url);
      await complete;
      if (${JSON.stringify(outcome)} === "failed") throw new Error("verification failed");
    }).catch((error) => {
      if (error.message !== "verification failed") throw error;
      process.exitCode = 23;
    });
  `;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", verifier], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(owner, "close");
  try {
    const [url] = await once(owner, "message", { signal: AbortSignal.timeout(3500) });
    expect(await (await fetch(url)).text()).toContain("Disposable renderer fixture");
    if (outcome === "owner killed") owner.kill("SIGKILL");
    else owner.send("complete");
    await expect(closed).resolves.toEqual(
      outcome === "owner killed" ? [null, "SIGKILL"] : [outcome === "failed" ? 23 : 0, null],
    );
    await expect(fetch(url)).rejects.toThrow("fetch failed");
  } finally {
    owner.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});
