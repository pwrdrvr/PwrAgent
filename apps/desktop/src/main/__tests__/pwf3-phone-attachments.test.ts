import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageTurnInputAttachment, turnInputAttachmentRoot } from "../app-server/turn-input-attachment-files";
import { connectOwnerPort } from "../federation/connect-owner";
import { expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import { messageCommand } from "@pwragent/federation/pwf3-client/messages";
import { resourceOperations, turnCommand } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { fields, lookupTurn, prepareTurn, tuple } from "../../../../../packages/federation/relay/viewer";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";

vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({ directories: [], threads: [{
    id: thread.id, source: thread.backend, title: "Messages", linkedDirectories: [], inbox: { inInbox: false },
  }] }),
}));

async function graph(scopes = 527n, withFiles = true, verified = true) {
  const graph = await topology(gatewayId, [ownerIds[0]], () => ({
    stageFile: vi.fn(connectOwnerPort({} as never, {} as never).stageFile),
    images: {
      refusal: async () => undefined,
      stage: async (data, mimeType) => {
        const item = await stageTurnInputAttachment({ type: "localImage", name: "image.png", mimeType, data });
        if (item.type !== "localImage") throw Error("not an image");
        return item;
      },
    },
  }));
  const { gateway, owners: [owner], reads } = graph;
  gateway.grants.set(owner!.id, 7);
  owner!.grants.set(gateway.id, 7);
  gateway.state.files = owner!.state.files = withFiles;
  const hop = await link(gateway, owner!, 17);
  const phone = await connectPhone(gateway, reads, scopes, undefined, verified);
  onTestFinished(() => { phone.close(); hop.close(); });
  return { ...graph, phone, owner: owner!, hop };
}

it.each([
  [3n, true, true, 3, undefined],
  [15n, true, true, 15, undefined],
  [527n, true, false, 15, undefined],
  [527n, false, true, 527, undefined],
  [527n, true, true, 527, 512],
] as const)("advertises only the intersection of pairing %s, owner %s and verified ingress %s", async (scopes, files, verified, paired, remote) => {
  const { phone, owner, gateway } = await graph(scopes, files, verified);
  expect(phone.viewer.scopes).toBe(paired);
  if (!verified) return;
  const page = await phone.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
  const coverage = fields(page.get(10)).get(1);
  if (!Array.isArray(coverage)) throw Error("No dashboard coverage");
  const entry = coverage.map(value => fields(value)).find(value => value.get(1) === owner.id);
  expect(entry?.get(3)).toBe(paired === 3 ? 3 : 7);
  expect(entry?.get(8)).toBe(remote);
  const selected = gateway.connectBridge.ownerThreads(phone.session, owner.id);
  expect(typeof selected === "string" ? selected : selected.grant).toBe(paired === 3 ? 3 : 15 | (remote ?? 0));
});

const target = { backend: thread.backend, threadId: thread.id };
const image = { name: "sample.png", mediaType: "image/png", bytes: Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")) };
const file = (size: number) => ({ name: "report.bin", mediaType: "application/octet-stream",
  bytes: Uint8Array.from({ length: size }, (_, i) => (97 * i + 7) & 255) });

async function storage() {
  const root = await mkdtemp(join(tmpdir(), "pwf3-phone-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "attachments");
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  expect(turnInputAttachmentRoot().startsWith(root)).toBe(true);
}

it.each([false, true])("sends mixed resources once through the encrypted viewer (routed=%s)", async routed => {
  await storage();
  const { phone, owner, gateway } = await graph();
  const selected = routed ? owner : gateway;
  const submit = vi.spyOn(selected.owner.replies!, "submit");
  const remote = routed ? owner.id : undefined;
  const writer = phone.viewer.attachments(remote);
  const source = [file(196611), image];
  const signal = AbortSignal.timeout(5000);
  const progress: number[] = [];
  const assets = await Promise.all(source.map((input, i) => writer.upload(target, input,
    { signal, progress: value => { if (!i) progress.push(value); } })));
  expect(progress).toEqual([49152, 98304, 147456, 196608, 196611]);
  expect(submit).not.toHaveBeenCalled();
  const identity = { owner: selected.id, target, requestId: randomUUID() };
  const deliver = await prepareTurn({ ...identity, created: Date.now(), text: "Look", assets, steer: true });
  const reply = await deliver(phone.viewer, remote);
  expect(reply.state).toBe("dispatched");
  expect(await lookupTurn(identity, deliver.payloadHash)(phone.viewer, remote)).toEqual(reply);
  expect(await deliver(phone.viewer, remote)).toEqual(reply);
  expect(submit).toHaveBeenCalledOnce();
  const request = submit.mock.calls[0]![1].request;
  expect(request.delivery).toBe("steer");
  expect(request.input.map(item => item.type)).toEqual(["text", "localFile", "localImage"]);
  for (const [index, item] of request.input.slice(1).entries()) {
    if (item.type !== "localFile" && item.type !== "localImage") throw Error("Missing authorized local attachment");
    expect(item.path.startsWith(turnInputAttachmentRoot())).toBe(true);
    expect((await readFile(item.path)).equals(source[index]!.bytes)).toBe(true);
  }
  expect((routed ? gateway : owner).submitted).toEqual([]);
});

it("looks up one owner's route a bounded number of times regardless of bulk chunks", async () => {
  const { phone, gateway, owner } = await graph();
  const resolve = vi.spyOn(gateway.connectBridge, "ownerThreads");
  const writer = phone.viewer.attachments(owner.id);
  const lookups = [];
  for (const count of [1, 2, 4, 8]) {
    resolve.mockClear();
    const progress = vi.fn();
    const asset = await writer.upload(target, file(count * 49152), { signal: AbortSignal.timeout(5000), progress });
    expect(progress).toHaveBeenCalledTimes(count);
    lookups.push(resolve.mock.calls.length);
    await writer.release(asset);
  }
  expect(lookups).toEqual([3, 3, 3, 3]); // prepare, open, commit
});

it.each([false, true])("recovers lost commit and turn answers on a new viewer (routed=%s)", async routed => {
  await storage();
  const { phone, gateway, owner, reads } = await graph();
  const destination = routed ? owner : gateway;
  const remote = routed ? owner.id : undefined;
  const writer = phone.viewer.attachments(remote);
  const signal = AbortSignal.timeout(5000);
  const original = phone.viewer.read.bind(phone.viewer);
  const observed: string[] = [];
  vi.spyOn(phone.viewer, "read").mockImplementation(async (...args) => {
    const response = await original(...args);
    observed.push(args[0]);
    if (args[0] === "resource.commit") {
      phone.session.close(E.ERR_PEER_DISCONNECTED);
      throw Error("commit answer lost");
    }
    return response;
  });
  const input = file(98308);
  let previous: Awaited<ReturnType<typeof writer.upload>> | undefined;
  await expect(writer.upload(target, input, { signal, pending: asset => { previous = asset; } })).rejects.toThrow("commit answer lost");
  expect(observed).toEqual(["resource.prepare", "resource.open", "resource.commit"]);
  expect(previous).toBeDefined();
  const second = await connectPhone(gateway, reads, 527n, phone.user);
  onTestFinished(second.close);
  const read = second.viewer.read.bind(second.viewer);
  const calls = vi.spyOn(second.viewer, "read").mockImplementation(async (...args) => {
    const response = await read(...args);
    if (args[0] === "command.dispatch") {
      second.session.close(E.ERR_PEER_DISCONNECTED);
      throw Error("turn answer lost");
    }
    return response;
  });
  const retry = second.viewer.attachments(remote);
  await expect(retry.upload({ ...target, threadId: "another" }, input, { signal, previous })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(retry.upload(target, { ...input, bytes: input.bytes.slice().reverse() }, { signal, previous })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  const asset = await retry.upload(target, input, { signal, previous });
  expect(asset).toEqual(previous);
  expect(calls.mock.calls.map(args => args[0])).toEqual(["resource.status"]);
  const key = { owner: destination.id, target, requestId: randomUUID() };
  const send = { ...key, created: Date.now(), text: "Once" };
  await expect(prepareTurn({ ...send, assets: [asset, asset] })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  const deliver = await prepareTurn({ ...send, assets: [asset] });
  const submit = vi.spyOn(destination.owner.replies!, "submit");
  await expect(deliver(second.viewer, remote)).rejects.toThrow("turn answer lost");
  const third = await connectPhone(gateway, reads, 527n, phone.user);
  onTestFinished(third.close);
  const replay = await lookupTurn(key, deliver.payloadHash)(third.viewer, remote);
  expect(replay.state).toBe("dispatched");
  expect(await deliver(third.viewer, remote)).toEqual(replay);
  expect(submit).toHaveBeenCalledOnce();
  const staged = submit.mock.calls[0]![1].request.input[1]!;
  if (staged.type !== "localFile") throw Error("Missing staged file");
  expect((await readFile(staged.path)).equals(input.bytes)).toBe(true);
});

it.each(["revoke", "cancel", "replace"] as const)("stops promptly on %s after owner ACK one, leaving other reads live", async event => {
  const { phone, owner, gateway, refresh } = await graph();
  const abort = new AbortController();
  const writer = phone.viewer.attachments(owner.id);
  const progress: number[] = [];
  const upload = writer.upload(target, file(156000), { signal: abort.signal, progress(value) {
    progress.push(value);
    if (event === "revoke") {
      owner.state.files = false;
      refresh();
    } else if (event === "replace") {
      gateway.grants.set(owner.id, 3);
      refresh();
    } else abort.abort();
  } });
  await expect(upload).rejects.toThrow();
  expect(progress).toEqual([49152]);
  expect(owner.submitted).toEqual([]);
  const summary = await phone.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
  expect(summary.get(10)).toBeDefined();
});

it("keeps an uncertain commit until the owner can prove it or the caller cancels", async () => {
  const { phone, owner } = await graph();
  const original = phone.viewer.read.bind(phone.viewer);
  const writer = phone.viewer.attachments(owner.id);
  let lost = true;
  const read = vi.spyOn(phone.viewer, "read").mockImplementation(async (...args) => {
    const reply = await original(...args);
    if (lost && (args[0] === "resource.commit" || args[0] === "resource.status")) throw Error("unknown commit");
    return reply;
  });
  const input = file(12345);
  const signal = AbortSignal.timeout(5000);
  let previous: Awaited<ReturnType<typeof writer.upload>> | undefined;
  await expect(writer.upload(target, input, { signal, pending: asset => { previous = asset; } })).rejects.toThrow("unknown commit");
  expect(previous).toBeDefined();
  lost = false;
  const saved = await writer.upload(target, input, { signal, previous });
  expect(read.mock.calls.filter(([method]) => method === "resource.open")).toHaveLength(1);
  expect(saved).toEqual(previous);
  await writer.release(saved);
  expect(await writer.upload(target, input, { signal, previous })).not.toEqual(previous);
});

it("a stalled phone data stream leaves control, a second stream and cancellation live", async () => {
  const { phone, gateway, owner } = await graph();
  const first = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rpc = gateway.app.resources;
  const original = rpc.phoneBytes.bind(rpc);
  vi.spyOn(rpc, "phoneBytes").mockImplementationOnce(async (...args) => {
    first.resolve();
    await resume.promise;
    if (!args[2].aborted) return original(...args);
  });
  const writer = phone.viewer.attachments(owner.id);
  const cancel = new AbortController();
  const progress = vi.fn();
  const stuck = writer.upload(target, file(98305), { signal: cancel.signal, progress });
  const outcome = expect(stuck).rejects.toMatchObject({ code: E.ERR_CANCELLED });
  try {
    await first.promise;
    const signal = AbortSignal.timeout(5000);
    const [page, asset] = await Promise.all([
      phone.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50)),
      writer.upload(target, file(1), { signal }),
    ]);
    expect(page.get(10)).toBeDefined();
    expect(asset.ref.length).toBe(1n);
    await writer.release(asset);
    cancel.abort();
    await outcome;
    expect(progress).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    cancel.abort();
  }
  expect(owner.submitted).toEqual([]);
});

it.each([false, true])("keeps staged files usable after refusing desktop busy policy on the phone (routed=%s)", async routed => {
  await storage();
  const { phone, owner, gateway } = await graph();
  const chosen = routed ? owner : gateway;
  const remote = routed ? owner.id : undefined;
  const writer = phone.viewer.attachments(remote);
  const signal = AbortSignal.timeout(5000);
  const asset = await writer.upload(target, file(318), { signal });
  const stage = chosen.owner.stageFile;
  const submit = vi.spyOn(chosen.owner.replies!, "submit");
  const command = await prepareCommand(messageCommand(
    { owner: chosen.id, target, requestId: randomUUID(), createdAtMs: BigInt(Date.now()) },
    { input: "test", resources: [asset.ref] }, { kind: "submit", busy: "reject" },
  ));
  const request = fields(encodeValue(turnCommand.dispatch, command));
  await expect(phone.viewer.read("command.dispatch", request, remote)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(submit).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();
  await writer.confirm(target, asset, signal);
  const send = await prepareTurn({ owner: chosen.id, target, requestId: randomUUID(), created: Date.now(), text: "test", assets: [asset] });
  expect((await send(phone.viewer, remote)).state).toBe("dispatched");
  expect(stage).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect((routed ? gateway : owner).submitted).toEqual([]);
});

it.each([false, true])("rejects an expired, changed or borrowed draft entry before turn admission (routed=%s)", async routed => {
  const { phone, owner, gateway, reads } = await graph();
  const chosen = routed ? owner : gateway;
  const remote = routed ? owner.id : undefined;
  const writer = phone.viewer.attachments(remote);
  const source = file(318);
  const signal = AbortSignal.timeout(5000);
  const submit = vi.spyOn(chosen.owner.replies!, "submit");
  const stage = chosen.owner.stageFile;
  const asset = await writer.upload(target, source, { signal });
  const sameAccess = await connectPhone(gateway, reads, 527n);
  onTestFinished(sameAccess.close);
  const send = await prepareTurn({ owner: chosen.id, target, requestId: randomUUID(), created: Date.now(), text: "once", assets: [asset] });
  await expect(send(sameAccess.viewer, remote)).rejects.toThrow();
  await writer.confirm(target, asset, signal);
  const changed = structuredClone(asset);
  changed.ref.name = "other.bin";
  const changedSend = await prepareTurn({ owner: chosen.id, target, requestId: randomUUID(), created: Date.now(), text: "test", assets: [changed] });
  await expect(changedSend(phone.viewer, remote)).rejects.toThrow();
  // Only a mismatch by the same caller discards that caller's stage.
  await expect(writer.confirm(target, asset, signal)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  const fresh = await writer.upload(target, source, { signal });
  const expired = await prepareTurn({ owner: chosen.id, target, requestId: randomUUID(), created: Date.now(), text: "test", assets: [fresh] });
  const now = vi.spyOn(Date, "now").mockReturnValue(Number(fresh.ref.lifetime) + 1);
  try {
    await expect(writer.confirm(target, fresh, signal)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    await expect(expired(phone.viewer, remote)).rejects.toThrow();
  } finally {
    now.mockRestore();
  }
  expect(submit).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();
});

it.each([false, true])("detects changed content and never consumes a wrong digest (routed=%s)", async routed => {
  const { phone, owner, gateway } = await graph();
  const writer = phone.viewer.attachments(routed ? owner.id : undefined);
  const signal = AbortSignal.timeout(5000);
  const source = file(65536);
  let progress = 0;
  await expect(writer.upload(target, source, { signal, progress(value) {
    progress = value;
    if (value === 49152) source.bytes[value] = 63;
  } })).rejects.toThrow();
  expect(progress).toBeGreaterThanOrEqual(49152);
  await expect(writer.upload(target, { ...source, expectedDigest: new Uint8Array(32) }, { signal })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(gateway.submitted).toEqual([]);
  expect(owner.submitted).toEqual([]);
});

it.each([false, true])("grants turn input only for a visible thread, without a generic file grant (routed=%s)", async routed => {
  const { phone, owner, gateway } = await graph();
  const selected = routed ? owner : gateway;
  const remote = routed ? owner.id : undefined;
  const calls = vi.spyOn(selected.app.resources, "phoneRequest");
  for (const purpose of ["filePush", "threadFile", "messagingAttachment"] as const) {
    const wire = encodeValue(resourceOperations["resource.prepare"].request, {
      direction: "upload", name: "part.bin", length: 100n, digest: new Uint8Array(32),
      mediaType: "application/octet-stream", purpose, requestedLifetime: 30000n,
      target: purpose === "filePush" ? { kind: "owner", owner: selected.id } : { kind: "thread", thread: target },
    });
    await expect(phone.viewer.read("resource.prepare", fields(wire), remote)).rejects.toThrow();
  }
  expect(calls).not.toHaveBeenCalled();
  const signal = AbortSignal.timeout(5000);
  const writer = phone.viewer.attachments(remote);
  const started = vi.fn();
  await expect(writer.upload({ ...target, threadId: "not-listed" }, file(512), { signal, pending: started })).rejects.toThrow();
  expect(started).not.toHaveBeenCalled();
  expect(selected.submitted).toEqual([]);
});
