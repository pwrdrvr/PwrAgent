import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("local renderer layout serves its fixture while port 5591 is occupied", async () => {
  const blocker = createServer((_request, response) => response.writeHead(503).end());
  blocker.listen(5591, "127.0.0.1");
  await once(blocker, "listening");

  try {
    const playwright = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
    const run = spawn(process.execPath, [playwright, "test", "-c", "playwright.config.ts", "web-server.spec.ts"], {
      cwd: import.meta.dirname,
      env: { ...process.env, CI: "" },
      stdio: "inherit",
    });
    const [code, signal] = await once(run, "exit");
    assert.equal(code, 0, `Playwright stopped with ${signal ?? `exit code ${code}`}`);
  } finally {
    blocker.close();
    await once(blocker, "close");
  }
});
