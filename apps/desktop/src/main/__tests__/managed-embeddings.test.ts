import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import { createManagedEmbeddingOwner } from "../embeddings/managed-embedding-owner";
import { createEmbeddingRuntime } from "../embeddings/embedding-runtime";
import type { EmbeddingHttpRequest } from "../embeddings/embedding-http";
import { embeddingSpaceForSettings, resolveEmbeddingSettings } from "../embeddings/embedding-config";
import { installManagedEmbeddingArtifacts } from "../embeddings/managed-embedding-artifacts";
import { MANAGED_EMBEDDING_MODEL } from "../embeddings/managed-embedding-manifest";

const manual: EmbeddingSettings = {
  provider: "local", endpoint: "http://127.0.0.1:8080/v1", dimensions: 2, model: "manual",
};
const managed: EmbeddingSettings = { provider: "local", managedLocal: true };

function fixture(initial: EmbeddingSettings = { provider: "off" }) {
  let selection = initial;
  const files = { server: "/fixture/llama-server", model: "/fixture/model.gguf" };
  const child = new AbortController();
  const server = {
    endpoint: "http://127.0.0.1:5656/v1", authorization: "Bearer fixture", closed: child.signal,
    stop: vi.fn(async () => { child.abort(); }),
  };
  const marks: string[] = [];
  const download = Promise.withResolvers<typeof files>();
  const readiness = Promise.withResolvers<typeof server>();
  const enable = vi.fn(async () => { selection = managed; });
  const install = vi.fn(async (_signal: AbortSignal, progress: (bytes: number) => void) => {
    marks.push("install");
    progress(25);
    return await download.promise;
  });
  const findInstalled = vi.fn(async () => files);
  const start = vi.fn(async () => {
    marks.push("start");
    return await readiness.promise;
  });
  const owner = createManagedEmbeddingOwner({
    readSelection: () => selection, enableSelection: enable,
    install, findInstalled, start,
  });
  const select = (next: EmbeddingSettings) => {
    selection = next;
    owner.reconcile();
  };
  return { owner, enable, install, findInstalled, start, child, server, marks, files, download, readiness, select };
}

describe("managed local encoder lifecycle", () => {
  it.each([manual, managed, { provider: "off" }, { provider: "openai" }] as const)(
    "never installs or changes %j when an owner boots without files",
    async (selection) => {
      const f = fixture(selection);
      f.findInstalled.mockImplementationOnce(async () => { throw new Error("missing or corrupt"); });
      f.owner.reconcile();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.findInstalled).toHaveBeenCalledTimes(selection === managed ? 1 : 0);
      expect(f.install).not.toHaveBeenCalled();
      expect(f.enable).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.owner.connection()).toBeUndefined();
      await f.owner.dispose();
    },
  );

  it("publishes a connection only after verified startup and configuration activation", async () => {
    const f = fixture(manual);
    f.owner.enable();
    f.owner.enable();
    expect(f.owner.status()).toMatchObject({ selected: false, phase: "downloading", downloadedBytes: 25 });
    expect(f.install).toHaveBeenCalledOnce();
    expect(f.owner.connection()).toBeUndefined();

    f.download.resolve(f.files);
    await vi.waitFor(() => expect(f.owner.status().phase).toBe("starting"));
    expect(f.enable).not.toHaveBeenCalled();
    expect(f.owner.connection()).toBeUndefined();

    f.readiness.resolve(f.server);
    await vi.waitFor(() => expect(f.owner.status()).toMatchObject({ selected: true, phase: "ready" }));
    expect(f.owner.connection()).toBe(f.server);
    expect(f.enable).toHaveBeenCalledExactlyOnceWith(manual);
    f.child.abort();
    expect(f.owner.status().phase).toBe("failed");
    expect(f.owner.connection()).toBeUndefined();
    await f.owner.dispose();
  });

  it.each(["cancel", "provider switch", "shutdown"] as const)(
    "%s during startup prevents a late result from activating or owning the encoder",
    async (interruption) => {
      const f = fixture();
      f.owner.enable();
      f.download.resolve(f.files);
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
      let disposed: Promise<void> | undefined;
      if (interruption === "cancel") f.owner.cancel();
      else if (interruption === "provider switch") f.select(manual);
      else disposed = f.owner.dispose();

      f.readiness.resolve(f.server);
      await vi.waitFor(() => expect(f.server.stop).toHaveBeenCalledOnce());
      expect(f.owner.connection()).toBeUndefined();
      expect(f.enable).not.toHaveBeenCalled();
      await (disposed ?? f.owner.dispose());
    },
  );

  it("restarts a saved installation without downloading or rewriting settings", async () => {
    const f = fixture(managed);
    f.owner.reconcile();
    f.select({ ...managed, mcpAccess: "local" });
    f.readiness.resolve(f.server);
    await vi.waitFor(() => expect(f.owner.connection()).toBe(f.server));
    expect(f.findInstalled).toHaveBeenCalledOnce();
    expect(f.install).not.toHaveBeenCalled();
    expect(f.enable).not.toHaveBeenCalled();
    f.select(manual);
    expect(f.server.stop).toHaveBeenCalledOnce();
    expect(f.owner.connection()).toBeUndefined();
    await f.owner.dispose();
  });

  it("restarts the last saved selection when a deselected startup settles late", async () => {
    const f = fixture(managed);
    const replacement = { ...f.server, closed: new AbortController().signal, stop: vi.fn(async () => {}) };
    f.start.mockImplementationOnce(async () => f.readiness.promise).mockResolvedValue(replacement);
    try {
      f.owner.reconcile();
      await vi.waitFor(() => expect(f.start).toHaveBeenCalledOnce());
      f.select(manual);
      f.select(managed);
      f.readiness.resolve(f.server);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.server.stop).toHaveBeenCalledOnce();
      expect(f.owner.connection()).toBe(replacement);
      expect(f.install).not.toHaveBeenCalled();
    } finally {
      await f.owner.dispose();
    }
  });

  it("restores a newly saved managed selection after setup failed with a manual selection", async () => {
    const f = fixture(manual);
    try {
      f.owner.reconcile();
      f.owner.enable();
      f.download.reject(new Error("interrupted"));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.owner.status().phase).toBe("failed");
      f.select(managed);
      f.readiness.resolve(f.server);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.owner.connection()).toBe(f.server);
      expect(f.install).toHaveBeenCalledOnce();
    } finally {
      await f.owner.dispose();
    }
  });

  it("does not undo cancellation when unrelated settings notify the same saved selection", async () => {
    const f = fixture(managed);
    try {
      f.owner.reconcile();
      f.owner.cancel();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.owner.status().phase).toBe("idle");
      f.owner.reconcile();
      expect(f.findInstalled).toHaveBeenCalledOnce();
      expect(f.owner.status().phase).toBe("idle");
    } finally {
      f.readiness.resolve(f.server);
      await f.owner.dispose();
    }
  });

  it("leaves an existing manual provider selected if installation fails", async () => {
    const f = fixture(manual);
    f.owner.enable();
    f.download.reject(new Error("fixture checksum mismatch"));
    await vi.waitFor(() => expect(f.owner.status()).toMatchObject({ phase: "failed", selected: false }));
    expect(f.enable).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    await f.owner.dispose();
  });
});

describe("managed embedding provider isolation", () => {
  it("uses the authenticated live endpoint without including its port or key in the space", async () => {
    const request = vi.fn<EmbeddingHttpRequest>(async () => {
      throw new Error("fixture transport ended");
    });
    const close = new AbortController();
    let connection = { endpoint: "http://127.0.0.1:9021/v1", authorization: "Bearer first", closed: close.signal };
    let selection = managed;
    const runtime = createEmbeddingRuntime({
      readSettings: () => selection, readKeyRecords: () => [], keyPresent: () => false,
      resolveKey: async () => undefined, recordAuthError: vi.fn(),
      managedConnection: () => connection, request,
    });
    const space = runtime.embeddings.describe()!;
    expect(space.provider).toBe("local");
    expect(runtime.mcp.describe()).toBeNull();
    const call = { expectedSpaceId: space.id, purpose: "query" as const, inputs: ["fixture"] };
    await expect(runtime.embeddings.embed(call)).rejects.toBeDefined();
    expect(request.mock.calls[0]?.slice(0, 2)).toEqual([
      new URL("http://127.0.0.1:9021/v1/embeddings"),
      expect.objectContaining({ Authorization: "Bearer first" }),
    ]);
    close.abort();
    expect(runtime.embeddings.describe()).toBeNull();
    connection = { endpoint: "http://127.0.0.1:9099/v1", authorization: "Bearer second", closed: new AbortController().signal };
    expect(runtime.embeddings.describe()).toEqual(space);
    selection = { ...managed, mcpAccess: "local" };
    expect(runtime.mcp.describe()).toEqual(space);
    const normalized = resolveEmbeddingSettings(managed)!;
    expect(embeddingSpaceForSettings({ ...normalized, queryPrefix: "different" }).id).not.toBe(space.id);
    expect(embeddingSpaceForSettings({ ...normalized, configVersion: "new-weights" }).id).not.toBe(space.id);
    expect(embeddingSpaceForSettings(resolveEmbeddingSettings(manual)!).id).not.toBe(space.id);
  });
});

describe("managed embedding artifact publication", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["unexpected redirect", "wrong length", "cancelled stream"] as const)(
    "cleans staging and leaves the installation unpublished after an %s",
    async (failure) => {
      const root = await mkdtemp(join(tmpdir(), "pwr-managed-embedding-"));
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const request = vi.fn(async () => {
        if (failure === "unexpected redirect") {
          return new Response(null, { status: 302, headers: { location: "https://unapproved.example/model" } });
        }
        if (failure === "wrong length") return new Response("wrong", { headers: { "content-length": "5" } });
        return new Response(new ReadableStream<Uint8Array>({
          pull() { started.resolve(); },
        }), { headers: { "content-length": String(MANAGED_EMBEDDING_MODEL.bytes) } });
      });
      vi.stubGlobal("fetch", request);
      try {
        const installing = installManagedEmbeddingArtifacts(join(root, "pinned"), controller.signal, vi.fn());
        const failureObserved = expect(installing).rejects.toBeInstanceOf(Error);
        if (failure === "cancelled stream") {
          await started.promise;
          controller.abort();
        }
        await failureObserved;
        expect(request).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledWith(new URL(MANAGED_EMBEDDING_MODEL.url), expect.objectContaining({ redirect: "manual" }));
        expect(await readdir(root)).toEqual([]);
      } finally {
        controller.abort();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
