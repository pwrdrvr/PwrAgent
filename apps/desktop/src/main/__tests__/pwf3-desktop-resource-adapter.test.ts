import { pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { bindApplication } from "../federation/pwf3-application";
import { createDesktopResourceAdapter, desktopHistoryMedia, desktopThreadFileInput, desktopTransfers } from "../federation/pwf3-desktop-resource-adapter";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const data = Buffer.from("deadbeef", "hex");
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
  const grants = ["turn_input_blobs", "file_pull", "gateway_relay"];
  const app = bindApplication(policy, carrier, {
    originRoot, full: () => true, capabilities: () => grants, directory: () => [],
    resourceCheckoutProtocol: () => undefined, connected() {}, disconnected() {},
    callbacks: () => ({ onEnvelope() {} }),
    permissions: () => ({ filePull: true, filePush: false }),
    resources: createDesktopResourceAdapter({
      inbox, canRead: (viewer, thread) => viewer === "viewer" && thread.threadId === "t",
      registry: {
        resolveThread: vi.fn().mockResolvedValue({ id: "t", source: "codex", linkedDirectories: [{ path: originRoot }] }),
        readThreadTurnReplay: vi.fn(), getThreadTranscriptImageRoots: vi.fn(),
      },
    }),
    routing: { local, next: () => next, source: () => grants, revoked: () => false },
  } as unknown as Parameters<typeof bindApplication>[2]);
  onTestFinished(() => { app.dispose(); rmSync(originRoot, { recursive: true, force: true }); });
  return { originRoot, app, carrier, pem, identity: await carrier.keys.loadOrCreate(), grants, inbox };
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>;

async function connect(a: Endpoint, b: Endpoint, scopes: bigint = 768n, version = 2, resume = true) {
  const port = (peer: () => Session) => ({
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) { queueMicrotask(() => { peer().receive(bytes); done(); }); },
  });
  const ready = Promise.withResolvers<void>();
  const options = { scopes, receiveScopes: 0n, profiles: new Map([[2, version]]),
    features: Pwf3CoreFeature.CORE_NATIVE | (resume ? Pwf3CoreFeature.CORE_BULK_RESUME : 0n) };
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

async function topology(hops: number, scopes = 768n, version = 2, resume = true) {
  const owner = await endpoint("owner", "");
  const viewer = await endpoint("viewer", hops === 1 ? "owner" : "hop1");
  const links = [];
  let from = viewer;
  for (let i = 1; i <= hops; i++) {
    const to = i === hops ? owner : await endpoint("hop" + i, i + 1 === hops ? "owner" : "hop" + (i + 1));
    const link = i === hops ? await connect(from, to, scopes, version, resume) : await connect(from, to);
    links.push({ ...link, sent: vi.spyOn(link.client, "sendStream") });
    from = to;
  }
  return { owner, viewer, links, resources: viewer.app.resources };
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
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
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
  const media = desktopHistoryMedia("owner", { registry, canRead: () => true }).capture("viewer", target.thread);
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
