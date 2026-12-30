import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { validatePwf3Request, validatePwf3Response, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { DomainCommandRpc } from "../federation/pwf3-domain-command-rpc";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const prompt = "Review in order";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
type FileSpec = { name: string; bytes: Buffer; purpose: string; mediaType: string };
type Packet = { from: string; to: string; frame: Pwf3Frame };

// Delay a decrypted response after it reaches the viewer's RPC handler.
// Closing the old link must retire that handler's pending call.
function holdReply(trace: Packet[], method: "command.dispatch" | "command.receipt") {
  const held = Promise.withResolvers<() => Promise<boolean>>();
  const { handle } = DomainCommandRpc.prototype;
  const spy = vi.spyOn(DomainCommandRpc.prototype, "handle").mockImplementation(function (this: DomainCommandRpc, frame, signal, server) {
    const deliver = () => handle.call(this, frame, signal, server);
    if (server.local !== "viewer" || frame.lane !== 2 || frame.frameType !== 2) return deliver();
    const request = trace.findLast(p => p.from === "viewer" && p.frame.lane === 2
      && p.frame.frameType === 1 && p.frame.streamId === frame.streamId);
    if (!request || body(request.frame.payload).get(1) !== method) return deliver();
    spy.mockRestore();
    return new Promise<boolean>(resolve => held.resolve(() => {
      const handled = deliver();
      resolve(handled);
      return handled;
    }));
  });
  onTestFinished(() => spy.mockRestore());
  return (attempt: Promise<unknown>) => Promise.race([
    held.promise, attempt.then(() => { throw new Error("Unexpected early " + method + " reply"); }),
  ]);
}

function checkHop(trace: Packet[], files: FileSpec[], sender: string, receiver: string) {
  const positions = new Map(trace.map(({ frame }, index) => [frame, index]));
  const position = (frame: Pwf3Frame) => positions.get(frame)!;
  const outbound = trace.filter(p => p.from === sender && p.to === receiver).map(p => p.frame);
  const inbound = trace.filter(p => p.from === receiver && p.to === sender).map(p => p.frame);
  const requests = outbound.filter(f => f.lane === 2 && f.frameType === 1).map(frame => {
    const envelope = body(frame.payload);
    const method = String(envelope.get(1));
    const params = envelope.get(3)!;
    const reply = () => {
      const answer = inbound.find(f => f.lane === 2 && f.streamId === frame.streamId && f.frameType === 2
        && position(f) > position(frame))!;
      return validatePwf3Response(method, params, body(answer.payload).get(1)!);
    };
    return { method, params, reply, frame };
  });
  const calls = (method: string) => requests.filter(r => r.method === method);
  const prepares = calls("resource.prepare");
  const opens = calls("resource.open");
  const commits = calls("resource.commit");
  expect(requests.map(r => r.method)).toEqual([
    ...files.flatMap(() => ["resource.prepare", "resource.open"]),
    ...files.map(() => "resource.commit"), "resource.status", "resource.status", "command.dispatch",
  ]);
  const streams = new Set<number>();
  const refs = prepares.map(({ method, params, reply }, index) => {
    const { bytes, ...file } = files[index]!;
    const meta = { ...file, digest: digest(bytes), length: BigInt(bytes.length) };
    expect(validatePwf3Request(method, params)).toMatchObject({
      ...meta, direction: "upload", target: { kind: "thread", thread },
    });
    const { ref } = reply() as { ref: ResourceRef };
    expect(ref).toMatchObject({ ...meta, owner: "owner" });
    const open = validatePwf3Request("resource.open", opens[index]!.params) as { streamId: number };
    expect(open).toMatchObject({ ref, direction: "upload", verifiedOffset: 0n });
    streams.add(open.streamId);
    const bound = (frame: Pwf3Frame) => frame.lane === 5 && frame.streamId === open.streamId;
    const data = outbound.filter(bound);
    const barrier = data.pop()!;
    expect(barrier.frameType).toBe(4);
    expect(barrier.payload).toHaveLength(0);
    let offset = 0;
    const ends = data.map(chunk => {
      expect(chunk.frameType).toBe(2);
      const payload = Buffer.from(chunk.payload);
      expect(payload.readBigUInt64BE()).toBe(BigInt(offset));
      const raw = payload.subarray(8);
      expect(raw.length).toBeLessThanOrEqual(262_120);
      expect(raw.equals(bytes.subarray(offset, offset + raw.length))).toBe(true);
      offset += raw.length;
      return BigInt(offset);
    });
    expect(offset).toBe(bytes.length);
    const acks = inbound.filter(bound);
    const barrierAck = position(acks.at(-1)!);
    expect(barrierAck).toBeGreaterThan(position(barrier));
    expect(barrierAck).toBeLessThan(position(commits[0]!.frame));
    expect(acks.map(f => [f.frameType, Buffer.from(f.payload).readBigUInt64BE()]))
      .toEqual([...ends, ref.length].map(end => [3, end]));
    const commit = commits[index]!;
    expect(validatePwf3Request(commit.method, commit.params)).toEqual({ ref });
    expect(commit.reply()).toEqual(ref);
    return ref;
  });
  expect(outbound.filter(f => f.lane === 5 && !streams.has(f.streamId))).toEqual([]);
  expect(new Set(refs.map(ref => ref.transferId)).size).toBe(files.length);
  // Recover the final inbox commit, then rebind the earlier session-bound input.
  const statuses = calls("resource.status");
  for (const [index, ref] of [refs[2]!, refs[1]!].entries()) {
    const status = statuses[index]!;
    expect(validatePwf3Request(status.method, status.params)).toEqual({ ref });
    expect(status.reply()).toEqual({ state: "committed", verifiedOffset: ref.length });
  }
  expect(validatePwf3Request("command.dispatch", calls("command.dispatch")[0]!.params)).toMatchObject({
    tag: "turn.start", target: thread, typedInput: { input: prompt, resources: refs },
  });
  return refs;
}

it.each([false, true])("commits mixed desktop files before one ordered owner turn despite lost replies (gateway %s)", async routed => {
  // Cross one chunk boundary on the relay and keep both paths mixed.
  const firstBytes = routed ? Buffer.alloc(262_121, 0xff) : Buffer.from([0, 255, 1]);
  const files = [
    { name: "z.bin", bytes: firstBytes, purpose: "threadFile", mediaType: THREAD_FILE_MIME },
    { name: "note.txt", bytes: Buffer.from("note"), purpose: "turnInput", mediaType: "text/plain" },
    { name: "a.bin", bytes: Buffer.from([42]), purpose: "threadFile", mediaType: THREAD_FILE_MIME },
  ];
  const trace: Packet[] = [];
  const { root, client, backend, first, last, relinkOwner, reconnect, openBackend, submitTurn, legacy } =
    await network(routed, false, undefined, (to, from, frame) => trace.push({ to, from, frame }));
  const inbox = join(root, "owner", "inbox");
  const request = { ...thread, queueEntryId: "mixed", input: [
    { type: "text" as const, text: prompt },
    ...files.map(({ name, mediaType, bytes }) => {
      const path = join(root, name);
      writeFileSync(path, bytes);
      return { type: "localFile" as const, path, name, mimeType: mediaType, sizeBytes: bytes.length };
    }),
  ] };

  // At the first commit the entire batch has crossed the barriers. No
  // fragment or barrier ACK by itself may publish a file or admit the turn.
  const commit = client.resources.commit.bind(client.resources);
  vi.spyOn(client.resources, "commit").mockImplementation(async (ref, signal) => {
    if (ref.name === files[0]!.name) expect(existsSync(inbox) ? readdirSync(inbox) : []).toEqual([]);
    expect(submitTurn).not.toHaveBeenCalled();
    const saved = await commit(ref, signal);
    if (ref.name === files.at(-1)!.name) {
      if (routed) {
        last.disconnect();
        await relinkOwner();
      }
      throw new Error("Lost commit answer");
    }
    return saved;
  });

  const dispatch = holdReply(trace, "command.dispatch");
  const attempt = backend.startTurn(request);
  const stale = await dispatch(attempt);
  first.disconnect();
  await expect(attempt).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledOnce();
  const refs = checkHop(trace, files, "viewer", routed ? "gateway" : "owner");
  if (routed) expect(checkHop(trace, files, "gateway", "owner")).toEqual(refs);
  trace.length = 0;
  await reconnect();
  const receipt = holdReply(trace, "command.receipt");
  const settled = vi.fn();
  const retry = openBackend().startTurn(request).finally(settled);
  const current = await receipt(retry);
  expect(await stale()).toBe(false);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(settled).not.toHaveBeenCalled();
  expect(await current()).toBe(true);
  await expect(retry).resolves.toMatchObject({ queueStatus: "started", turnId: "next" });
  expect(trace.filter(p => p.frame.lane === 2 && p.frame.frameType === 1)
    .map(p => [p.to, body(p.frame.payload).get(1)])).toEqual([
      ...(routed ? [["gateway", "command.receipt"]] : []), ["owner", "command.receipt"],
    ]);
  expect(trace.some(p => p.frame.lane === 5)).toBe(false);
  expect(legacy).not.toHaveBeenCalled();
  expect(submitTurn).toHaveBeenCalledOnce();
  const [text, ...ordinary] = submitTurn.mock.calls[0]![0].input;
  expect(ordinary).toEqual(files.filter(f => f.purpose === "turnInput").map(({ name, mediaType, bytes }) => ({
    type: "file", name, mimeType: mediaType, data: bytes.toString("base64"), sizeBytes: bytes.length,
  })));
  const [message, blank, heading, ...records] = text!.text.split("\n");
  expect([message, blank, heading]).toEqual([prompt, "", expect.stringContaining("Thread attachments")]);
  const attached = files.filter(f => f.purpose === "threadFile");
  expect(readdirSync(inbox)).toHaveLength(attached.length);
  expect(records).toHaveLength(attached.length);
  for (const [index, line] of records.entries()) {
    const { name, bytes } = attached[index]!;
    const { path, ...metadata } = JSON.parse(line);
    expect(dirname(dirname(path))).toBe(inbox);
    expect(basename(path)).toBe(name);
    expect(metadata).toEqual({ bytes: bytes.length, sha256: digest(bytes).toString("hex") });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  }
});

it.each([false, true])("releases the whole batch on a short committed offset without dispatch (gateway %s)", async routed => {
  const releases = new Map<string, unknown[]>();
  const { root, client, backend, methods, submitTurn } = await network(routed, false, undefined, (to, _from, frame) => {
    if (frame.lane !== 2 || frame.frameType !== 1) return;
    const message = body(frame.payload);
    if (message.get(1) !== "resource.abort") return;
    const calls = releases.get(to) ?? [];
    calls.push(validatePwf3Request("resource.abort", message.get(3)!));
    releases.set(to, calls);
  });
  const path = join(root, "note.txt");
  writeFileSync(path, "ok");
  const file = { type: "localFile" as const, name: "note.txt", path, mimeType: "text/plain", sizeBytes: 2 };
  const commit = client.resources.commit.bind(client.resources);
  const committed = vi.spyOn(client.resources, "commit").mockImplementationOnce(commit).mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error("Lost commit answer");
  });
  const status = client.resources.status.bind(client.resources);
  const probe = vi.spyOn(client.resources, "status").mockImplementationOnce(async (ref, signal) => ({
    ...await status(ref, signal), verifiedOffset: ref.length - 1n,
  }));
  await expect(backend.startTurn({ ...thread, input: [
    { type: "text", text: prompt }, file, { ...file, name: "inbox.txt", mimeType: THREAD_FILE_MIME },
  ] })).rejects.toThrow("Lost commit answer");
  expect(committed).toHaveBeenCalledTimes(2);
  expect(probe.mock.calls.map(([ref]) => ref)).toEqual([committed.mock.calls[1]![0]]);
  const expected = committed.mock.calls.map(([ref]) => ({ ref, release: true }));
  for (const peer of routed ? ["gateway", "owner"] : ["owner"]) {
    expect(releases.get(peer)).toHaveLength(2);
    expect(releases.get(peer)).toEqual(expect.arrayContaining(expected));
  }
  expect(methods).not.toContain("command.dispatch");
  expect(submitTurn).not.toHaveBeenCalled();
  expect(await status(committed.mock.calls[0]![0])).toMatchObject({ state: "aborted" });
  expect(await status(committed.mock.calls[1]![0])).toEqual({ state: "committed", verifiedOffset: 2n });
});
