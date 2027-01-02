import { sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { ConnectClient } from "@pwragent/federation/pwr-connect/client";
import { identityMessage, type Join } from "@pwragent/federation/pwr-connect/contract";
import { DeviceKey } from "@pwragent/federation/pwr-connect/key";
import { phoneGatewayTag, phoneOffer } from "@pwragent/federation/pwr-connect/phone";
import { openViewer } from "../../../../../packages/federation/relay/viewer";
import type { PwrDrvrConnectAccount } from "../federation/cloudflare-setup-storage";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { PwrDrvrConnect, teamName, type PhoneIngress, type PwrDrvrConnectHost } from "../federation/pwrdrvr-connect";
import { fakePwrDrvrConnect } from "./fake-pwrdrvr-connect";
import { computerId, keyPair, phoneGateway } from "./helpers/phone-gateway";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const host = (): PwrDrvrConnectHost => ({
  name: "Studio", roles: ["viewer"], identityPrivateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
  trusted: () => false, paired: () => new Set(), answer: () => Promise.reject(new Error("unused")), online: () => {},
});

async function setup() {
  const service = await fakePwrDrvrConnect();
  const saved: (PwrDrvrConnectAccount | undefined)[] = [];
  const opened: string[] = [];
  const lines: unknown[] = [];
  const settings = { origin: service.origin };
  const create = (approve = true) => new PwrDrvrConnect({
    load: async () => saved.at(-1),
    save: async account => { saved.push(account); },
    openExternal: async url => {
      opened.push(url);
      if (approve) await service.approve(url);
    },
    origin: () => settings.origin,
    log: (...line) => { lines.push(line); },
  });
  const connect = create();
  cleanup.push(() => service.stop(), () => connect.detach());
  const online = (target = connect) => vi.waitFor(async () => expect((await target.status()).presence).toBe("online"));
  return { service, saved, opened, lines, settings, create, connect, online };
}

it("signs in, goes online, and is still signed in after a restart", async () => {
  const { service, saved, lines, create, connect, online } = await setup();
  await connect.attach(host());
  expect(await connect.status()).toMatchObject({ account: "signed_out", presence: "stopped", computers: [] });
  expect(connect.iceServers).toEqual([]);
  expect(service.requests).toEqual([]);
  await connect.signIn();
  await online();
  await vi.waitFor(async () => expect(await connect.status()).toMatchObject({
    account: "signed_in", team: "Example Robotics", manageUrl: service.origin + "/dashboard", computers: [{ name: "Studio", self: true, online: true, paired: false }],
  }), { timeout: 4000 });
  expect(connect.iceServers).toHaveLength(1);
  connect.detach();
  expect(connect.available).toBe(false);
  const next = create();
  cleanup.push(() => next.detach());
  await next.attach(host());
  await online(next);
  const { privateKeyPem, login } = saved.at(-1)!;
  for (const secret of [privateKeyPem, login!.refreshToken, "access-"]) expect(JSON.stringify(lines)).not.toContain(secret);
}, 15000);

it("keeps the device key when signing out, and forgets it only when the service removed the computer", async () => {
  const { service, saved, connect, online } = await setup();
  await connect.attach(host());
  await connect.signIn();
  await online();
  const first = saved.at(-1)!.privateKeyPem;
  await connect.signOut();
  expect(saved.at(-1)).toEqual({ origin: service.origin, privateKeyPem: first, login: undefined });
  expect(service.requests.at(-1)).toBe("POST /oauth/revoke");
  expect(connect.available).toBe(false);
  await connect.signIn();
  expect(saved.at(-1)).toMatchObject({ privateKeyPem: first, login: {} });
  await connect.signOut();

  service.refusals.push("invalid_grant");
  await connect.signIn();
  expect(await connect.status()).toMatchObject({ account: "signed_out", notice: "sign_in_failed" });
  expect(saved.at(-1)!.privateKeyPem).toBe(first);

  service.refusals.push("device_revoked");
  await connect.signIn();
  expect(await connect.status()).toMatchObject({ account: "signed_out", notice: "device_revoked" });
  await connect.signIn();
  expect(saved.at(-1)!.login).toBeDefined();
  expect(saved.at(-1)!.privateKeyPem).not.toBe(first);
  expect((await connect.status()).notice).toBeUndefined();
}, 15000);

it("shows that the service ended the login, without losing the key", async () => {
  const { service, saved, create, connect, online } = await setup();
  await connect.attach(host());
  await connect.signIn();
  await online();
  connect.detach();
  service.refusals.push("invalid_grant");
  const next = create();
  cleanup.push(() => next.detach());
  await next.attach(host());
  await vi.waitFor(async () => expect(await next.status()).toMatchObject({ account: "signed_out", notice: "signed_out" }));
  expect(next.available).toBe(false);
  expect(saved.at(-1)).toMatchObject({ privateKeyPem: saved[0]!.privateKeyPem, login: undefined });
}, 15000);

it("cancels a sign-in that waits for the browser, and leaves nothing behind", async () => {
  const { opened, saved, create } = await setup();
  const connect = create(false);
  await connect.attach(host());
  const signing = connect.signIn();
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  expect(connect.signInUrl).toBe(opened[0]);
  expect((await connect.status()).account).toBe("signing_in");
  await expect(connect.signIn()).rejects.toThrow("already open");
  connect.cancelSignIn();
  await signing;
  const status = await connect.status();
  expect(status.account).toBe("signed_out");
  expect(status.notice).toBeUndefined();
  expect(saved.filter(account => account?.login)).toEqual([]);
}, 15000);

it("does not come online for a runtime that stopped while the account was loading", async () => {
  const { service, create, connect } = await setup();
  await connect.signIn();
  const slow = create();
  const attaching = slow.attach(host());
  slow.detach();
  await attaching;
  expect(slow.available).toBe(false);
  expect(service.online).toBe(0);
}, 15000);

it("never sends a login to another service", async () => {
  const { settings, connect } = await setup();
  const other = await fakePwrDrvrConnect();
  cleanup.push(() => other.stop());
  await connect.signIn();
  settings.origin = other.origin;
  await connect.attach(host());
  expect(await connect.status()).toMatchObject({ account: "signed_out", origin: other.origin });
  expect(other.requests).toEqual([]);
}, 15000);

it("shows the name a team chose, and never a label the service made up", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const hex = (length: number) => fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: length, maxLength: 32 });
  const space = fc.constantFrom("", " ", "\n");
  const made = fc.oneof(
    fc.constantFrom("", id, "Personal workspace", "personal space", "Personal", "Unnamed workspace"),
    fc.uuid(), hex(16), hex(16).map(text => "a-" + text),
  );
  fc.assert(fc.property(made, space, space, (name, before, after) => {
    expect(teamName({ id, name: before + name + after })).toBeUndefined();
  }));
  // Names people type, among them ones that only resemble a generated label.
  for (const name of ["Example Robotics", "Personal Robotics Ltd", "Cafe", "a-team", "decade", "Workspace 9"]) {
    expect(teamName({ id, name: ` ${name} ` })).toBe(name);
  }
});

/** An iPhone's steps, with the shipped page client on the relay. */
async function phoneClient(origin: string) {
  const [phone, device] = [keyPair(), DeviceKey.generate()];
  const client = new ConnectClient({ origin, key: device });
  const { workspace } = await client.signIn({ grant_type: "authorization_code" });
  await client.enroll({ name: "iPhone", platform: "ios", roles: ["viewer"] });
  const vouch = (signer = phone) => phoneOffer(sign(null, identityMessage({
    origin, product: "pwragent", workspace: workspace.id, deviceId: device.id, publicKey: phone.raw.toString("base64url"),
  }), signer.privateKey));
  const find = async (key: Buffer) => (await client.devices()).find(entry => entry.capabilities.includes(phoneGatewayTag(key)));
  async function offer(key: Buffer, capabilities = vouch()) {
    const { id } = await client.offer((await find(key))!.deviceId, capabilities);
    return vi.waitFor(async () => {
      const session = await client.session(id);
      expect(session.state).not.toBe("pending");
      return session;
    });
  }
  async function open(join: Join, key: Buffer) {
    const socket = new WebSocket(join.url, ["pwrconnect.session.v1", "pwrconnect-ticket." + join.ticket]);
    cleanup.push(() => socket.terminate());
    const present = Promise.withResolvers<void>();
    const carrier = Object.assign(new EventTarget(), { protocol: "pwragent-fed.v3", bufferedAmount: 0, close: () => socket.close(),
      send: (bytes: Uint8Array) => socket.send(bytes) });
    socket.on("message", (data: Buffer, binary) => {
      if (!binary) { if ((JSON.parse(data.toString()) as { present?: boolean }).present) present.resolve(); }
      else carrier.dispatchEvent(data.length === 2 ? new Event("close") : new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
    });
    socket.on("close", () => carrier.dispatchEvent(new Event("close")));
    const closed = vi.fn();
    await present.promise;
    const viewer = await openViewer({ id: computerId, label: "Studio", key: key.toString("base64url"),
      hostname: "gateway.example.com", protocol: 3, provisioned: true },
    { socket: carrier, key: phone.raw, sign: async data => sign(null, data, phone.privateKey) }, new AbortController().signal, () => {}, closed);
    return { viewer, closed };
  }
  return { phone, client, vouch, find, offer, open };
}

it("lets an approved iPhone in through the account, and no other device of it", async () => {
  const { service, connect, online } = await setup();
  const { computer, approved, ingress, sessions, refresh } = phoneGateway();
  let phones: PhoneIngress | undefined;
  await connect.attach({ ...host(), roles: ["host", "viewer"], phones: () => phones });
  await connect.signIn();
  await online();
  const { phone, client, vouch, find, offer, open } = await phoneClient(service.origin);
  // Without the operator's choice the directory says nothing about phones.
  expect(await find(computer.raw)).toBeUndefined();
  phones = ingress;
  connect.phonesChanged();
  await vi.waitFor(async () => expect(await find(computer.raw)).toBeDefined());

  // Signed in to the same account, but not approved here.
  expect(await offer(computer.raw)).toMatchObject({ state: "ended", endedReason: "declined" });
  approved.push(phone.raw);
  expect(await offer(computer.raw, vouch(keyPair()))).toMatchObject({ endedReason: "declined" });
  expect(await offer(computer.raw, ["federation"])).toMatchObject({ endedReason: "declined" });
  expect(await offer(computer.raw, ["phone"])).toMatchObject({ endedReason: "declined" });
  expect(sessions).toEqual([]);
  expect(service.rooms.every(room => !room.sockets.size)).toBe(true);

  const session = await offer(computer.raw);
  expect(session).toMatchObject({ state: "accepted", granted: ["phone"] });
  const { viewer, closed } = await open(await client.join(session.id), computer.raw);
  expect(viewer.scopes).toBe(15);
  expect(viewer.dashboard).toBe(true);
  expect(sessions[0]!.authenticatedConnectIngress).toBe(true);

  approved.length = 0;
  refresh();
  await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  expect(await offer(computer.raw)).toMatchObject({ endedReason: "declined" });

  approved.push(phone.raw);
  const again = await offer(computer.raw);
  const second = await open(await client.join(again.id), computer.raw);
  service.end("revoked");
  await vi.waitFor(() => expect(second.closed).toHaveBeenCalled());
  expect(sessions[1]!.signal.aborted).toBe(true);

  phones = undefined;
  connect.phonesChanged();
  await vi.waitFor(async () => expect(await find(computer.raw)).toBeUndefined());
}, 15000);

const ingress: PhoneIngress = { tag: "phone.0123456789abcdef0123456789", keys: () => [], answer: () => Promise.reject(new Error("unused")) };
/** Holds each enrollment until it is let go. */
function holdEnrollments() {
  const real = globalThis.fetch, told: string[][] = [], gates: (() => void)[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (String(input).endsWith("/v1/device")) {
      told.push((JSON.parse(init.body as string) as { capabilities: string[] }).capabilities);
      await new Promise<void>(resolve => gates.push(resolve));
    }
    return real(input, init);
  });
  cleanup.push(() => vi.unstubAllGlobals());
  return { told, release: () => gates.shift()!() };
}

it.each(["opened", "closed"])("tells the service about a phone gateway that %s while it was being told", async change => {
  const { create, connect, online } = await setup();
  await connect.signIn();
  let phones = change === "opened" ? undefined : ingress;
  const next = create(), { told, release } = holdEnrollments();
  cleanup.push(() => next.detach());
  await next.attach({ ...host(), phones: () => phones });
  await vi.waitFor(() => expect(told).toHaveLength(1));
  phones = phones ? undefined : ingress;
  next.phonesChanged();
  release();
  await vi.waitFor(() => expect(told).toHaveLength(2));
  expect(told[1].includes(ingress.tag)).toBe(change === "opened");
  release();
  await online(next);
}, 15000);

it("leaves no try waiting after it was detached", async () => {
  const { service, connect, online } = await setup();
  let phones: PhoneIngress | undefined;
  await connect.attach({ ...host(), phones: () => phones });
  await connect.signIn();
  await online();
  const waits = new Map<unknown, number>(), { setTimeout: set, clearTimeout: clear } = globalThis;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
    const timer = set(run, ms);
    waits.set(timer, ms);
    return timer;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(timer => {
    waits.delete(timer);
    clear(timer);
  });
  cleanup.push(() => vi.restoreAllMocks());
  const minute = () => [...waits.values()].filter(ms => ms === 60_000).length;
  service.failures.set("PUT /v1/device", [{ status: 500, error: "server_error" }]);
  phones = ingress;
  connect.phonesChanged();
  await vi.waitFor(() => expect(minute()).toBe(1));
  connect.detach();
  expect(minute()).toBe(0);
}, 15000);
