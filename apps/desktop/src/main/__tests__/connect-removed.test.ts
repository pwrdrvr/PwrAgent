import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { WebSocket } from "ws";
import { openViewer } from "../../../../../packages/federation/relay/viewer";
import { createConnectRoute } from "@pwragent/federation/pwf3-transport/connect-host";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const done of cleanup.splice(0)) done(); });

function identity(id?: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: id ?? "device-" + key.toString("base64url"), key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const computerId = "00000000-0000-4000-8000-000000000001";

/** The computer's phone route behind Access, on a real socket. */
async function route(pins: { id: string; key: Uint8Array; scopes: bigint }[] | (() => never), access = true) {
  const computer = identity(computerId), signal = new AbortController();
  const seen: string[] = [];
  const host = createConnectRoute({
    identity: computer, origin: "null", signal: signal.signal, dashboard: true, async handle() {},
    local: { pins: typeof pins === "function" ? pins : () => pins, pairing: () => false, observe: peer => void seen.push(peer.id), subscribe: () => () => {} },
  }, access ? { hostname: "gateway.example.com", verify: async () => true } : undefined);
  const server = createServer().on("upgrade", host.upgrade).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => { signal.abort(); server.close(); });
  /** How the computer ends the connection of this iPhone, after how many of its messages. */
  return async function closes(phone: ReturnType<typeof identity>, pairingNonce?: string) {
    const socket = new WebSocket("ws://127.0.0.1:" + (server.address() as AddressInfo).port + "/v3/fed/ws", "pwragent-fed.v3",
      { headers: { host: "gateway.example.com", "cf-access-jwt-assertion": "edge", origin: "null" } });
    const ended = new Promise<[number, string]>(done => socket.once("close", (code, reason) => done([code, String(reason)])));
    socket.on("error", () => {});
    if (!await Promise.race([once(socket, "open").then(() => true, () => false), ended.then(() => false)])) return ended;
    let sent = 0;
    const carrier = Object.assign(new EventTarget(), {
      protocol: "pwragent-fed.v3", bufferedAmount: 0, close: () => socket.close(),
      send(bytes: Uint8Array) { sent++; socket.send(bytes); },
    });
    socket.on("message", data => carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data as Buffer).buffer })));
    void openViewer({ id: computerId, label: "Studio", key: Buffer.from(computer.key).toString("base64url"),
      hostname: "gateway.example.com", protocol: 3, provisioned: true },
    { socket: carrier, key: phone.key, sign: async data => phone.sign(data), pairingNonce },
    signal.signal, () => {}, () => {}).catch(() => {});
    return [...await ended, sent > 1];
  };
}

it("tells an iPhone that was removed while away, once it has proved who it is", async () => {
  const kept = identity(), removed = identity();
  const closes = await route([{ ...kept, scopes: 7n }]);
  expect(await closes(removed)).toEqual([1008, String(WireErrorCode.ERR_PEER_REVOKED), true]);
});

it("tells the last iPhone too", async () => {
  expect(await (await route([]))(identity())).toEqual([1008, String(WireErrorCode.ERR_PEER_REVOKED), true]);
});

it("does not answer at all without Access when nothing is paired", async () => {
  expect((await (await route([], false))(identity()))[0]).toBe(1006);
});

it("never says so while it cannot tell whom it accepts, as when it stops", async () => {
  const closes = await route(() => { throw new Error("Stopping"); });
  expect((await closes(identity()))[1]).toBe("");
});
