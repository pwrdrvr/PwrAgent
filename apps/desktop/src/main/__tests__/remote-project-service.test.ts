import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REMOTE_PROJECT_MANAGEMENT_CAPABILITY, type RemoteProjectRequest } from "@pwragent/shared/contracts/remote-projects";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES } from "@pwragent/federation/federation-backend-methods";
import {
  FederationRemoteBackendClient, registerFederationBackendHandlers, type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { RemoteProjectService } from "../federation/remote-project-service";
import { FEDERATION_COLLECTION_PAGE_BYTES } from "../federation/federation-collection-reads";
import { dstRunCount } from "./helpers/dst-kit";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, cp: vi.fn(fs.cp), realpath: vi.fn(fs.realpath), rm: vi.fn(fs.rm) };
});


let home: string;
let root: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwr-remote-projects-")));
  root = path.join(home, "workspace");
  await mkdir(root);
});
afterEach(async () => {
  vi.mocked(cp).mockReset();
  vi.mocked(realpath).mockReset();
  vi.mocked(rm).mockReset();
  await rm(home, { recursive: true, force: true });
});

const URL = "https://github.com/example/sample.git";
function cloneRequest(root: string, requestId = "request-1"): Extract<RemoteProjectRequest, { action: "clone" }> {
  return { action: "clone", root, url: URL, branch: "feature/blue", folderName: "sample", requestId };
}

function clientFor(service: RemoteProjectService, flags: { grant: boolean; contained: boolean; supports: boolean; register?: boolean }) {
  const router = new FederationRouter({
    localInstanceId: "owner",
    methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    peerRole: () => flags.contained ? "contained" : "full",
  });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
  });
  router.registerConnection({
    peerId: "viewer", capabilities: flags.supports ? [REMOTE_PROJECT_MANAGEMENT_CAPABILITY] : ["thread_navigation"],
    sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
  });
  registerFederationBackendHandlers({
    router, backend: {} as FederationBackendOperations,
    ...(flags.register === false ? {} : { remoteProjects: (source, action, input) => service.handle(source, action, input) }),
  });
  return {
    client: new FederationRemoteBackendClient(rpc),
    disconnect: () => {
      router.unregisterConnection("viewer");
      rpc.rejectAll(new Error("Viewer disconnected"));
    },
  };
}

it("requires both the protocol capability and owner grant for every remote project action", async () => {
  const allow = { grant: true, contained: false, supports: true };
  const requests: RemoteProjectRequest[] = [
    { action: "listRoots" }, { action: "browse", location: { root, segments: [] } },
    { action: "register", location: { root, segments: [] } }, cloneRequest(root),
    { action: "cancelClone", requestId: "unknown" },
  ];
  for (const grant of [false, true]) {
    for (const contained of [false, true]) {
      for (const supports of [false, true]) {
        const flags = { ...allow, grant, contained, supports };
        const register = vi.fn(async () => {});
        const clone = vi.fn(async () => {});
        const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => flags.grant, register, clone });
        const { client } = clientFor(service, flags);
        for (const request of requests) {
          if (grant && supports && !contained) {
            await expect(client.remoteProject(request)).resolves.toHaveProperty("action", request.action);
          } else {
            await expect(client.remoteProject(request)).rejects.toMatchObject({ code: "capability_denied" });
          }
        }
        expect(register).toHaveBeenCalledTimes(grant && supports && !contained ? 2 : 0);
      }
    }
  }
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register: async () => {} });
  await expect(clientFor(service, { ...allow, register: false }).client.remoteProject({ action: "listRoots" }))
    .rejects.toMatchObject({ code: "method_not_found" });
});

it.each([[1, 1], [8, 1], [32, 1], [32, 4], [32, 8]])(
  "validates only the selected root when browsing %i configured roots %i times", async (rootCount, visits) => {
    const others = await Promise.all(Array.from({ length: rootCount - 1 }, (_, index) =>
      mkdtemp(path.join(home, `other-${index}-`))));
    await mkdir(path.join(root, "docs"));
    const service = new RemoteProjectService({ roots: () => [...others, root], canManageProjects: () => true, register: vi.fn() });
    const { client } = clientFor(service, { grant: true, contained: false, supports: true });
    vi.mocked(realpath).mockClear();
    for (let visit = 0; visit < visits; visit++) {
      await expect(client.remoteProject({ action: "browse", location: { root, segments: ["docs"] } }))
        .resolves.toEqual({ action: "browse", folders: [], truncated: false });
    }
    expect(vi.mocked(realpath).mock.calls.length, "filesystem canonicalizations").toBe(visits * 2);
    expect(new Set(vi.mocked(realpath).mock.calls.map(([directory]) => directory))).toEqual(new Set([root, path.join(root, "docs")]));
  },
);

it.each(["listRoots", "browse"] as const)("discards an in-flight %s read when its grant is revoked", async (action) => {
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.mocked(realpath).mockImplementationOnce(async () => {
    reading.resolve();
    await resume.promise;
    return root;
  });
  let granted = true;
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => granted, register: vi.fn() });
  const { client } = clientFor(service, { grant: true, contained: false, supports: true });
  const request = action === "browse" ? { action, location: { root, segments: [] } } : { action };
  const refused = expect(client.remoteProject(request)).rejects.toMatchObject({ code: "capability_denied" });
  await reading.promise;
  granted = false;
  resume.resolve();
  await refused;
});

it("allows a real project folder and excludes symlinks, junctions, parents, and ungranted roots", async () => {
  await mkdir(path.join(root, "docs"));
  await symlink(home, path.join(root, "outside"), "junction");
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register });
  await expect(service.handle("viewer", "browse", { action: "browse", location: { root, segments: [] } }))
    .resolves.toEqual({ action: "browse", folders: ["docs"], truncated: false });
  for (const location of [{ root: home, segments: [] }, ...["..", "outside", "C:\\Windows", "file\0name", "LPT¹", "CON.txt", "\\\\server\\share"].map((name) => ({ root, segments: [name] }))]) {
    await expect(service.handle("viewer", "register", { action: "register", location })).rejects.toThrow(/allowed project root/);
  }
  expect(register).not.toHaveBeenCalled();
  const directoryPath = path.join(root, "docs").replaceAll("\\", "/");
  const project = { directoryKey: `directory:${directoryPath}`, directoryLabel: "docs", directoryPath };
  await expect(service.handle("viewer", "register", { action: "register", location: { root, segments: ["docs"] } }))
    .resolves.toEqual({ action: "register", project });
  expect(register).toHaveBeenCalledExactlyOnceWith(project);
});

it("caps scan results and still distinguishes a truly empty directory", async () => {
  await Promise.all(Array.from({ length: 105 }, (_, i) => mkdir(path.join(root, `folder-${i}`))));
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register: vi.fn() });
  const response = await service.handle("viewer", "browse", { action: "browse", location: { root, segments: [] } });
  expect(response).toMatchObject({ action: "browse", truncated: true });
  if (response.action !== "browse") throw new Error("Expected a folder listing");
  expect(response.folders).toHaveLength(100);
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(FEDERATION_COLLECTION_PAGE_BYTES);
  await expect(service.handle("viewer", "browse", { action: "browse", location: { root, segments: [] }, filter: "FOLDER-104" }))
    .resolves.toEqual({ action: "browse", folders: ["folder-104"], truncated: false });
  await expect(service.handle("viewer", "browse", { action: "browse", location: { root, segments: ["folder-0"] } }))
    .resolves.toEqual({ action: "browse", folders: [], truncated: false });
});

it("refuses a configured root replaced by a symlink and roots that are files", async () => {
  const shortcut = path.join(home, "shortcut");
  const file = path.join(home, "file");
  await writeFile(file, "not a directory");
  await symlink(root, shortcut, "junction");
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root, file, shortcut, "relative", path.parse(root).root],
    canManageProjects: () => true, register });
  await expect(service.handle("viewer", "listRoots", { action: "listRoots" })).resolves.toEqual({ action: "listRoots", roots: [root] });
  await rename(root, path.join(home, "old-root"));
  await symlink(path.join(home, "old-root"), root, "junction");
  await expect(service.handle("viewer", "register", { action: "register", location: { root, segments: [] } })).rejects.toThrow("outside the allowed");
  expect(register).not.toHaveBeenCalled();
});

it("never probes malformed roots or valid roots beyond the configuration limit", async () => {
  const overflow = await mkdtemp(path.join(home, "overflow-"));
  const invalid = ["relative", "//server/share", "\\\\server\\share", `${root}\0`, `${root}${path.sep}..${path.sep}workspace`];
  const configured = [root, ...invalid, ...Array<string>(31 - invalid.length).fill("relative"), overflow];
  const service = new RemoteProjectService({ roots: () => configured, canManageProjects: () => true, register: vi.fn() });
  vi.mocked(realpath).mockClear();
  await expect(service.handle("viewer", "listRoots", { action: "listRoots" })).resolves.toEqual({ action: "listRoots", roots: [root] });
  await expect(service.handle("viewer", "browse", { action: "browse", location: { root: overflow, segments: [] } }))
    .rejects.toThrow("outside the allowed");
  expect(vi.mocked(realpath).mock.calls).toEqual([[root]]);
});

it("never removes an unrelated folder that replaced a clone's staging directory", async () => {
  const existing = path.join(root, "other");
  const previous = path.join(root, "previous");
  await mkdir(existing);
  await writeFile(path.join(existing, "keep"), "owner file");
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd, beforeSpawn }) => {
      await rename(cwd, previous);
      await rename(existing, cwd);
      await beforeSpawn();
    },
  });
  await expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("could not safely clean up");
  await expect(stat(path.join(root, "sample"))).rejects.toMatchObject({ code: "ENOENT" });
  const entries = await readdir(root);
  const staged = entries.find((entry) => entry.startsWith(".pwragent-clone-"));
  expect(staged).toBeDefined();
  expect((await stat(path.join(root, staged!, "keep"))).isFile()).toBe(true);
  expect(register).not.toHaveBeenCalled();
});

it.each(["before copy", "during copy", "before registration"] as const)("rejects a destination replaced %s", async (stage) => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const existing = path.join(root, "other");
  const destination = path.join(root, "sample");
  await mkdir(existing);
  await writeFile(path.join(existing, "keep"), "owner file");
  const replaceDestination = async () => {
    await rename(destination, path.join(root, "reserved"));
    await rename(existing, destination);
  };
  if (stage === "before copy") {
    vi.mocked(realpath).mockImplementation(async (folder, options) => {
      if (folder === destination) {
        vi.mocked(realpath).mockReset();
        await replaceDestination();
      }
      return await fs.realpath(folder, options);
    });
  } else if (stage === "during copy") {
    vi.mocked(cp).mockImplementationOnce(async (...args) => {
      await replaceDestination();
      await fs.cp(...args);
    });
  } else {
    vi.mocked(rm).mockImplementationOnce(async (...args) => {
      await fs.rm(...args);
      await replaceDestination();
    });
  }
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => { await writeFile(path.join(cwd, "checkout"), "cloned file"); },
  });
  await expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("could not finish publishing");
  expect(await readdir(destination)).toEqual(["keep"]);
  expect((await readdir(root)).sort()).toEqual(["reserved", "sample"]);
  expect(register).not.toHaveBeenCalled();
});

it("refuses a copy when the reserved directory resolves outside its destination", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(cp).mockImplementationOnce(async (...args) => {
    vi.mocked(realpath).mockResolvedValueOnce(home);
    await fs.cp(...args);
  });
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => { await writeFile(path.join(cwd, "checkout"), "cloned file"); },
  });
  await expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("could not finish publishing");
  expect(await readdir(path.join(root, "sample"))).toEqual([]);
  expect(register).not.toHaveBeenCalled();
});

it("publishes a nested checkout into the reserved directory before registering it", async () => {
  const destination = path.join(root, "sample");
  const register = vi.fn(async () => {
    expect(await readdir(path.join(destination, "src"))).toEqual(["main.ts"]);
  });
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => {
      await mkdir(path.join(cwd, "src"));
      await writeFile(path.join(cwd, "src", "main.ts"), "cloned file");
    },
  });
  await expect(service.handle("viewer", "clone", cloneRequest(root))).resolves.toMatchObject({ action: "clone" });
  expect(register).toHaveBeenCalledTimes(1);
  expect(await readdir(root)).toEqual(["sample"]);
});

it("leaves a file created by another writer in the reserved directory untouched", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(cp).mockImplementationOnce(async (...args) => {
    await writeFile(args[1], "owner file");
    await fs.cp(...args);
  });
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => { await writeFile(path.join(cwd, "checkout"), "cloned file"); },
  });
  await expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("could not finish publishing");
  expect(await readFile(path.join(root, "sample", "checkout"), "utf8")).toBe("owner file");
  expect(register).not.toHaveBeenCalled();
});

it("stages Git privately, fences descendants, and preserves a destination that appears during checkout", async () => {
  const active = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<void>();
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => {
      active.resolve(cwd);
      await finish.promise;
      await writeFile(path.join(cwd, "clone-file"), "checkout");
    },
  });
  const clone = service.handle("viewer", "clone", cloneRequest(root));
  const failed = expect(clone).rejects.toThrow("already exists");
  const staging = await active.promise;
  const destination = path.join(root, "sample");
  expect(staging).not.toBe(destination);
  await mkdir(path.join(destination, "child"), { recursive: true });
  await writeFile(path.join(destination, "keep"), "owner data");
  const location = { root, segments: ["sample", "child"] };
  for (const action of ["browse", "register"] as const) {
    await expect(service.handle("viewer", action, { action, location })).rejects.toThrow("still being cloned");
  }
  await expect(service.handle("viewer", "browse", { action: "browse", location: { root, segments: [] } }))
    .resolves.toEqual({ action: "browse", folders: [], truncated: false });
  finish.resolve();
  await failed;
  expect(await readdir(root)).toEqual(["sample"]);
  expect((await stat(path.join(destination, "keep"))).isFile()).toBe(true);
  expect(register).not.toHaveBeenCalled();
});

it("drains a cancelled checkout and its staging cleanup before owner shutdown completes", async () => {
  const active = Promise.withResolvers<void>();
  const abortSeen = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd, signal }) => {
      await writeFile(path.join(cwd, "clone-file"), "checkout");
      signal.addEventListener("abort", () => abortSeen.resolve(), { once: true });
      active.resolve();
      await finish.promise;
      signal.throwIfAborted();
    },
  });
  const failed = expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("owning instance is stopping");
  await active.promise;
  let drained = false;
  const drain = service.drainClones().then(() => { drained = true; });
  await abortSeen.promise;
  expect(drained).toBe(false);
  finish.resolve();
  await drain;
  await failed;
  expect(await readdir(root)).toEqual([]);
  expect(register).not.toHaveBeenCalled();
});

it.each(["before the copy", "during the path check"] as const)("stops publication when the owner shuts down %s", async (stage) => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const copying = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.mocked(cp).mockImplementationOnce(async (...args) => {
    if (stage === "during the path check") {
      vi.mocked(realpath).mockImplementationOnce(async (...realpathArgs) => {
        copying.resolve();
        await resume.promise;
        return await fs.realpath(...realpathArgs);
      });
    } else {
      copying.resolve();
      await resume.promise;
    }
    await fs.cp(...args);
  });
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register,
    clone: async ({ cwd }) => { await writeFile(path.join(cwd, "checkout"), "cloned file"); },
  });
  const failure = expect(service.handle("viewer", "clone", cloneRequest(root))).rejects.toThrow("could not finish publishing");
  await copying.promise;
  const drain = service.drainClones();
  resume.resolve();
  await drain;
  await failure;
  expect(await readdir(root)).toEqual(["sample"]);
  expect(await readdir(path.join(root, "sample"))).toEqual([]);
  expect(register).not.toHaveBeenCalled();
});

it("returns the owner-persisted legacy key with the canonical folder path", async () => {
  await mkdir(path.join(root, "Sample"));
  const directoryPath = path.join(root, "Sample").replaceAll("\\", "/");
  const legacyKey = `directory:${directoryPath.toLowerCase()}`;
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register: async () => legacyKey });
  await expect(service.handle("viewer", "register", { action: "register", location: { root, segments: ["Sample"] } }))
    .resolves.toMatchObject({ project: { directoryKey: legacyKey, directoryPath } });
});

it("refuses an escaping realpath even when the earlier directory check accepted the entry", async () => {
  const entry = path.join(root, "changing");
  await mkdir(entry);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(realpath).mockImplementation(async (candidate, options) => {
    if (candidate === entry) return home;
    return await actual.realpath(candidate, options);
  });
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register });
  await expect(service.handle("viewer", "register", {
    action: "register", location: { root, segments: ["changing"] },
  })).rejects.toThrow("outside the allowed");
  expect(register).not.toHaveBeenCalled();
});

it("fences ID reuse and rechecks the grant before dispatching Git", async () => {
  let granted = true;
  const register = vi.fn(async () => {});
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => granted, register,
    clone: async ({ beforeSpawn }) => {
      started.resolve();
      await finish.promise;
      await beforeSpawn();
    },
  });
  const request = cloneRequest(root);
  const failed = expect(service.handle("viewer", "clone", request)).rejects.toThrow("project-management grant");
  await started.promise;
  await expect(service.handle("viewer", "clone", { ...request, branch: "main" })).rejects.toThrow("already used");
  granted = false;
  finish.resolve();
  await failed;
  await expect(stat(path.join(root, "sample"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(register).not.toHaveBeenCalled();
});

it("preserves a competing destination and removes only its own partial checkout", async () => {
  const register = vi.fn(async () => {});
  const clone = vi.fn(async ({ cwd }: { cwd: string }) => {
    await writeFile(path.join(cwd, "partial"), "test");
    throw new Error("clone failed");
  });
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register, clone });
  const request = cloneRequest(root);
  await expect(service.handle("viewer", "clone", request)).rejects.toThrow("clone failed");
  await expect(stat(path.join(root, "sample"))).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(path.join(root, "sample"));
  await expect(service.handle("viewer", "clone", request)).rejects.toThrow("already exists");
  expect((await stat(path.join(root, "sample"))).isDirectory()).toBe(true);
  expect(register).not.toHaveBeenCalled();
  expect(clone).toHaveBeenCalledTimes(1);
});

it("reuses one clone and registration when a disconnected viewer replays the same ID", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async (scheduler) => {
    const testRoot = await mkdtemp(path.join(root, "retry-"));
    const clone = vi.fn(async () => {});
    const register = vi.fn(async () => {});
    const service = new RemoteProjectService({ roots: () => [testRoot], canManageProjects: () => true, register, clone });
    const request = cloneRequest(testRoot);
    const launch = (label: string, input: typeof request) =>
      scheduler.schedule(Promise.resolve(), label).then(() => service.handle("viewer", "clone", input));
    const first = launch("original request", request);
    const retried = launch("replayed request", request);
    const competing = launch("competing request", { ...request, requestId: "other-id" });
    const all = Promise.allSettled([first, retried, competing]);
    // Schedule request arrivals, then let the real filesystem operations settle.
    await scheduler.waitAll();
    const results = await all;
    expect(results.slice(0, 2)).toEqual([results[0], results[0]]);
    // The first resolved filesystem claim wins. Requests sharing an ID see
    // that claim's exact result regardless of which lookup completes first.
    const originalWon = results[0]?.status === "fulfilled";
    expect(results[2]?.status).toBe(originalWon ? "rejected" : "fulfilled");
    const winningRequest = originalWon ? request : { ...request, requestId: "other-id" };
    const winningResult = originalWon ? await first : await competing;
    await expect(service.handle("viewer", "clone", winningRequest)).resolves.toEqual(winningResult);
    expect(clone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: URL, branch: "feature/blue" }));
    expect(register).toHaveBeenCalledTimes(1);
  }), { numRuns: dstRunCount(4) });
});

it("cancels only the requesting viewer's unfinished checkout and removes its partial clone", async () => {
  const writing = Promise.withResolvers<void>();
  const register = vi.fn(async () => {});
  const clone = vi.fn(async ({ cwd, signal }: { cwd: string; signal: AbortSignal }) => {
    await writeFile(path.join(cwd, "partial"), "test");
    writing.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register, clone });
  const request = cloneRequest(root);
  const result = service.handle("viewer", "clone", request);
  const failed = expect(result).rejects.toThrow("Cloning was cancelled");
  const stop = { action: "cancelClone", requestId: request.requestId };
  await writing.promise;
  await expect(service.handle("other-viewer", "cancelClone", stop)).resolves.toMatchObject({ requested: false });
  await expect(service.handle("viewer", "cancelClone", stop)).resolves.toMatchObject({ requested: true });
  await failed;
  await expect(stat(path.join(root, "sample"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(register).not.toHaveBeenCalled();
});

async function replayCancelledClone(testRoot: string, {
  copies, afterCleanup, scheduler, cleanupFails = false,
}: { copies: number; afterCleanup: boolean; scheduler?: fc.Scheduler; cleanupFails?: boolean }) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const clone = vi.fn<(options: { signal: AbortSignal }) => Promise<void>>().mockResolvedValue(undefined)
    .mockImplementationOnce(async ({ signal }) => {
      started.resolve();
      await resume.promise;
      signal.throwIfAborted();
    });
  const register = vi.fn(async () => {});
  const service = new RemoteProjectService({ roots: () => [testRoot], canManageProjects: () => true, register, clone });
  const flags = { grant: true, contained: false, supports: true };
  const first = clientFor(service, flags);
  const request = cloneRequest(testRoot);
  const disconnect = expect(first.client.remoteProject(request)).rejects.toThrow("Viewer disconnected");
  await started.promise;
  const cancelled = expect(service.handle("viewer", "clone", request)).rejects
    .toThrow(cleanupFails ? "could not safely clean up" : "Cloning was cancelled");
  await expect(first.client.remoteProject({ action: "cancelClone", requestId: request.requestId }))
    .resolves.toMatchObject({ requested: true });
  first.disconnect();
  await disconnect;

  if (afterCleanup) {
    resume.resolve();
    await cancelled;
  }
  const reconnected = clientFor(service, flags).client;
  const replies = Array.from({ length: copies }, (_, index) => scheduler
    ? scheduler.schedule(Promise.resolve(), `replay ${index}`).then(() => reconnected.remoteProject(request))
    : reconnected.remoteProject(request));
  const results = Promise.allSettled(replies);
  // Schedule request deliveries only. The filesystem settles independently.
  await scheduler?.waitAll();
  resume.resolve();
  await cancelled;
  expect((await results).map((result) => result.status === "rejected" ? result.reason.message : "cloned"))
    .toEqual(Array.from({ length: copies }, () => expect.stringContaining("Cloning was cancelled")));
  expect(clone).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
  await expect(reconnected.remoteProject({ action: "cancelClone", requestId: request.requestId }))
    .resolves.toMatchObject({ requested: true });
  await expect(reconnected.remoteProject(cloneRequest(testRoot, "fresh-attempt"))).resolves.toMatchObject({ action: "clone" });
  expect(clone).toHaveBeenCalledTimes(2);
  expect(register).toHaveBeenCalledTimes(1);
}

it("does not clone again when a disconnected viewer replays after accepted cancellation", async () => {
  await replayCancelledClone(root, { copies: 1, afterCleanup: true });
});

it("replays the accepted cancellation if the original cleanup failed", async () => {
  vi.mocked(rm).mockRejectedValueOnce(new Error("File handle still open"));
  await replayCancelledClone(root, { copies: 1, afterCleanup: true, cleanupFails: true });
});

it("keeps cancellation across duplicate request delivery during and after cleanup", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 3 }), fc.boolean(),
    async (scheduler, copies, afterCleanup) => {
      const testRoot = await mkdtemp(path.join(root, "cancel-"));
      await replayCancelledClone(testRoot, { copies, afterCleanup, scheduler });
    }), { numRuns: dstRunCount(4) });
});

it("bounds concurrent checkouts and frees a clone slot after cancellation", async () => {
  const complete = Promise.withResolvers<void>();
  const clone = vi.fn(async ({ url, signal }: { url: string; signal: AbortSignal }) => {
    if (url === URL) await complete.promise;
    signal.throwIfAborted();
  });
  const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true, register: vi.fn(async () => {}), clone });
  const firstRequest = cloneRequest(root);
  const nextRequest = { ...cloneRequest(root, "second"), folderName: "second" };
  const thirdRequest = { ...cloneRequest(root, "third"), folderName: "third", url: "https://github.com/example/third.git" };
  const attempts = Promise.allSettled([service.handle("viewer", "clone", firstRequest), service.handle("viewer", "clone", nextRequest)]);
  try {
    await expect(service.handle("viewer", "clone", thirdRequest)).rejects.toThrow("busy cloning");
    await expect(service.handle("viewer", "cancelClone", { action: "cancelClone", requestId: firstRequest.requestId }))
      .resolves.toMatchObject({ requested: true });
  } finally {
    complete.resolve();
    await attempts;
  }
  expect(await attempts).toMatchObject([
    { status: "rejected", reason: expect.objectContaining({ message: "Cloning was cancelled." }) },
    { status: "fulfilled", value: { action: "clone" } },
  ]);
  await expect(service.handle("viewer", "clone", thirdRequest)).resolves.toMatchObject({ action: "clone" });
});
