import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create as createTar } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installManagedEmbeddingArtifacts, readManagedEmbeddingArtifacts } from "../embeddings/managed-embedding-artifacts";
import { MANAGED_EMBEDDING_MODEL, managedEmbeddingRuntime } from "../embeddings/managed-embedding-manifest";

vi.mock("../embeddings/managed-embedding-manifest", () => {
  const runtime = { name: "runtime.tar.gz", archiveRoot: "runtime", executable: "llama-server", url: "https://github.com/fixture" };
  return {
    MANAGED_EMBEDDING_MODEL: { name: "model.gguf", url: "https://huggingface.co/fixture" },
    managedEmbeddingRuntime: () => runtime,
  };
});

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// The managed POSIX installer invokes /usr/bin/tar and requires POSIX execute bits.
describe.skipIf(process.platform === "win32")("pinned runtime installation", () => {
  let root: string;
  afterEach(async () => {
    vi.unstubAllGlobals();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function fixture() {
    root = await mkdtemp(join(tmpdir(), "embedding-install-"));
    const directory = join(root, "installed");
    const server = "synthetic runtime";
    const model = "synthetic model";
    await mkdir(join(root, "runtime"));
    await writeFile(join(root, "runtime", "llama-server"), server, { mode: 0o755 });
    await createTar({ file: join(root, "fixture.tar.gz"), gzip: true, cwd: root, portable: true }, ["runtime"]);
    const archive = await readFile(join(root, "fixture.tar.gz"));
    Object.assign(MANAGED_EMBEDDING_MODEL, { bytes: model.length, sha256: hash(model) });
    Object.assign(managedEmbeddingRuntime(), {
      extractedBytes: server.length, bytes: archive.length, sha256: hash(archive),
      extractedSha256: hash(JSON.stringify([["llama-server", "file", hash(server)]])),
    });
    const request = vi.fn(async (url: URL) => new Response(url.hostname === "github.com" ? new Uint8Array(archive) : model));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    const install = () => installManagedEmbeddingArtifacts(directory, signal, () => {});
    const read = () => readManagedEmbeddingArtifacts(directory, signal);
    return { root, directory, install, read, request, model, server };
  }

  it("publishes both verified artifacts, reuses them and rejects tampering on disk", async () => {
    const f = await fixture();
    const installed = await f.install();
    expect(await readdir(f.directory)).toEqual(["model.gguf", "runtime"]);
    expect(await f.read()).toEqual(installed);
    expect(await f.install()).toEqual(installed);
    expect(f.request).toHaveBeenCalledTimes(2);
    await writeFile(installed.model, "x".repeat(f.model.length));
    expect(await f.read()).toBeUndefined();
    await writeFile(installed.model, f.model);
    await writeFile(installed.server, "x".repeat(f.server.length));
    expect(await f.read()).toBeUndefined();
    expect(await f.install()).toEqual(installed);
    expect(await readFile(installed.server, "utf8")).toBe(f.server);
    expect(f.request).toHaveBeenCalledTimes(4);
  });

  it.each(["model", "archive", "inventory"])("rejects a mismatched %s pin before publishing", async stage => {
    const f = await fixture();
    if (stage === "model") f.request.mockResolvedValueOnce(new Response("x".repeat(f.model.length)));
    else if (stage === "archive") Object.assign(managedEmbeddingRuntime(), { sha256: hash("other") });
    else Object.assign(managedEmbeddingRuntime(), { extractedSha256: hash("other") });
    await expect(f.install()).rejects.toThrow(stage === "inventory" ? /extracted/ : /checksum/);
    expect(await readdir(root)).toEqual(["fixture.tar.gz", "runtime"]);
  });
});
