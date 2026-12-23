import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { Session, type Options } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { BlobBridge } from "../federation/pwf3-blob-bridge";
import { ResourceRpc, type ResourceHost } from "../federation/pwf3-resource-rpc";

const target = { kind: "thread" as const, thread: { backend: "codex", threadId: "t" } };
const bytes = Buffer.from([0, 255, 2, 1]);
const metadata = {
  direction: "upload" as const, purpose: "turnInput" as const, target, requestedLifetime: 60000n,
  name: "data", mediaType: "application/octet-stream", length: 4n, digest: createHash("sha256").update(bytes).digest(),
};

function identity(id: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

// Two real sessions and bulk bindings. Only the socket and permission store are in memory.
async function pair(resources?: ResourceHost["resources"]) {
  const viewer = identity("viewer");
  const owner = identity("owner");
  const policy = { connected: true, revoked: false, filePush: true, filePull: true };
  function side(local: typeof viewer, remote: typeof viewer, link: () => Session) {
    const blobs = new BlobBridge(() => { throw new Error("Unexpected compatibility stream"); });
    const rpc = new ResourceRpc({
      resources, session: () => link(), capabilities: () => ["turn_input_blobs", "messaging_files", "file_pull"],
      permissions: () => policy, full: () => true,
      routing: { local: local.id, revoked: id => id === "viewer" && policy.revoked,
        source: () => undefined, next: id => policy.connected && id === remote.id ? id : undefined },
    }, blobs);
    const options: Options = {
      identity: local, pins: () => [remote], scopes: 8191n, now: Date.now,
      profiles: new Map([[2, 2], [7, 1]]), features: 168n | Pwf3CoreFeature.CORE_NATIVE,
      async handle(frame, signal, session) {
        if (frame.lane === 5) await blobs.handle(frame, signal, session);
        else await rpc.handle(session, frame, signal);
      },
    };
    return { options, rpc };
  }
  const port = (peer: () => Session) => ({
    close() {}, pause() {}, resume() {},
    write(data: Buffer, done: () => void) { queueMicrotask(() => { peer().receive(data); done(); }); },
  });
  const a = side(viewer, owner, () => client);
  const b = side(owner, viewer, () => server);
  const ready = Promise.withResolvers<void>();
  const server: Session = new Session(port(() => client), b.options);
  const client: Session = new Session(port(() => server), { ...a.options, ready: () => ready.resolve() }, owner);
  onTestFinished(() => { a.rpc.dispose(); b.rpc.dispose(); client.close(); server.close(); });
  await ready.promise;
  const prepare = async () => (await a.rpc.prepare("owner", metadata)).ref;
  const stage = async () => {
    const ref = await prepare();
    await a.rpc.upload(ref, bytes);
    return a.rpc.commit(ref);
  };
  const take = (ref: ResourceRef) => b.rpc.redeemUpload(server, "viewer", target, "turnInput", ref);
  return { prepare, stage, take, sender: a.rpc, receiver: b.rpc, server, client, policy, viewer };
}

it("keeps a committed slot until redemption despite a late abort under capacity pressure", async () => {
  const { sender, stage, prepare, take } = await pair();
  const ref = await stage();
  const results = await Promise.allSettled(Array.from({ length: 8 }, prepare));
  expect(results.filter(r => r.status === "rejected")).toEqual([
    expect.objectContaining({ reason: expect.objectContaining({ code: E.ERR_OVERLOADED_BUSY }) }),
  ]);
  expect((await sender.abort(ref)).state).toBe("committed");
  await expect(prepare()).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect(take(ref)).toEqual(bytes);
  await expect(prepare()).resolves.toBeDefined();
});

it("preserves exactly one claim across every three-step late abort and claim history", async () => {
  const { stage, take, sender } = await pair();
  for (let history = 0; history < 8; history++) {
    const ref = await stage();
    let claimed = false;
    for (let step = 0; step < 3; step++) {
      if (history & (1 << step)) {
        expect(await sender.abort(ref)).toEqual({ state: "committed", verifiedOffset: ref.length });
      } else if (claimed) {
        expect(() => take(ref)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
      } else {
        expect(take(ref)).toEqual(bytes);
        claimed = true;
      }
    }
    expect(await sender.commit(ref)).toEqual(ref);
    if (!claimed) expect(take(ref)).toEqual(bytes);
    expect(() => take(ref)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  }
});

it("discards an uncommitted stage after explicit abort or a bad barrier digest", async () => {
  const { prepare, sender } = await pair();
  for (const fault of ["abort", "digest"]) {
    const ref = await prepare();
    if (fault === "abort") await sender.abort(ref);
    else await expect(sender.upload(ref, Buffer.alloc(bytes.length))).rejects.toThrow();
    expect(await sender.status(ref)).toEqual({ state: "aborted", verifiedOffset: 0n });
    await expect(sender.upload(ref, bytes)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  }
});

it("rejects a foreign caller without burning the authenticated viewer's upload", async () => {
  const { stage, receiver, server, take } = await pair();
  const ref = await stage();
  expect(() => receiver.redeemUpload(server, "other", target, "turnInput", ref))
    .toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  expect(take(ref)).toEqual(bytes);
});

it.each(["backend", "thread", "purpose", "digest", "name", "uncommitted"] as const)(
  "rejects %s mismatch and discards the caller's staged bytes", async fault => {
    const { stage, prepare, receiver, server, take, sender } = await pair();
    const ref = fault === "uncommitted" ? await prepare() : await stage();
    const thread = { ...target.thread };
    if (fault === "backend") thread.backend = "other";
    if (fault === "thread") thread.threadId = "other";
    const presented = fault === "digest" ? { ...ref, digest: Buffer.alloc(32) }
      : fault === "name" ? { ...ref, name: "changed" } : ref;
    expect(() => receiver.redeemUpload(server, "viewer", { ...target, thread },
      fault === "purpose" ? "messagingAttachment" : "turnInput", presented))
      .toThrow(expect.objectContaining({ code: expect.any(Number) }));
    expect((await sender.status(ref)).state).toBe("aborted");
    expect(() => take(ref)).toThrow();
  });

it.each(["expiry", "revocation", "disconnect", "dispose", "scope"] as const)(
  "fences committed bytes after %s", async event => {
    const { stage, take, receiver, server, viewer, policy } = await pair();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const ref = await stage();
      if (event === "expiry") vi.advanceTimersByTime(60000);
      if (event === "revocation") policy.revoked = true;
      if (event === "disconnect") server.close();
      if (event === "dispose") receiver.dispose();
      if (event === "scope") {
        viewer.scopes = 256n;
        server.refresh();
      }
      expect(() => take(ref)).toThrow(expect.objectContaining({ code: expect.any(Number) }));
      policy.revoked = false;
      expect(() => take(ref)).toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

it("recomputes SHA-256 over the raw stage at redemption, independently of the committed digest", async () => {
  const { receiver, stage, take, sender } = await pair();
  const ref = await stage();
  // Fault injection after the stream and commit barriers have both passed.
  receiver["receipts"].get(ref.transferId)!.bytes![0] ^= 1;
  expect(() => take(ref)).toThrow(expect.objectContaining({ code: E.ERR_CONFLICT }));
  expect((await sender.status(ref)).state).toBe("aborted");
});

it("drops the stage when the viewer is revoked between the chunk and final barrier", async () => {
  const { client, sender, policy, prepare } = await pair();
  const ref = await prepare();
  vi.spyOn(client, "sendStream").mockImplementation(frame => {
    if (frame.frameType === 4) policy.revoked = true;
    return Session.prototype.sendStream.call(client, frame);
  });
  await expect(sender.upload(ref, bytes)).rejects.toThrow();
  policy.revoked = false;
  expect((await sender.status(ref)).state).toBe("aborted");
  await expect(sender.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("discards a late prepare reply after route withdrawal even if the socket remains open", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { sender, client, prepare, policy } = await pair({
    async download() {
      started.resolve();
      await finish.promise;
      return { bytes, name: "small", mediaType: "text/plain" };
    },
  });
  const pending = sender.prepare("owner", { direction: "download", target, purpose: "filePull", selector: { path: "/data" } });
  await started.promise;
  policy.connected = false;
  finish.resolve();
  await expect(pending).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  await expect(prepare()).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  expect(client.signal.aborted).toBe(false);
  policy.connected = true;
  await expect(prepare()).resolves.toBeDefined();
});

it("charges outstanding reads against the shared byte limit and refunds unused capacity", async () => {
  // Each pending download reserves the maximum before awaiting its source.
  // Two such reads exhaust the byte budget with six entry slots still free.
  const both = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let started = 0;
  const { sender, prepare } = await pair({
    async download() {
      if (++started === 2) both.resolve();
      await finish.promise;
      return { bytes, name: "small", mediaType: "text/plain" };
    },
  });
  const download = () => sender.prepare("owner", { direction: "download", target, purpose: "filePull", selector: { path: "/data" } });
  const pending = Promise.all([download(), download()]);
  await both.promise;
  try {
    await expect(prepare()).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  } finally {
    finish.resolve();
    await pending;
  }
  await expect(prepare()).resolves.toBeDefined();
});
