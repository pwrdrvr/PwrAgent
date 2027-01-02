// Opt-in network check. Run outside Vitest, with a disposable profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { requestEmbeddingHttp } from "../src/main/embeddings/embedding-http";
import { managedEmbeddingDirectory, readManagedEmbeddingArtifacts } from "../src/main/embeddings/managed-embedding-artifacts";
import { managedEmbeddingRuntime } from "../src/main/embeddings/managed-embedding-manifest";
import { createManagedEmbeddingOwner } from "../src/main/embeddings/managed-embedding-owner";
import { startManagedEmbeddingProcess } from "../src/main/embeddings/managed-embedding-process";
import { provisionManagedEmbeddings } from "../src/main/embeddings/provision-managed-embeddings";

async function smoke() {
  if (!process.argv.includes("--confirm-download")) throw new Error("Pass --confirm-download to fetch the pinned runtime and model.");
  const runtime = managedEmbeddingRuntime();
  console.log(process.platform, process.arch, runtime.name, runtime.acceleration);
  const root = await mkdtemp(join(tmpdir(), "managed embeddings "));
  const profile = join(root, "profiles", "smoke");
  const directory = managedEmbeddingDirectory(profile);
  const signal = AbortSignal.timeout(180_000);
  const owner = createManagedEmbeddingOwner({
    readSelection: () => ({ provider: "local", managedLocal: true }),
    enableSelection: async () => assert.fail("Unexpected settings change"),
    install: async () => assert.fail("Unexpected automatic download"),
    findInstalled: (abort) => readManagedEmbeddingArtifacts(directory, abort),
    start: startManagedEmbeddingProcess,
  });
  try {
    const cli = process.argv.includes("--outpost");
    const configPath = join(profile, "config.toml");
    const manual = '[models.embeddings]\nprovider = "local"\nendpoint = "http://127.0.0.1:8080/v1"\nmodel = "manual"\n';
    await mkdir(profile, { recursive: true });
    await writeFile(configPath, manual);
    const verified = cli
      ? JSON.parse(execFileSync(process.execPath, [
        resolve("../../packages/pwragent/bin/pwragent.js"), "embeddings-install", "--profile", "smoke", "--confirm-download",
      ], { encoding: "utf8", env: { ...process.env, PWRAGENT_HOME: root }, timeout: 180_000 })).verified
      : await provisionManagedEmbeddings(profile, signal);
    assert.equal(await readFile(configPath, "utf8"), manual);
    assert.equal(verified.dimensions, 384);
    console.log("Verified install, authenticated 384-dimensional probe and child shutdown");
    owner.reconcile();
    while (owner.status().phase === "starting") await delay(50, undefined, { signal });
    const connection = owner.connection();
    assert.ok(connection, owner.status().error);
    const url = connection.endpoint + "/embeddings";
    const response = await fetch(url, {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: verified.model, input: ["unauthorized"] }),
    });
    assert.ok([401, 403].includes(response.status));
    await response.body?.cancel();
    await owner.dispose();
    assert.ok(connection.closed.aborted);
    assert.equal(owner.connection(), undefined);
    await assert.rejects(requestEmbeddingHttp(new URL(url), {}, "{}", AbortSignal.timeout(2_000)), {
      code: "ECONNREFUSED",
    });
    console.log("Verified offline restore, anonymous rejection and closed listener");
  } finally {
    await owner.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

void smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
