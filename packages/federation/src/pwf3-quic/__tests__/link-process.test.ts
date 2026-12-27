import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { Pwf3Frame } from "../../pwf3/codec";
import { fields, type Options, type Session } from "../../pwf3-transport/session";
import { bindLanes } from "../carrier";
import { openLink, type LinkOptions, type SignalChannel, type VpnPreference } from "../link-process";

vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
const fixture = fileURLToPath(new URL("fixture-link.mjs", import.meta.url));
// Point this at a built pwr-link to run the same tests over real QUIC.
const real = process.env.PWR_LINK_BIN;
const command = (fault?: string): [string, ...string[]] => [process.execPath, fixture, ...(fault ? [fault] : [])];
const owner = new AbortController();
afterEach(() => { vi.restoreAllMocks(); });

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

function channels(change = (payload: Uint8Array) => payload) {
  const ends = [0, 1].map(() => {
    const queue: Uint8Array[] = [];
    let listener: ((payload: Uint8Array) => void) | undefined;
    return {
      deliver(payload: Uint8Array) {
        if (listener) listener(payload);
        else queue.push(payload);
      },
      listen(receive: (payload: Uint8Array) => void) {
        listener = receive;
        for (const payload of queue.splice(0)) receive(payload);
      },
    };
  });
  return [0, 1].map((side): SignalChannel => ({
    listen: ends[side]!.listen, signal: owner.signal,
    send: payload => void setImmediate(() => ends[1 - side]!.deliver(change(payload))),
  })) as [SignalChannel, SignalChannel];
}

function open(faults: [string?, string?] = [], change?: Parameters<typeof channels>[0], executable = command) {
  const ends = channels(change);
  return Promise.allSettled((["dial", "listen"] as const).map((role, side) => openLink({
    command: executable(faults[side]), role, channel: ends[side]!, timeoutMs: 10000,
  } satisfies LinkOptions, owner.signal)));
}

async function sessions(executable = command, loopback = false) {
  const ends = channels();
  const host = identity("host");
  const viewer = identity("viewer");
  const seen: Pwf3Frame[] = [];
  const base = { features: 257n, scopes: 8191n, receiveScopes: 8191n, now: () => performance.now(),
    profiles: new Map([[1, 2], [10, 1], [11, 1]]) } satisfies Partial<Options>;
  const [dial, listen] = await Promise.all((["dial", "listen"] as const).map((role, side) => openLink({
    command: executable(), role, channel: ends[side]!, loopback,
  }, owner.signal)));
  const [client, server] = await Promise.all([
    bindLanes(dial!, { ...base, identity: viewer, pins: () => [host], handle: async frame => { seen.push(frame); } }, { pin: host }),
    bindLanes(listen!, { ...base, identity: host, pins: () => [viewer], handle: async (frame, _signal, session: Session) => {
      if (frame.lane === 2) session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
    } }),
  ]);
  await vi.waitFor(() => expect([client.peerRole, server.peerRole]).not.toContain(undefined));
  return { dial: dial!, listen: listen!, client, server, seen };
}

it.each([["the fixture", command, false], ...(real ? [["real QUIC", () => [real], true]] : [])] as
  [string, () => [string, ...string[]], boolean][])("runs an authenticated session between two processes over %s",
  async (_, executable, loopback) => {
    const { dial, listen, client, server, seen } = await sessions(executable, loopback);
    expect(dial.exporter.equals(listen.exporter)).toBe(true);
    client.send({ lane: 5, frameType: 1, streamId: 5, flags: 0, payload: Buffer.alloc(200000) });
    for (let count = 0; count < 20; count++) {
      const id = client.allocateRpcId();
      client.request(id, "navigation.read", 60000, new Map<number, number | Uint8Array | boolean>(
        [[1, 0], [2, new Uint8Array(100)], [3, true]]), client.signal);
    }
    await vi.waitFor(() => expect(seen).toHaveLength(20));
    expect((await dial.stats()).udpTxBytes).toBeGreaterThan(0);
    expect(dial.path.kind).toBe("direct-lan");
    // Losing one process ends both sessions, once, with both processes gone.
    client.close();
    expect(await dial.closed).toBe("local");
    await listen.closed;
    await vi.waitFor(() => expect(server.closeCode).toBeDefined());
    await expect(dial.stats()).rejects.toThrow();
  });

it.each([[undefined, undefined], ["vpn", true]])("reports a path change without closing the session (%s)", async (fault, vpn) => {
  const [dial] = await open([fault]);
  if (dial!.status === "rejected") throw dial!.reason;
  await vi.waitFor(() => expect(dial!.value.path.changes).toBe(1));
  expect(dial!.value.path.vpn).toBe(vpn);
  dial!.value.close();
  await dial!.value.closed;
});

it.each([
  ["no-path", "no-path"], ["crash", "internal"], ["version", "protocol"], ["garbage", "protocol"],
])("fails one bounded attempt when the process reports %s", async (fault, reason) => {
  const [dial, listen] = await open([fault, fault]);
  for (const result of [dial!, listen!]) {
    expect(result.status === "rejected" && result.reason).toMatchObject({ reason });
  }
});

it("reports a missing executable as unavailable", async () => {
  const [dial] = await open([], undefined, () => ["/nonexistent/pwr-link"]);
  expect(dial!.status === "rejected" && dial!.reason).toMatchObject({ reason: "unavailable" });
});

it("rejects a peer that floods or corrupts setup messages", async () => {
  const [dial, listen] = await open([], payload => payload[0] === 2 ? Buffer.alloc(7000, 2) : payload);
  expect([dial!.status, listen!.status]).toContain("rejected");
  for (const result of [dial!, listen!]) if (result.status === "fulfilled") result.value.close();
});

it("stops the process when the owner aborts, even one that ignores close", async () => {
  const stop = new AbortController();
  const [channel] = channels();
  const attempt = openLink({ command: command("stuck"), role: "dial", channel }, stop.signal);
  setTimeout(() => stop.abort(), 200);
  await expect(attempt).rejects.toMatchObject({ reason: "aborted" });
});

it("ends a process that reports its link closed but stays alive", async () => {
  const [dial, listen] = await open(["linger"]);
  if (dial!.status === "rejected") throw dial!.reason;
  expect(await dial!.value.closed).toBe("path-lost");
  if (listen!.status === "fulfilled") await listen!.value.closed;
}, 4000);

it.each<[string, VpnPreference | undefined, boolean, VpnPreference | undefined]>([
  ["defaults to avoid when hello advertises vpn-preference", undefined, true, "avoid"],
  ["sends avoid when hello advertises vpn-preference", "avoid", true, "avoid"],
  ["sends prefer when hello advertises vpn-preference", "prefer", true, "prefer"],
  ["never sends vpnPreference to an older Dormer (default)", undefined, false, undefined],
  ["never sends vpnPreference to an older Dormer (avoid)", "avoid", false, undefined],
  ["never sends vpnPreference to an older Dormer (prefer)", "prefer", false, undefined],
])("%s", async (_name, vpnPreference, advertisesFeature, expected) => {
  const dir = mkdtempSync(join(tmpdir(), "link-vpn-pref-"));
  try {
    const ends = channels();
    const files = ["dial", "listen"].map(role => join(dir, `${role}.json`));
    const results = await Promise.all((["dial", "listen"] as const).map((role, side) => openLink({
      command: [
        process.execPath,
        fixture,
        ...(advertisesFeature ? [] : ["no-vpn-preference"]),
        `--record-start=${files[side]!}`,
      ],
      role,
      channel: ends[side]!,
      vpnPreference,
      timeoutMs: 10000,
    }, owner.signal)));
    for (const link of results) {
      link.close();
      await link.closed;
    }
    for (const file of files) {
      const start = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (expected === undefined) {
        expect(Object.hasOwn(start, "vpnPreference")).toBe(false);
      } else {
        expect(start.vpnPreference).toBe(expected);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("fails a link alone when no process can start", async () => {
  // What Node gives back when no file can be opened: no process, no pipes, and an error later.
  const nothing = new EventEmitter();
  const [channel] = channels();
  vi.mocked(spawn).mockReturnValueOnce(nothing as ReturnType<typeof spawn>);
  await expect(openLink({ command: command(), role: "dial", channel }, owner.signal)).rejects.toMatchObject({ reason: "unavailable" });
  expect(nothing.emit("error", new Error("spawn EMFILE"))).toBe(true);
});
