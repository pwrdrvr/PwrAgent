import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { validatePwf3Request, validatePwf3Response, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const prompt = "Review in order";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
type FileSpec = { name: string; bytes: Buffer; purpose: string; mediaType: string };
type Packet = { from: string; to: string; frame: Pwf3Frame };

function checkHop(trace: Packet[], files: FileSpec[], sender: string, receiver: string) {
  const outbound = trace.filter(p => p.from === sender && p.to === receiver).map(p => p.frame);
  const inbound = trace.filter(p => p.from === receiver && p.to === sender).map(p => p.frame);
  const requests = outbound.filter(f => f.lane === 2 && f.frameType === 1).map(frame => {
    const envelope = body(frame.payload);
    const method = String(envelope.get(1));
    const params = envelope.get(3)!;
    const reply = () => {
      const answer = inbound.find(f => f.lane === 2 && f.streamId === frame.streamId && f.frameType === 2)!;
      return validatePwf3Response(method, params, body(answer.payload).get(1)!);
    };
    return { method, params, reply };
  });
  const calls = (method: string) => requests.filter(r => r.method === method);
  const prepares = calls("resource.prepare");
  const opens = calls("resource.open");
  const commits = calls("resource.commit");
  expect(requests.map(r => r.method)).toEqual([
    ...files.flatMap(() => ["resource.prepare", "resource.open"]),
    ...files.map(() => "resource.commit"), "resource.status", "command.dispatch",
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
    expect(inbound.filter(bound).map(f => [f.frameType, Buffer.from(f.payload).readBigUInt64BE()]))
      .toEqual([...ends, ref.length].map(end => [3, end]));
    const commit = commits[index]!;
    expect(validatePwf3Request(commit.method, commit.params)).toEqual({ ref });
    expect(commit.reply()).toEqual(ref);
    return ref;
  });
  expect(outbound.filter(f => f.lane === 5 && !streams.has(f.streamId))).toEqual([]);
  expect(new Set(refs.map(ref => ref.transferId)).size).toBe(files.length);
  const [status] = calls("resource.status");
  expect(validatePwf3Request(status!.method, status!.params)).toEqual({ ref: refs.at(-1) });
  expect(status!.reply()).toEqual({ state: "committed", verifiedOffset: refs.at(-1)!.length });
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
  const { root, client, backend, first, reconnect, openBackend, submitTurn, legacy } =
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
    if (ref.name === files.at(-1)!.name) throw new Error("Lost commit answer");
    return saved;
  });

  const held = first.holdReply();
  const attempt = backend.startTurn(request);
  const deliver = await Promise.race([held, attempt.then(() => { throw new Error("Unexpected early dispatch reply"); })]);
  first.disconnect();
  await expect(attempt).rejects.toThrow();
  const refs = checkHop(trace, files, "viewer", routed ? "gateway" : "owner");
  if (routed) expect(checkHop(trace, files, "gateway", "owner")).toEqual(refs);
  trace.length = 0;
  await reconnect();
  await expect(openBackend().startTurn(request)).resolves.toMatchObject({ queueStatus: "started", turnId: "next" });
  deliver(); // A stale encrypted reply must not complete a second submission.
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
