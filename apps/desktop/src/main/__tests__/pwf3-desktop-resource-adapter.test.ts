import { pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, Hash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { link, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { pushFederationFile } from "../federation/federation-file-push";
import { FileStage, FileStagingPool } from "../federation/pwf3-file-stage";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { bindApplication } from "../federation/pwf3-application";
import type { DesktopDomainOptions } from "../federation/pwf3-desktop-domain-adapter";
import {
  createDesktopResourceAdapter, desktopFilePush, desktopHistoryMedia, desktopLaunchpadInput, desktopMessagingAttachment, desktopThreadFileInput, desktopTransfers, desktopTurnInput,
} from "../federation/pwf3-desktop-resource-adapter";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

vi.mock(import("node:fs/promises"), async original => {
  const fs = await original();
  return { ...fs, link: vi.fn(fs.link), statfs: vi.fn(fs.statfs) as typeof fs.statfs };
});

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const data = Buffer.from("deadbeef", "hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const target = { kind: "thread" as const, thread: { threadId: "t", backend: "codex" } };
async function endpoint(local: string, next: string) {
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-resource-"));
  const inbox = join(originRoot, "state", "thread-inbox");
  const policy = new ProductionPolicy();
  const keys = generateKeyPairSync("ed25519");
  const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: pem,
    }),
  }, local, originRoot, [], pin => pin)!;
  const grants = ["thread_navigation", "thread_detail", "turn_input_blobs", "file_pull", "gateway_relay", "messaging_files", "file_push"];
  const permissions = { filePull: true, filePush: false };
  const revoked = new Set<string>();
  const replay = vi.fn();
  const retainedMedia = vi.fn();
  const receiving = { enabled: false };
  const app = bindApplication(policy, carrier, {
    originRoot, full: () => true, capabilities: () => grants, directory: () => [],
    resourceCheckoutProtocol: () => undefined, connected() {}, disconnected() {},
    callbacks: () => ({ onEnvelope() {} }),
    permissions: () => permissions,
    resources: createDesktopResourceAdapter({
      filePushEnabled: () => receiving.enabled,
      filePushDirectory: () => join(originRoot, "downloads"),
      inbox, retainedMedia, canRead: (viewer, thread) => viewer === "viewer" && thread.threadId === "t",
      registry: {
        resolveThread: vi.fn().mockResolvedValue({ id: "t", source: "codex", linkedDirectories: [{ path: originRoot }] }),
        readThreadTurnReplay: replay, getThreadTranscriptImageRoots: async () => [originRoot],
      },
    }),
    routing: { local, next: () => next, source: () => grants, revoked: (peer: string) => revoked.has(peer) },
  } as unknown as Parameters<typeof bindApplication>[2]);
  onTestFinished(() => { app.dispose(); rmSync(originRoot, { recursive: true, force: true }); });
  return { originRoot, receiving, permissions, revoked, replay, retainedMedia, app, carrier, pem, identity: await carrier.keys.loadOrCreate(), grants, inbox };
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>;

async function connect(a: Endpoint, b: Endpoint, scopes: bigint = 8191n, version = 2, resume = true, window = true) {
  const port = (peer: () => Session) => ({
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) { queueMicrotask(() => { peer().receive(bytes); done(); }); },
  });
  const ready = Promise.withResolvers<void>();
  const options = { scopes, receiveScopes: 0n, profiles: new Map([[2, version], [7, 1]]),
    features: Pwf3CoreFeature.CORE_NATIVE | (window ? Pwf3CoreFeature.CORE_BULK_WINDOW : 0n)
      | (resume ? Pwf3CoreFeature.CORE_BULK_RESUME : 0n) };
  const pin = { ...a.identity, scopes };
  const remote = { ...b.identity, scopes };
  const server: Session = new Session(port(() => client), { ...b.carrier, ...options, identity: b.identity,
    pins: () => [pin] });
  const client: Session = new Session(port(() => server), {
    ...a.carrier, ...options, identity: a.identity, pins: () => [remote],
    ready(session) { a.carrier.adaptClient!(session, { onEnvelope() {} }); ready.resolve(); },
  }, remote);
  await ready.promise;
  return { server, client, pin };
}

async function topology(hops: number, scopes = 8191n, version = 2, resume = true) {
  const owner = await endpoint("owner", "");
  const viewer = await endpoint("viewer", hops === 1 ? "owner" : "hop1");
  const links = [];
  let from = viewer;
  for (let i = 1; i <= hops; i++) {
    const to = i === hops ? owner : await endpoint("hop" + i, i + 1 === hops ? "owner" : "hop" + (i + 1));
    const link = i === hops ? await connect(from, to, scopes, version, resume) : await connect(from, to);
    links.push({ ...link, sent: vi.spyOn(link.client, "sendStream") });
    if (i < hops) from = to;
  }
  return { owner, viewer, links, lastHop: from, resources: viewer.app.resources };
}

it.each([1, 2])("uses the thread inbox with file push disabled and reads raw bytes over %i hop(s)", async hops => {
  const { owner, resources, links } = await topology(hops);
  const client = desktopTransfers(resources, "owner");
  const ref = await client.threadFile(target.thread, "../test.bin", data);
  expect(ref.purpose).toBe("threadFile");
  const claim = desktopThreadFileInput(owner.app.resources, () => links.at(-1)!.server);
  const viewer = { authenticatedOrigin: "viewer" };
  await expect(claim(viewer, { ...target.thread, threadId: "other" }, "Review", [ref])).rejects.toThrow();
  await expect(claim({ authenticatedOrigin: "other" }, target.thread, "Review", [ref])).rejects.toThrow();
  const [input] = await claim(viewer, target.thread, "Review", [ref]);
  expect(input.text).toContain(hash(data).toString("hex"));
  await expect(claim(viewer, target.thread, "Review", [ref])).rejects.toThrow();
  expect(Buffer.from(ref.digest)).toEqual(hash(data));
  expect(readFileSync(join(owner.inbox, readdirSync(owner.inbox)[0], "test.bin"))).toEqual(data);
  const path = join(owner.originRoot, "file.bin");
  writeFileSync(path, data);
  const request = { purpose: "filePull" as const, target, selector: { path } };
  expect((await client.download(request)).bytes).toEqual(data);
  await expect(client.download({ ...request, target: { ...target, thread: { ...target.thread, threadId: "other" } } }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(client.upload({ target, name: "test", mediaType: "text/plain", purpose: "filePush" }, data)).rejects.toThrow();
});

it("aborts instead of committing corrupted bytes", async () => {
  const { owner, resources } = await topology(1);
  const path = join(owner.originRoot, "file.bin");
  writeFileSync(path, data);
  vi.spyOn(resources, "download").mockResolvedValueOnce(Buffer.alloc(data.length));
  const commit = vi.spyOn(resources, "commit");
  const abort = vi.spyOn(resources, "abort");
  await expect(desktopTransfers(resources, "owner").download({ target, purpose: "filePull", selector: { path } }))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(commit).not.toHaveBeenCalled();
  expect(abort).toHaveBeenCalledOnce();
});

it("reads replay file URLs through bounded transcript validation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pwf3-image-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "test image.png");
  const bytes = png;
  writeFileSync(file, bytes);
  const image = { type: "image", url: pathToFileURL(file).href };
  const entry = { type: "activity", id: "item", turn: { id: "turn" }, details: [{ images: [image] }] };
  const registry = {
    resolveThread: vi.fn(), readThreadTurnReplay: vi.fn().mockResolvedValue({ entries: [entry] }),
    getThreadTranscriptImageRoots: vi.fn().mockResolvedValue([root]),
  };
  const resources = createDesktopResourceAdapter({ inbox: root, canRead: () => true, registry });
  const request = { direction: "download", purpose: "transcriptMedia", target, selector: { itemId: "item", turnId: "turn" } } as const;
  expect(await resources.download!(request, "viewer")).toMatchObject({ bytes, mediaType: "image/png" });
  const history = desktopHistoryMedia("owner", { registry, canRead: () => true });
  for (const backend of ["claude", "acp"]) {
    const resolve = history.capture("viewer", { ...target.thread, backend });
    expect(await resolve("turn", "item", 0, image.url)).toBeUndefined();
  }
  const media = history.capture("viewer", target.thread);
  entry.details[0]!.images.unshift({ type: "image", url: "https://example.com/image.png" });
  const ref = await media("turn", "item", 1, image.url);
  expect(ref).toMatchObject({ mediaType: "image/png", digest: hash(bytes), length: BigInt(bytes.length) });
  expect(await resources.download!({ ...request, selector: { turnId: "turn", itemId: ref!.transferId } }, "viewer"))
    .toMatchObject({ bytes, mediaType: "image/png" });
  entry.details[0]!.images.shift();
  image.url = "https://example.com/image.png";
  await expect(resources.download!(request, "viewer")).rejects.toThrow();
});

it.each(["expired", "replaced"] as const)("does not transfer or commit %s history media", async state => {
  const ref = {
    owner: "owner", transferId: "fresh", name: "image", mediaType: "image/png", purpose: "transcriptMedia" as const,
    digest: hash(data), length: BigInt(data.length), lifetime: BigInt(Date.now() + 60000),
  };
  const client = {
    prepare: vi.fn().mockResolvedValue({ ref }), abort: vi.fn().mockResolvedValue(undefined), upload: vi.fn(),
    status: vi.fn(), releaseUpload: vi.fn(),
    download: vi.fn().mockResolvedValue(data), commit: vi.fn().mockResolvedValue(ref),
  };
  const stale = { ...ref, transferId: "selector", ...(state === "expired" ? { lifetime: 1n } : { digest: hash(Buffer.from("old")) }) };
  const result = desktopTransfers(client, "owner").transcriptMedia(target.thread, "turn", stale);
  await expect(result).rejects.toMatchObject({ code: state === "expired" ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_CONFLICT });
  expect(client.prepare).toHaveBeenCalledTimes(state === "expired" ? 0 : 1);
  expect(client.abort).toHaveBeenCalledTimes(state === "expired" ? 0 : 1);
  expect(client.download).not.toHaveBeenCalled();
  expect(client.commit).not.toHaveBeenCalled();
});

const viewer = { authenticatedOrigin: "viewer" };
const destination = { platform: "slack", channelId: "room", bindingId: "binding" };

it.each([1, 3])("delivers byte-exact mixed turn, inbox, messaging and replay media over %i hop(s)", async hops => {
  const { owner, resources, links } = await topology(hops);
  const client = desktopTransfers(resources, "owner");
  const ingress = () => links.at(-1)!.server;
  const resolve = desktopTurnInput(owner.app.resources, ingress) satisfies NonNullable<DesktopDomainOptions["input"]>;
  const receive = desktopMessagingAttachment(owner.app.resources, ingress);
  const bytes = Buffer.concat([Buffer.alloc(270000, 255), data]);
  const file = await client.turnInput(target.thread, "../evidence.bin", "application/octet-stream", bytes);
  const inbox = await client.threadFile(target.thread, "thread.txt", data);
  const image = await client.turnInput(target.thread, "picture.png", "image/png", png);
  const refs = [file, inbox, image];
  const [prompt, item, picture] = await resolve(viewer, target.thread, "Review", refs);
  expect(prompt).toMatchObject({ type: "text", text: expect.stringContaining(hash(data).toString("hex")) });
  expect(item).toEqual({ type: "file", name: "evidence.bin", mimeType: "application/octet-stream",
    data: bytes.toString("base64"), sizeBytes: bytes.length });
  expect(picture).toEqual({ type: "image", name: "picture.png", url: `data:image/png;base64,${png.toString("base64")}` });
  expect(readFileSync(join(owner.inbox, readdirSync(owner.inbox)[0], "thread.txt"))).toEqual(data);
  await expect(resolve(viewer, target.thread, "Replay", refs)).rejects.toMatchObject({ code: expect.any(Number) });

  const send = () => client.messagingAttachment(destination, "original", "application/octet-stream", bytes);
  await expect(send()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  owner.permissions.filePush = true;
  const ref = await send();
  expect(receive(viewer, destination, ref)).toEqual(bytes);
  expect(() => receive(viewer, destination, ref)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  const other = await send();
  expect(() => receive(viewer, { ...destination, bindingId: "other" }, other)).toThrow(expect.objectContaining({ code: E.ERR_SCOPE_DENIED }));
  const revoked = await send();
  owner.permissions.filePush = false;
  expect(() => receive(viewer, destination, revoked)).toThrow(expect.objectContaining({ code: E.ERR_SCOPE_DENIED }));

  const path = join(owner.originRoot, "image.png");
  writeFileSync(path, png);
  owner.replay.mockResolvedValue({ entries: [{ type: "message", id: "item", turn: { id: "turn" },
    parts: [{ type: "image", url: pathToFileURL(path).href }] }] });
  const media = { owner: "owner", transferId: "item", purpose: "transcriptMedia" as const, digest: hash(png),
    length: BigInt(png.length), name: "image", mediaType: "image/png", lifetime: BigInt(Date.now() + 60000) };
  expect((await client.transcriptMedia(target.thread, "turn", media)).bytes).toEqual(png);
  owner.permissions.filePull = false;
  await expect(client.transcriptMedia(target.thread, "turn", media)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("rejects whole batches on missing, duplicate, cross-purpose and revoked refs", async () => {
  const { owner, resources, links } = await topology(3);
  const client = desktopTransfers(resources, "owner");
  const resolve = desktopTurnInput(owner.app.resources, () => links.at(-1)!.server);
  const send = () => client.turnInput(target.thread, "data", "text/plain", data);
  const first = await send();
  await expect(resolve(viewer, target.thread, "test", [{ ...first, transferId: "missing" }, first]))
    .rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect((await resources.status(first)).state).toBe("aborted");
  const duplicate = await send();
  await expect(resolve(viewer, target.thread, "test", [duplicate, duplicate])).rejects.toThrow();
  owner.permissions.filePush = true;
  const messaging = await client.messagingAttachment(destination, "data", "text/plain", data);
  await expect(resolve(viewer, target.thread, "test", [messaging])).rejects.toThrow();
  const revoked = await send();
  owner.revoked.add("viewer");
  await expect(resolve(viewer, target.thread, "test", [revoked])).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  owner.revoked.clear();
  await expect(resolve(viewer, target.thread, "test", [revoked])).rejects.toThrow();
});

it.each([256n, 512n, 2049n])("requires the complete messaging grant on the final hop (%s)", async scopes => {
  const { owner, resources } = await topology(3, scopes);
  owner.permissions.filePush = true;
  await expect(desktopTransfers(resources, "owner").messagingAttachment(destination, "data", "text/plain", data))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

// A batch containing a one-shot file can succeed only once. Overlapping
// retries must not multiply the file bytes read and hashed by the owner.
it("hashes each inbox file at most once across overlapping claims and replay", async () => {
  const count = 4;
  const attempts = 4;
  const { owner, resources, links } = await topology(1);
  const client = desktopTransfers(resources, "owner");
  const resolve = desktopTurnInput(owner.app.resources, () => links[0].server);
  const bytes = Buffer.alloc(4096, 42);
  const files = await Promise.all(Array.from({ length: count }, (_, i) => client.threadFile(target.thread, i + ".bin", bytes)));
  const upload = await client.turnInput(target.thread, "data", "text/plain", data);
  const claim = () => resolve(viewer, target.thread, "Review", [...files, upload]);
  const updates = vi.spyOn(Hash.prototype, "update");
  try {
    const results = await Promise.allSettled(Array.from({ length: attempts }, claim));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    await expect(claim()).rejects.toThrow();
    const scans = updates.mock.calls.filter(([input]) => Buffer.isBuffer(input) && input.equals(bytes));
    expect(scans.length).toBeGreaterThan(0);
    expect(scans.length).toBeLessThanOrEqual(files.length);
  } finally {
    updates.mockRestore();
  }
  await expect(resolve(viewer, target.thread, "Review", [upload])).rejects.toThrow();
});

it.each(["duplicate", "direct", "wrong target"] as const)("protects a pending turn from a competing %s claim", async operation => {
  const { owner, resources, links } = await topology(1);
  const client = desktopTransfers(resources, "owner");
  const server = links[0].server;
  const resolve = desktopTurnInput(owner.app.resources, () => server);
  const file = await client.threadFile(target.thread, "notes.txt", data);
  const upload = await client.turnInput(target.thread, "data", "text/plain", data);
  // The first request has entered the asynchronous file read. The next
  // operation runs synchronously before that read can complete.
  const pending = resolve(viewer, target.thread, "Review", [file, upload]);
  const compete = async () => {
    if (operation === "direct") return owner.app.resources.redeemUpload(server, "viewer", target, "turnInput", upload);
    if (operation === "duplicate") return resolve(viewer, target.thread, "Review", [upload, upload]);
    return resolve(viewer, { ...target.thread, threadId: "other" }, "Review", [upload]);
  };
  const results = await Promise.allSettled([pending, compete()]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  await expect(resolve(viewer, target.thread, "Replay", [file])).rejects.toThrow();
  await expect(resolve(viewer, target.thread, "Replay", [upload])).rejects.toThrow();
});

it("rejects missing uploads before reading inbox bytes and leaves the file claimable", async () => {
  const { owner, resources, links } = await topology(1);
  const client = desktopTransfers(resources, "owner");
  const resolve = desktopTurnInput(owner.app.resources, () => links[0].server);
  const bytes = Buffer.alloc(4096, 42);
  const file = await client.threadFile(target.thread, "notes.txt", bytes);
  const missing = { ...file, purpose: "turnInput" as const, mediaType: "text/plain", transferId: "missing" };
  const updates = vi.spyOn(Hash.prototype, "update");
  try {
    await expect(resolve(viewer, target.thread, "Review", [file, missing])).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect(updates.mock.calls.some(([input]) => Buffer.isBuffer(input) && input.equals(bytes))).toBe(false);
  } finally {
    updates.mockRestore();
  }
  const path = join(owner.inbox, readdirSync(owner.inbox)[0], "notes.txt");
  writeFileSync(path, Buffer.alloc(bytes.length));
  await expect(resolve(viewer, target.thread, "Review", [file])).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  // A failed disk verification must release the pending claim without consuming it.
  writeFileSync(path, bytes);
  await expect(resolve(viewer, target.thread, "Review", [file])).resolves.toHaveLength(1);
});

it.each([
  ["turnInput", 1], ["turnInput", 3], ["messagingAttachment", 1], ["messagingAttachment", 3],
] as const)("resumes %s over %i hop(s) and recovers a lost commit reply", async (purpose, hops) => {
  const { owner, resources, links } = await topology(hops);
  owner.permissions.filePush = true;
  const bytes = Buffer.alloc(300000, 42);
  const { ref } = await resources.prepare("owner", {
    direction: "upload", purpose, target, name: "data", mediaType: "application/octet-stream",
    digest: hash(bytes), length: BigInt(bytes.length), requestedLifetime: 60000n,
  });
  links[0].sent.mockImplementationOnce(Session.prototype.sendStream).mockRejectedValueOnce(new Error("write interrupted"));
  await expect(resources.upload(ref, bytes)).rejects.toThrow();
  const { verifiedOffset } = await resources.status(ref);
  expect(verifiedOffset).toBeGreaterThan(0n);
  expect(verifiedOffset).toBeLessThan(ref.length);
  const start = Number(verifiedOffset);
  const wrong = Buffer.from(bytes);
  wrong[0]++;
  await expect(resources.upload(ref, wrong, start)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await resources.upload(ref, bytes, start);
  expect(Buffer.from(links[0].sent.mock.calls.at(-2)![0].payload).readBigUInt64BE()).toBe(verifiedOffset);
  await resources.commit(ref);
  // Model cleanup after a lost commit reply. Only the recovered ref goes to the consumer.
  await resources.abort(ref);
  expect(await resources.status(ref)).toEqual({ state: "committed", verifiedOffset: ref.length });
  const recovered = await resources.commit(ref);
  expect(owner.app.resources.redeemUpload(links.at(-1)!.server, "viewer", target, purpose, recovered)).toEqual(bytes);
});

it("rejects empty images before claiming inbox files and accepts empty ordinary files", async () => {
  const { owner, resources, links } = await topology(1);
  const client = desktopTransfers(resources, "owner");
  const resolve = desktopTurnInput(owner.app.resources, () => links[0].server);
  const inbox = await client.threadFile(target.thread, "notes.txt", data);
  const image = await client.turnInput(target.thread, "empty.png", " IMAGE/PNG ", Buffer.alloc(0));
  await expect(resolve(viewer, target.thread, "Review", [inbox, image])).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  expect((await resources.status(image)).state).toBe("aborted");
  const file = await client.turnInput(target.thread, "empty.txt", "text/plain", Buffer.alloc(0));
  const [prompt, attachment] = await resolve(viewer, target.thread, "Review", [inbox, file]);
  expect(prompt).toMatchObject({ text: expect.stringContaining(hash(data).toString("hex")) });
  expect(attachment).toEqual({ type: "file", name: "empty.txt", mimeType: "text/plain", data: "", sizeBytes: 0 });
});

it.each([1, 3])("delivers one owner-selected file over %i hop(s) and binds the exact receipt", async hops => {
  const { owner, resources, links } = await topology(hops);
  const transfers = desktopTransfers(resources, "owner");
  const viewer = { authenticatedOrigin: "viewer" };
  const directory = join(realpathSync(owner.originRoot), "downloads");
  const onCompleted = vi.fn();
  const deliver = desktopFilePush(owner.app.resources, () => links.at(-1)!.server, { directory: () => directory, onCompleted });
  const stage = () => transfers.filePush("item.bin", data);
  await expect(stage()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  owner.permissions.filePush = true;
  owner.receiving.enabled = true;
  await expect(transfers.filePush("../outside", data)).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  const ref = await stage();
  await expect(deliver({ authenticatedOrigin: "other" }, ref)).rejects.toThrow();
  await expect(deliver(viewer, { ...ref, digest: new Uint8Array(32) })).rejects.toThrow();
  await expect(deliver(viewer, await transfers.turnInput(target.thread, "a", "text/plain", data))).rejects.toThrow();
  const claims = await Promise.allSettled([deliver(viewer, ref), deliver(viewer, ref)]);
  expect(claims.map(c => c.status)).toEqual(["fulfilled", "rejected"]);
  await expect(deliver(viewer, ref)).rejects.toThrow();
  expect(onCompleted).toHaveBeenCalledExactlyOnceWith("viewer", {
    path: join(directory, "item.bin"), sizeBytes: data.length, sha256: hash(data).toString("hex"),
  });
  expect(readFileSync(join(directory, "item.bin"))).toEqual(data);
  const next = await pushFederationFile({
    peer: "owner", transfers,
    async command(request) {
      if (request.tag !== "file.push") throw new Error("wrong command");
      const result = await deliver(viewer, request.typedInput.ref);
      return { ...request, outcome: "completed", result } as unknown as Receipt;
    },
  }, data, "item.bin");
  expect(next.path).toBe(join(directory, "item (1).bin"));
  const revoked = await stage();
  owner.permissions.filePush = false;
  await expect(deliver(viewer, revoked)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(readdirSync(directory).sort()).toEqual(["item (1).bin", "item.bin"]);
  expect(onCompleted).toHaveBeenCalledTimes(2);
});

it.each([1, 2])("delivers transcript() without a gap across bindApplication over %i hop(s)", async hops => {
  const { owner, viewer, links } = await topology(hops);
  const publisher = createDesktopEventPublisher({
    owner: "owner", server: owner.app.subscriptions, authorized: id => id === "viewer",
  });
  const feed = publisher.thread("viewer", target.thread, links.at(-1)!.server.signal);
  const failed = vi.fn();
  const read = vi.fn(async () => ({ cursor: feed.cursor(), state: null }));
  const turns: unknown[] = [];
  const subscription = viewer.app.subscriptions.create<null, unknown>({
    owner: "owner", topic: "thread", scope: target.thread, failed, read,
    apply(_, batch) { turns.push(...batch.events); return null; },
  });
  await subscription.resume();
  const empty = { turnId: "empty", items: [] };
  const update = { turnId: "live", items: [{ itemId: "i", content: "text", origin: "message", role: "assistant" as const, offset: 0 }] };
  publisher.transcript("viewer", target.thread, empty);
  publisher.transcript("viewer", target.thread, update);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  expect(turns).toEqual([empty, update]);
  subscription.suspend();
  publisher.dispose();
});

it("claims launchpad attachments for the authenticated project and resolves retained transcript URLs", async () => {
  const { owner, resources, links } = await topology(2);
  const transfers = desktopTransfers(resources, "owner");
  const claim = desktopLaunchpadInput(owner.app.resources, () => links.at(-1)!.server);
  const viewer = { authenticatedOrigin: "viewer" };
  const stage = () => transfers.launchpadInput("project", "a.bin", "application/octet-stream", data);
  await expect(claim(viewer, "other", "", [await stage()])).rejects.toThrow();
  const ref = await stage();
  expect(await claim(viewer, "project", "read", [ref])).toEqual([
    { type: "text", text: "read" },
    { type: "file", name: "a.bin", mimeType: "application/octet-stream", data: data.toString("base64"), sizeBytes: data.length },
  ]);
  await expect(claim(viewer, "project", "again", [ref])).rejects.toThrow();
  const selector = { kind: "image" as const, url: "pwragent-image://file/retained" };
  owner.retainedMedia.mockResolvedValue({ name: "img", bytes: png, mediaType: "image/png" });
  expect((await transfers.transcriptUrl(target.thread, selector)).bytes).toEqual(png);
  expect(owner.retainedMedia).toHaveBeenCalledExactlyOnceWith("viewer", target.thread, selector);
});

it.each([1, 2])("recovers a lost file commit reply without committing or delivering twice (hops %i)", async hops => {
  const { owner, resources, links } = await topology(hops);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const commit = resources.commit.bind(resources);
  const calls = vi.spyOn(resources, "commit").mockImplementationOnce(async ref => {
    await commit(ref);
    throw new Error("reply lost");
  });
  const ref = await desktopTransfers(resources, "owner").filePush("item.bin", data);
  expect(calls).toHaveBeenCalledOnce();
  const finish = Promise.withResolvers<void>();
  const consume = () => owner.app.resources.deliverFilePush(links.at(-1)!.server, "viewer", ref, async (bytes, authorize) => {
    await finish.promise;
    authorize();
    return readFileSync(bytes.path);
  });
  const delivery = consume();
  // A late release must not invalidate a claim while the owner writes the file.
  await resources.releaseUpload(ref);
  finish.resolve();
  expect(await delivery).toEqual(data);
  await expect(consume()).rejects.toThrow();
});

it.each(["uncommitted", "cancel", "reject"] as const)("releases every unclaimed stage on %s", async fault => {
  const { owner, resources } = await topology(2);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const transfers = desktopTransfers(resources, "owner");
  const commit = resources.commit.bind(resources);
  const command = vi.fn().mockRejectedValue(new Error("dispatch rejected"));
  // Exercise one more attempt than the eight simultaneous reservations per viewer.
  const committed = vi.spyOn(resources, "commit");
  for (let i = 0; i < 9; i++) {
    const controller = new AbortController();
    committed.mockImplementationOnce(async ref => {
      if (fault === "uncommitted") throw new Error("commit not sent");
      const saved = await commit(ref);
      if (fault === "cancel") controller.abort(new Error("cancelled"));
      return saved;
    });
    await expect(pushFederationFile({ peer: "owner", transfers, command }, Buffer.from([i]), "item.bin", { signal: controller.signal }))
      .rejects.toThrow({ uncommitted: "commit not sent", cancel: "cancelled", reject: "dispatch rejected" }[fault]);
    expect(await resources.status(committed.mock.calls.at(-1)![0])).toEqual({ state: "aborted", verifiedOffset: 0n });
  }
  expect(command).toHaveBeenCalledTimes(fault === "reject" ? 9 : 0);
});

it("retains even the first ACK and hashes each sender prefix byte at most once across reconnects", async () => {
  const { owner, viewer, resources, links } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const chunk = 256 * 1024 - 24;
  const cuts = [chunk, 6 * chunk];
  const bytes = Buffer.alloc(8 * chunk + 12345, 42);
  let link: Awaited<ReturnType<typeof connect>> = links[0];
  let disconnected = 0;
  const resumed = new Set<number>();
  const updates = vi.spyOn(Hash.prototype, "update");
  try {
    const ref = await desktopTransfers(resources, "owner").filePush("item.bin", bytes, undefined, {
      progress(sent, _committed, from) {
        if (from) resumed.add(from);
        if (sent === cuts[disconnected]) {
          disconnected++;
          link.client.close();
          link.server.close();
        }
      },
      async reconnect() { link = await connect(viewer, owner); },
    });
    expect([...resumed]).toEqual(cuts);
    expect(await resources.status(ref)).toEqual({ state: "committed", verifiedOffset: ref.length });
    const scanned = updates.mock.calls.reduce((sum, [input]) => sum + (Buffer.isBuffer(input)
      && input.buffer === bytes.buffer && input.length < bytes.length ? input.length : 0), 0);
    expect(scanned).toBe(cuts.at(-1));
  } finally {
    updates.mockRestore();
  }
});

it.each([1, 4])("bounds exclusive publish attempts with %i concurrent writers of the same filename", async writers => {
  const { owner, resources, links } = await topology(1);
  owner.permissions.filePush = true;
  owner.receiving.enabled = true;
  const transfers = desktopTransfers(resources, "owner");
  const directory = join(realpathSync(owner.originRoot), "downloads");
  let attempts = 0;
  const deliver = desktopFilePush({
    deliverFilePush(session, caller, ref, publish) {
      return owner.app.resources.deliverFilePush(session, caller, ref, (bytes, authorize) =>
        publish(bytes, () => { authorize(); attempts++; }));
    },
  }, () => links[0].server, { directory: () => directory, onCompleted() {} });
  const paths: string[] = [];
  const sizes = [8, 16, 32];
  const work: number[] = [];
  for (const size of sizes) {
    while (paths.length < size) {
      const refs = [];
      for (let i = 0; i < writers; i++) {
        refs.push(await transfers.filePush("report.bin", Buffer.from([paths.length + i])));
      }
      const results = await Promise.all(refs.map(ref => deliver(viewer, ref)));
      paths.push(...results.map(result => result.path));
    }
    work.push(attempts);
  }
  expect(readdirSync(directory)).toHaveLength(paths.length);
  paths.forEach((file, i) => expect(readFileSync(file)).toEqual(Buffer.from([i])));
  for (const [i, size] of sizes.entries()) expect(work[i], JSON.stringify(work)).toBeLessThanOrEqual(4 * size);
});

it.each([1, 2])("refuses unsupported file delivery before staging over %i hop(s)", async hops => {
  const { owner, resources } = await topology(hops);
  owner.permissions.filePush = true;
  const upload = vi.spyOn(resources, "upload");
  const send = () => desktopTransfers(resources, "owner").filePush("file.bin", data);
  for (let i = 0; i < 9; i++) await expect(send()).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(upload).not.toHaveBeenCalled();
  owner.receiving.enabled = true;
  await expect(send()).resolves.toMatchObject({ purpose: "filePush" });
});

it("closes the writable stage before attempting publication", async () => {
  const { owner, resources, links } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const create = vi.spyOn(FileStagingPool.prototype, "create");
  try {
    const ref = await desktopTransfers(resources, "owner").filePush("item.bin", data);
    const disk = await create.mock.results[0].value as FileStage;
    const directory = join(owner.originRoot, "downloads");
    const deliver = desktopFilePush(owner.app.resources, () => links[0].server, { directory: () => directory, onCompleted() {} });
    vi.mocked(link).mockImplementationOnce(async () => {
      await expect(disk.read(Buffer.alloc(1), 0)).rejects.toMatchObject({ code: "EBADF" });
      throw Object.assign(new Error("link unsupported"), { code: "ENOTSUP" });
    });
    expect(readFileSync((await deliver(viewer, ref)).path)).toEqual(data);
  } finally {
    create.mockRestore();
  }
});

it("receives on a volume without hard links without replacing an existing destination", async () => {
  const { owner, resources, links } = await topology(1);
  owner.permissions.filePush = true;
  owner.receiving.enabled = true;
  const directory = join(realpathSync(owner.originRoot), "downloads");
  const onCompleted = vi.fn();
  const deliver = desktopFilePush(owner.app.resources, () => links[0].server, { directory: () => directory, onCompleted });
  const existing = join(directory, "item.bin");
  const stage = () => desktopTransfers(resources, "owner").filePush("item.bin", data);
  const ref = await stage();
  writeFileSync(existing, "existing");
  const unsupported = Object.assign(new Error("link unsupported"), { code: "ENOTSUP" });
  vi.mocked(link).mockRejectedValueOnce(unsupported);
  const result = await deliver(viewer, ref);
  expect(result.path).toMatch(/PwrAgent-[^/\\]+[/\\]item\.bin$/);
  expect(readFileSync(existing, "utf8")).toBe("existing");
  expect(readFileSync(result.path)).toEqual(data);
  expect(onCompleted).toHaveBeenCalledExactlyOnceWith("viewer", result);
  const next = await stage();
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("disk failure"), { code: "EIO" }));
  await expect(deliver(viewer, next)).rejects.toMatchObject({ code: "EIO" });
  expect(onCompleted).toHaveBeenCalledOnce();
  expect(readdirSync(directory).filter(name => name.startsWith(".pwragent-transfer-"))).toEqual([]);
});

it("resumes a downstream interruption and reports waiting before reconnect", async () => {
  const { owner, resources, links, lastHop } = await topology(2);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const bytes = Buffer.alloc(1500000, 33);
  const source = join(owner.originRoot, "source.bin");
  writeFileSync(source, bytes);
  const states: string[] = [];
  let dropped = false;
  let last = links[1].server;
  await pushFederationFile({ peer: "owner", transfers: desktopTransfers(resources, "owner"),
    async command(request) {
      if (request.tag !== "file.push") throw Error("wrong command");
      const result = await owner.app.resources.deliverFilePush(last, "viewer", request.typedInput.ref,
        async payload => ({ path: "file", sizeBytes: payload.length, sha256: hash(readFileSync(payload.path)).toString("hex") }));
      return { ...request, outcome: "completed", result } as unknown as Receipt;
    },
  }, source, "file", { onTransferProgress(update) {
    if (states.at(-1) !== update.link) states.push(update.link);
    if (!dropped && update.bytesCommitted >= 1048576) {
      dropped = true;
      links[1].client.close();
      links[1].server.close();
    }
  } }, async () => {
    expect(states.at(-1)).toBe("waiting");
    last = (await connect(lastHop, owner)).server;
  });
  expect(states).toEqual(["connected", "waiting", "connected"]);
  expect(links[0].client.signal.aborted).toBe(false);
});

it("recovers an unclaimed commit after replacing the transport", async () => {
  const { owner, viewer, resources, links } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const commit = resources.commit.bind(resources);
  const calls = vi.spyOn(resources, "commit").mockImplementationOnce(async ref => {
    await commit(ref);
    links[0].client.close();
    links[0].server.close();
    throw Object.assign(Error("lost"), { code: E.ERR_PEER_DISCONNECTED });
  });
  let last = links[0].server;
  const ref = await desktopTransfers(resources, "owner").filePush("item.bin", data, undefined, {
    progress() {}, async reconnect() { last = (await connect(viewer, owner)).server; },
  });
  expect(await owner.app.resources.deliverFilePush(last, "viewer", ref, async stage => readFileSync(stage.path))).toEqual(data);
  expect(calls).toHaveBeenCalledOnce();
});

it("separates native disk reservations from the ordinary RAM budget", async () => {
  const { owner, resources } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const file = { direction: "upload", purpose: "filePush", name: "file.bin", target: { kind: "owner", owner: "owner" },
    digest: hash(data), mediaType: "application/octet-stream", requestedLifetime: 60000n, length: 512n * 1024n * 1024n } as const;
  await expect(resources.prepare("owner", { ...file, length: 64n * 1024n ** 3n + 1n })).rejects.toThrow();
  const { ref } = await resources.prepare("owner", file);
  const other = await resources.prepare("owner", file);
  await resources.abort(other.ref);
  await resources.abort(ref);
  await expect(resources.prepare("owner", { ...file, purpose: "turnInput", target })).rejects.toThrow();
});

it.each([true, false])("protects a resume read across the idle deadline and rearms idle on valid proof %s", async valid => {
  const { owner, resources } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const read = FileStage.prototype.read;
  const delayed = vi.spyOn(FileStage.prototype, "read").mockImplementationOnce(async function(this: FileStage, target, offset) {
    await vi.advanceTimersByTimeAsync(2000);
    await read.call(this, target, offset);
  });
  try {
    const { ref } = await resources.prepare("owner", {
      direction: "upload", purpose: "filePush", name: "file.bin", target: { kind: "owner", owner: "owner" },
      digest: hash(data), mediaType: "application/octet-stream", requestedLifetime: 120000n, length: BigInt(data.length),
    });
    await resources.upload(ref, data);
    await vi.advanceTimersByTimeAsync(29000);
    const reopen = resources.upload(ref, valid ? data : Buffer.alloc(data.length, 7), 1);
    if (valid) await reopen;
    else await expect(reopen).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(delayed).toHaveBeenCalledOnce();
    expect((await resources.status(ref)).state).toBe("transferring");
    await vi.advanceTimersByTimeAsync(30000);
    expect((await resources.status(ref)).state).toBe("aborted");
    await resources.abort(ref);
  } finally {
    delayed.mockRestore();
    vi.useRealTimers();
  }
});

it("keeps multi-GiB reservations on disk and removes the private stage before abort returns", async () => {
  const { owner, resources } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const file = { direction: "upload", purpose: "filePush", name: "file.bin", target: { kind: "owner", owner: "owner" },
    digest: hash(data), mediaType: "application/octet-stream", requestedLifetime: 60000n, length: 5n * 1024n ** 3n } as const;
  const stats = await statfs(owner.originRoot, { bigint: true });
  const space = { ...stats, bsize: 1024n ** 3n, bavail: 8n };
  vi.mocked(statfs).mockResolvedValueOnce(space);
  const { ref } = await resources.prepare("owner", file);
  // A second reservation sees the same statfs result, but the first has
  // already claimed five GiB of that free space.
  vi.mocked(statfs).mockResolvedValueOnce(space);
  await expect(resources.prepare("owner", file)).rejects.toMatchObject({ code: E.ERR_STORAGE_IO });
  const directory = join(owner.originRoot, "downloads");
  expect(readdirSync(directory)).toEqual([expect.stringMatching(/^\.pwragent-transfer-/)]);
  await resources.abort(ref);
  expect(readdirSync(directory)).toEqual([]);
  vi.mocked(statfs).mockResolvedValueOnce(space);
  const again = await resources.prepare("owner", file);
  await resources.abort(again.ref);
});

it.each([2, 4, 8])("bounds the largest sender allocation for a %i MiB path", async size => {
  const { viewer, resources } = await topology(1);
  const source = join(viewer.originRoot, "source.bin");
  writeFileSync(source, Buffer.alloc(size * 1024 * 1024));
  const transfers = desktopTransfers(resources, "owner");
  vi.spyOn(transfers, "filePush").mockRejectedValue(new Error("prepared"));
  const allocate = vi.spyOn(Buffer, "allocUnsafe");
  try {
    await expect(pushFederationFile({ peer: "owner", transfers, command: vi.fn() }, source)).rejects.toThrow("prepared");
    expect(Math.max(...allocate.mock.calls.map(([bytes]) => bytes))).toBeLessThanOrEqual(1024 * 1024);
  } finally {
    allocate.mockRestore();
  }
});

it.each(["abort", "release", "expiry", "tamper"] as const)("never publishes a discarded disk stage after %s", async fault => {
  const { owner, resources, links } = await topology(1);
  owner.permissions.filePush = owner.receiving.enabled = true;
  const directory = join(owner.originRoot, "downloads");
  const completed = vi.fn();
  const deliver = desktopFilePush(owner.app.resources, () => links[0].server, { directory: () => directory, onCompleted: completed });
  const file = { direction: "upload", purpose: "filePush", name: "file.bin", target: { kind: "owner", owner: "owner" },
    digest: hash(data), mediaType: "application/octet-stream", requestedLifetime: 60000n, length: BigInt(data.length) } as const;
  if (fault === "expiry") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const { ref } = await resources.prepare("owner", file);
    await resources.upload(ref, data);
    const [folder] = readdirSync(directory);
    const staged = join(directory, folder, "data");
    expect(readFileSync(staged)).toEqual(data);
    if (fault === "abort") await resources.abort(ref);
    else if (fault === "expiry") {
      await vi.advanceTimersByTimeAsync(60000);
      expect((await resources.status(ref)).state).toBe("expired");
      await vi.waitFor(() => expect(readdirSync(directory)).toEqual([]));
    } else {
      await resources.commit(ref);
      if (fault === "release") await resources.releaseUpload(ref);
      else writeFileSync(staged, "corrupt");
    }
    await expect(deliver(viewer, ref)).rejects.toThrow();
    expect(completed).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual([]);
  } finally {
    if (fault === "expiry") vi.useRealTimers();
  }
});

it("keeps old-framing transfers usable but rejects unrepresentable delivery receipts before staging", async () => {
  const owner = await endpoint("owner", "");
  const sender = await endpoint("viewer", "owner");
  owner.permissions.filePush = owner.receiving.enabled = true;
  await connect(sender, owner, 8191n, 2, true, false);
  const resources = sender.app.resources;
  const file = { direction: "upload", purpose: "filePush", name: "file.bin", target: { kind: "owner", owner: "owner" },
    digest: hash(data), mediaType: "application/octet-stream", requestedLifetime: 60000n, length: 2n ** 32n } as const;
  await expect(resources.prepare("owner", file)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  const saved = await desktopTransfers(resources, "owner").filePush("small.bin", Buffer.alloc(1024 * 1024));
  await resources.releaseUpload(saved);
});
