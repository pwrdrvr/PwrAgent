import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { startManagedEmbeddingProcess } from "../embeddings/managed-embedding-process";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), request: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: mocks.spawn,
}));
vi.mock("../embeddings/embedding-http", async importOriginal => ({
  ...await importOriginal<typeof import("../embeddings/embedding-http")>(), requestEmbeddingHttp: mocks.request,
}));

function launch(status = 401, vector: unknown[] = Array(384).fill(1)) {
  const child = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  child.kill.mockImplementation(() => {
    child.stderr.end();
    queueMicrotask(() => child.emit("close"));
    return true;
  });
  const abort = new AbortController();
  mocks.spawn.mockReset().mockReturnValue(child);
  mocks.request.mockReset().mockImplementation(async (_url: URL, headers: Record<string, string>) => {
    const payload = { data: [{ index: 0, embedding: vector }] };
    return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
      statusCode: headers.Authorization ? 200 : status,
    });
  });
  const ready = startManagedEmbeddingProcess({ model: "/model", server: "/runtime" }, abort.signal);
  child.stderr.write("listening on http://0.0.0.0:5000\nlistening on http://127.0.0.1:70000\n");
  const announce = () => {
    child.stderr.write("main: listening on http://127.0.");
    child.stderr.write("0.1:45321\n");
  };
  return { child, abort, ready, announce };
}

describe("managed embedding server boundary", () => {
  it("requires a private listener and an authenticated probe, then stops the child once", async () => {
    const f = launch();
    expect(mocks.request).not.toHaveBeenCalled();
    f.announce();
    const server = await f.ready;
    expect(server.endpoint).toBe("http://127.0.0.1:45321/v1");
    const [, args, options] = mocks.spawn.mock.calls[0]!;
    expect(args).toEqual(expect.arrayContaining(["--embedding", "--pooling", "cls", "127.0.0.1", "--port", "0"]));
    expect(args[args.indexOf("--n-gpu-layers") + 1]).toBe(process.platform === "darwin" ? "99" : "0");
    expect(options.windowsHide).toBe(true);
    expect(server.authorization).toBe("Bearer " + options.env.LLAMA_API_KEY);
    expect(mocks.request.mock.calls.map(([url, headers]) => [url.href, headers.Authorization])).toEqual([
      [server.endpoint + "/embeddings", undefined], [server.endpoint + "/embeddings", server.authorization],
    ]);
    await Promise.all([server.stop(), server.stop()]);
    expect(server.closed.aborted).toBe(true);
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it.each([
    { status: 200, name: "open listener", vector: Array(384).fill(1) },
    { status: 401, name: "wrong dimension", vector: [1] },
    { status: 403, name: "zero vector", vector: Array(384).fill(0) },
    { status: 401, name: "non-number", vector: [...Array(383).fill(1), null] },
  ])("tears down a server with $name", async ({ status, vector }) => {
    const f = launch(status, vector);
    f.announce();
    await expect(f.ready).rejects.toThrow(/could not start/);
    expect(mocks.request).toHaveBeenCalledTimes(status === 200 ? 1 : 2);
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("cancels before a valid port is announced without probing", async () => {
    const f = launch();
    f.abort.abort();
    await expect(f.ready).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });
});
