import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { PwrDrvrConnectAccount } from "../federation/cloudflare-setup-storage";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { PwrDrvrConnect, teamName, type PwrDrvrConnectHost } from "../federation/pwrdrvr-connect";
import { fakePwrDrvrConnect } from "./fake-pwrdrvr-connect";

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
