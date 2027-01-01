import { execFile, execFileSync, spawn } from "node:child_process";
import { sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { openViewer } from "../packages/federation/relay/viewer";
import { openLink } from "../packages/federation/src/pwf3-quic/link-process";
import { RecordPipe } from "../packages/federation/src/pwf3-quic/record-pipe";
import { RelayPace } from "../packages/federation/src/pwf3-transport/shared-relay";
import { phoneGatewayTag } from "../packages/federation/src/pwr-connect/phone";
import { fakePwrDrvrConnect } from "../apps/desktop/src/main/__tests__/fake-pwrdrvr-connect";
import { computerId, keyPair, phoneGateway } from "../apps/desktop/src/main/__tests__/helpers/phone-gateway";
import { generateFederationIdentityKeyPair } from "../apps/desktop/src/main/federation/federation-identity";
import { PwrDrvrConnect } from "../apps/desktop/src/main/federation/pwrdrvr-connect";

const WebSocket = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("ws");
const path = file => fileURLToPath(new URL(file, import.meta.url));
const seed = privateKey => privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");

/**
 * With PWRAPPS_CHECKOUT, a PwrApps checkout with its dependencies, the real
 * service answers, started by `pnpm run connect:dev` on this origin.
 */
const checkout = process.env.PWRAPPS_CHECKOUT, realOrigin = "http://127.0.0.1:8790";
async function real() {
  const answer = async url => (await promisify(execFile)("pnpm", ["run", "--silent", "connect:dev", "approve", url, "alice"], { cwd: checkout })).stdout.trim();
  return { origin: realOrigin, stop() {}, callback: answer, approve: async url => { await fetch(await answer(url)); } };
}

// The phone's own Connect client, built for this Mac.
describe.skipIf(process.platform !== "darwin")("Connect.swift", () => {
  let root, program;
  const cleanup = [];
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ios-connect-"));
    mkdirSync(root, { recursive: true });
    program = join(root, "connect");
    // swiftc takes top-level code only from a file with this name.
    writeFileSync(join(root, "main.swift"), readFileSync(path("fixtures/ios-connect-main.swift")));
    // With PWRAGENT_LINK, the folder of a libpwragent_link.a for this Mac, the shipped QUIC is in it.
    const link = process.env.PWRAGENT_LINK ? ["-D", "PWRAGENT_DIRECT", "-D", "PWRAGENT_LOOPBACK", "-I", path("../apps/ios/link/include"), "-L", process.env.PWRAGENT_LINK] : [];
    execFileSync("swiftc", [path("../apps/ios/Connect.swift"), path("../apps/ios/Direct.swift"), join(root, "main.swift"), ...link, "-o", program]);
  }, 120000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

  /** One run of the app. A call answers with its result, or fails with the word that the page would get. */
  function app(origin, direct = "") {
    const child = spawn(program, [origin, direct], { stdio: ["pipe", "pipe", "inherit"] });
    const waiting = new Map();
    let n = 0;
    createInterface({ input: child.stdout }).on("line", line => {
      const { n, ok, error } = JSON.parse(line), { resolve, reject } = waiting.get(n);
      waiting.delete(n);
      if (error === undefined) resolve(ok); else reject(new Error(error));
    });
    // A page can still say goodbye to an app that the test has ended.
    child.stdin.on("error", () => {});
    cleanup.push(() => child.kill());
    const call = (what, extra) => {
      const id = String(++n), done = Promise.withResolvers();
      waiting.set(id, done);
      child.stdin.write(JSON.stringify({ n: id, do: what, ...extra }) + "\n");
      return done.promise;
    };
    return { call, child, status: async () => JSON.parse(await call("status")) };
  }

  async function signedIn(service, direct) {
    const phone = app(service.origin, direct);
    expect(await phone.status()).toEqual({ signedIn: false });
    expect(await phone.call("finish", { url: await service.callback(await phone.call("begin")) })).toBe("done");
    return phone;
  }

  /** The computer: the shipped Connect client and phone route, with one approved phone. */
  async function computer(service, quic, gateway = phoneGateway(quic)) {
    const key = keyPair();
    gateway.approved.push(key.raw);
    let account;
    const connect = new PwrDrvrConnect({
      load: async () => account, save: async next => { account = next; }, openExternal: service.approve, origin: () => service.origin, log() {},
    });
    cleanup.push(() => connect.detach());
    await connect.attach({
      name: "Studio", roles: ["host", "viewer"], identityPrivateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
      trusted: () => false, paired: () => new Set(), answer: () => Promise.reject(new Error("unused")), online() {}, phones: () => gateway.ingress,
    });
    await connect.signIn();
    await vi.waitFor(async () => expect((await connect.status()).presence).toBe("online"), { timeout: 5000 });
    return { ...gateway, key, connect };
  }

  /** The page's side: the shipped viewer over the app's bridge. */
  function page(phone, gateway, key = gateway.key) {
    const id = crypto.randomUUID(), closed = Promise.withResolvers();
    const carrier = Object.assign(new EventTarget(), {
      protocol: "pwragent-fed.v3", bufferedAmount: 0,
      close() { gone = true; void phone.call("close", { id }); carrier.dispatchEvent(new Event("close")); },
      send(bytes) {
        // One that ended before the viewer listened says so again.
        if (gone) return carrier.dispatchEvent(new Event("close"));
        sending = sending.then(() => phone.call("send", { id, data: Buffer.from(bytes).toString("base64") }));
        sending.catch(() => {});
      },
    });
    let sending = Promise.resolve(), tell, gone = false;
    const log = [];
    async function read() {
      try {
        for (;;) {
          const next = await phone.call("next", { id }), [kind, first, second] = next.split(":");
          log.push(kind === "direct" || kind === "signal" ? kind + ":" + first : "record");
          if (kind === "direct") continue;
          if (kind === "signal") {
            tell?.(Number(first), new Uint8Array(Buffer.from(second, "base64")));
            continue;
          }
          const bytes = Buffer.from(next, "base64");
          carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
        }
      } catch (error) {
        gone = true;
        closed.resolve(error.message);
        carrier.dispatchEvent(new Event("close"));
      }
    }
    return {
      id, closed: closed.promise,
      log,
      async open() {
        const state = await phone.call("open", { id, key: gateway.computer.raw.toString("base64url"), phone: seed(key.privateKey) });
        if (state === "ready:direct") carrier.direct = {
          ready(send) { tell = send; void phone.call("direct", { id }); },
          receive(attempt, payload) { void phone.call("signal", { id, attempt: String(attempt), data: Buffer.from(payload).toString("base64") }); },
        };
        return state;
      },
      close: () => phone.call("close", { id }),
      view() {
        void read();
        return openViewer({ id: computerId, label: "Studio", key: gateway.computer.raw.toString("base64url"), hostname: "studio.example.com", protocol: 3, provisioned: true },
          { socket: carrier, key: key.raw, sign: async data => sign(null, data, key.privateKey) }, new AbortController().signal, () => {}, () => {});
      },
    };
  }

  async function start() {
    if (checkout) return real();
    const service = await fakePwrDrvrConnect();
    cleanup.push(() => service.stop());
    return service;
  }

  it("signs in, reaches the computer through the relay, and is refused at once when it is no longer approved", async () => {
    const service = await start();
    const [phone, gateway] = await Promise.all([signedIn(service), computer(service)]);
    expect(await phone.status()).toMatchObject({ signedIn: true, workspace: expect.any(String), since: expect.any(Number) });
    const first = page(phone, gateway);
    await vi.waitFor(async () => expect(await first.open()).toBe("ready"), { timeout: 5000 });
    const viewer = await first.view();
    expect(viewer.scopes).toBe(15);
    expect(viewer.dashboard).toBe(true);
    await vi.waitFor(() => expect(gateway.sessions[0]?.authenticatedConnectIngress).toBe(true));

    // Another phone of the same account, which this computer never approved.
    await expect(page(phone, gateway, keyPair()).open()).rejects.toThrow("access:connect-declined");

    gateway.approved.length = 0;
    gateway.refresh();
    expect(await first.closed).toBe("access-removed");
    await expect(page(phone, gateway).open()).rejects.toThrow("access:connect-declined");
  }, 60000);

  it("ends its connections when it signs out, and stays signed in over a restart", async () => {
    const service = await start();
    const [phone, gateway] = await Promise.all([signedIn(service), computer(service)]);
    const again = app(service.origin);
    await again.call("restore", { data: await phone.call("store") });
    expect(await again.status()).toMatchObject({ signedIn: true });
    const one = page(again, gateway);
    await vi.waitFor(async () => expect(await one.open()).toBe("ready"), { timeout: 5000 });
    await one.view();
    await again.call("signOut");
    expect(await one.closed).toBe("access:cancelled");
    expect(await again.status()).toEqual({ signedIn: false });
    await expect(page(again, gateway).open()).rejects.toThrow("access:connect-sign-in");
    await vi.waitFor(() => expect(gateway.sessions[0].signal.aborted).toBe(true), { timeout: 5000 });
  }, 60000);

  it("names a computer by the same tag, and paces like the desktop", async () => {
    const phone = app("http://127.0.0.1:1");
    const { raw } = keyPair();
    expect(await phone.call("tag", { data: raw.toString("base64") })).toBe(phoneGatewayTag(raw));
    await fc.assert(fc.asyncProperty(fc.integer({ min: 20000, max: 4_000_000 }),
      fc.array(fc.tuple(fc.integer({ min: 1, max: 65559 }), fc.integer({ min: 0, max: 400 })), { minLength: 1, maxLength: 60, size: "max" }), async (rate, steps) => {
        let now = 0;
        const pace = new RelayPace(rate, () => now);
        const expected = steps.map(([size, ms]) => { now += ms; return pace.take(size); });
        const waits = JSON.parse(await phone.call("pace", { id: String(rate), data: JSON.stringify(steps) }));
        waits.forEach((wait, i) => expect(wait).toBeCloseTo(expected[i], 3));
      }), { numRuns: 5 });
  });

  // The service counts offers in fixed hours, 120 in each, and then refuses for the rest of the hour.
  it("stays below the service's offers in any hour however often iOS ends the app, and never waits long for the next", async () => {
    const phone = app("http://127.0.0.1:1"), hour = 3_600_000;
    let dry = 0;
    await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom(1, 500, 4000, 20_000, 60_000, 300_000), fc.integer({ min: 1, max: 80 }), fc.boolean()), { minLength: 1, maxLength: 12, size: "max" }), async runs => {
      let now = 0;
      const ended = new Set();
      const times = runs.flatMap(([gap, count, end]) => {
        if (end) ended.add(now + gap);
        return Array.from({ length: count }, () => now += gap);
      });
      const answers = JSON.parse(await phone.call("budget", { data: JSON.stringify(times.map(at => ended.has(at) ? -at : at)) }));
      const sent = times.filter((_, i) => answers[i]);
      for (const [i, from] of sent.entries()) expect(sent.slice(i).filter(at => at < from + hour).length).toBeLessThan(115);
      for (const [i, at] of times.entries()) {
        if (answers[i]) continue;
        dry++;
        // A wait has an end: 72 seconds after the last one that went out.
        expect(at - sent.findLast(one => one < at)).toBeLessThanOrEqual(72_000);
      }
      if (times.length <= 60) expect(sent).toHaveLength(times.length);
    }), { numRuns: 5 });
    expect(dry).toBeGreaterThan(0);
  });

  describe.skipIf(checkout)("with a service that fails", () => {
    it("tells an iPhone that was removed while it was away", async () => {
      const service = await start(), phone = await signedIn(service), gateway = await computer(service);
      gateway.removed.push(gateway.approved.pop());
      const one = page(phone, gateway);
      await vi.waitFor(async () => expect(await one.open()).toBe("ready"), { timeout: 5000 });
      await expect(one.view()).rejects.toThrow();
      expect(await one.closed).toBe("access-removed");
      expect(gateway.sessions).toEqual([]);
    }, 30000);

    it("finds a computer that moved to another installation while the old one stays online", async () => {
      const service = await start(), phone = await signedIn(service), old = await computer(service);
      await vi.waitFor(async () => { const one = page(phone, old); await one.open(); await one.close(); }, { timeout: 5000 });
      old.approved.length = 0;
      const now = await computer(service, undefined, { ...phoneGateway(), computer: old.computer });
      now.ingress.tag = old.ingress.tag;
      const moved = { ...now, computer: old.computer };
      old.ingress.tag = "phone.elsewhere";
      old.connect.phonesChanged();
      now.connect.phonesChanged();
      await expect(page(phone, moved).open()).rejects.toThrow("access:connect-declined");
      await vi.waitFor(async () => expect(await page(phone, moved).open()).toBe("ready"), { timeout: 5000 });
    }, 30000);

    it("spends no offers without end, and tells a spent one from a network that was not there", async () => {
      const service = await start(), phone = await signedIn(service), gateway = await computer(service);
      const spent = () => service.requests.filter(line => line === "POST /v1/sessions").length;
      await vi.waitFor(async () => { const one = page(phone, gateway); await one.open(); await one.close(); }, { timeout: 5000 });
      service.lose = line => line === "POST /v1/sessions";
      await expect(page(phone, gateway).open()).rejects.toThrow("access:connect-no-answer");
      const { device } = JSON.parse(Buffer.from(JSON.parse(await phone.call("store"))["connect.login"], "base64").toString());
      service.lose = (line, from) => from === device && line.endsWith("/join");
      await expect(page(phone, gateway).open()).rejects.toThrow("access:connect-ended");
      service.lose = undefined;
      gateway.approved.length = 0;
      for (let n = 0; n < 57; n++) await expect(page(phone, gateway).open()).rejects.toThrow("access:connect-declined");
      const before = spent();
      await expect(page(phone, gateway).open()).rejects.toThrow("access:connect-waiting");
      // A network change, another computer and a new view are no way around it.
      await expect(page(phone, { ...gateway, computer: keyPair() }).open()).rejects.toThrow("access:connect-waiting");
      expect(spent()).toBe(before);
      expect(before).toBeLessThanOrEqual(61);
      // iOS ended the app, and the person opened it again.
      const again = app(service.origin);
      await again.call("restore", { data: await phone.call("store") });
      await expect(page(again, gateway).open()).rejects.toThrow("access:connect-waiting");
      expect(spent()).toBe(before);
    }, 60000);

    const event = fc.record({ after: fc.constantFrom(0, 0, 1, 5, 40, 200), what: fc.oneof(
      { weight: 5, arbitrary: fc.constant("open") }, { weight: 3, arbitrary: fc.constant("close") },
      fc.constantFrom("sign out", "sign in", "remove", "approve", "end")) });

    it("leaves nothing open, and lets nothing through after a removal or a sign-out, in any order", async () => {
      const service = await start(), phone = await signedIn(service), gateway = await computer(service);
      await vi.waitFor(async () => { const one = page(phone, gateway); await one.open(); await one.close(); }, { timeout: 5000 });
      await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 3, maxLength: 14, size: "max" }), async events => {
        const pages = [], opened = [];
        for (const { after, what } of events) {
          await new Promise(done => setTimeout(done, after));
          if (what === "open") {
            const one = page(phone, gateway);
            pages.push(one);
            opened.push(one.open().then(async () => { await one.view(); }).catch(() => {}));
          } else if (what === "close") void pages.shift()?.close();
          else if (what === "sign out") await phone.call("signOut");
          else if (what === "sign in") await phone.call("finish", { url: await service.callback(await phone.call("begin")) });
          else if (what === "end") service.end("closed");
          else {
            gateway.approved.splice(0, 1, ...(what === "approve" ? [gateway.key.raw] : []));
            gateway.refresh();
            // At once, and not when the phone next says something.
            if (what === "remove") expect(gateway.sessions.every(({ signal }) => signal.aborted)).toBe(true);
          }
        }
        await phone.call("signOut");
        await Promise.all(opened);
        await vi.waitFor(() => {
          expect(gateway.sessions.every(({ signal }) => signal.aborted)).toBe(true);
          expect(service.rooms.filter(({ state }) => state !== "ended")).toEqual([]);
          // URLSession rarely keeps a connection that it was told to cancel during its handshake.
          // The service has hung up on that one, so it carries nothing and times out.
          expect(service.rooms.flatMap(({ sockets }) => [...sockets.values()]).filter(({ readyState }) => readyState === WebSocket.OPEN)).toEqual([]);
        }, { timeout: 5000 });
        // It is as good as new afterwards.
        gateway.approved.splice(0, 1, gateway.key.raw);
        await phone.call("finish", { url: await service.callback(await phone.call("begin")) });
        const last = page(phone, gateway);
        expect(await last.open()).toBe("ready");
        expect((await last.view()).scopes).toBe(15);
        await last.close();
      }), { numRuns: 5 });
    }, 60000);

    it("takes only its own sign-in's answer", async () => {
      const service = await start(), phone = app(service.origin);
      const good = new URL(await service.callback(await phone.call("begin")));
      const change = (name, value) => {
        const url = new URL(good);
        if (value === undefined) url.searchParams.delete(name); else url.searchParams.set(name, value);
        return url.href;
      };
      const wrong = [change("state", "other"), change("state"), change("iss", "https://other.example.com"), change("iss"), change("code"),
        good.href + "&state=" + good.searchParams.get("state"), good.href.replace("com.pwrdrvr.pwragent.mobile", "com.example")];
      for (const url of wrong) await expect(phone.call("finish", { url })).rejects.toThrow("access:connect-failed");
      await expect(phone.call("finish", { url: change("error", "access_denied") })).rejects.toThrow("access:connect-denied");
      expect(service.requests).toEqual([]);
      expect(await phone.status()).toEqual({ signedIn: false });
    });

    it("gets a new key after someone removed this iPhone from the account", async () => {
      const service = await start(), phone = app(service.origin);
      const url = await service.callback(await phone.call("begin"));
      const { "connect.key": first } = JSON.parse(await phone.call("store"));
      service.refusals.push("device_revoked");
      expect(await phone.call("finish", { url })).toBe("again");
      expect(await phone.call("finish", { url: await service.callback(await phone.call("begin")) })).toBe("done");
      expect(JSON.parse(await phone.call("store"))["connect.key"]).not.toBe(first);
    });

    it("keeps the sign-in through outages, a wrong clock and a lost answer, and drops it only when the service says so", async () => {
      const service = await start(), phone = await signedIn(service), gateway = await computer(service);
      const open = async () => {
        const one = page(phone, gateway);
        await one.open();
        await one.close();
        // Its goodbye is a request too, and would take the next refusal.
        await vi.waitFor(() => expect(service.rooms.every(({ state }) => state === "ended")).toBe(true));
      };
      await vi.waitFor(open, { timeout: 5000 });
      const { device } = JSON.parse(Buffer.from(JSON.parse(await phone.call("store"))["connect.login"], "base64").toString());
      // The ticket is for the service itself.
      service.relayAt = service.origin.replace("127.0.0.1", "localhost");
      await expect(open()).rejects.toThrow("access:connect-failed");
      service.relayAt = undefined;
      service.clockOffset = 3_600_000;
      service.dropTokens(device);
      await open();
      for (const refusal of ["temporarily_unavailable", "server_error"]) {
        service.dropTokens(device);
        service.refusals.push(refusal);
        await expect(open()).rejects.toThrow("access:connect-failed");
        expect(await phone.status()).toMatchObject({ signedIn: true });
        await open();
      }
      // Locked is not signed out.
      await phone.call("lock", { data: "yes" });
      await expect(phone.call("status")).rejects.toThrow("Locked");
      await expect(open()).rejects.toThrow("Locked");
      await phone.call("lock", { data: "no" });
      await open();
      service.dropTokens(device);
      service.refusals.push("invalid_grant");
      await expect(open()).rejects.toThrow("access:connect-sign-in");
      expect(await phone.status()).toEqual({ signedIn: false });
    }, 30000);

    it("says which computer cannot be reached, and leaves no session behind when it gives up", async () => {
      const service = await start(), phone = await signedIn(service);
      const gateway = phoneGateway(), key = keyPair();
      await expect(page(phone, gateway, key).open()).rejects.toThrow("access:connect-unlisted");
      const here = await computer(service);
      await vi.waitFor(async () => { const one = page(phone, here); await one.open(); await one.close(); }, { timeout: 5000 });
      await vi.waitFor(() => expect(service.rooms.every(room => room.state === "ended")).toBe(true));
      // The computer never answers this offer.
      here.connect.detach();
      await vi.waitFor(() => expect(service.online).toBe(0));
      await expect(page(phone, here).open()).rejects.toThrow("access:connect-offline");
      service.keepOnline = true;
      const slow = page(phone, here), opening = slow.open();
      opening.catch(() => {});
      await vi.waitFor(() => expect(service.rooms.at(-1).state).toBe("pending"));
      await slow.close();
      await expect(opening).rejects.toThrow("access:cancelled");
      await vi.waitFor(() => expect(service.rooms.at(-1).state).toBe("ended"));
      service.failures.set("POST /v1/sessions", [{ status: 429, error: "rate_limited" }]);
      await expect(page(phone, here).open()).rejects.toThrow("access:connect-limit");
      const asked = service.requests.length;
      await expect(page(phone, here).open()).rejects.toThrow("access:connect-limit");
      expect(service.requests).toHaveLength(asked);
    }, 30000);
  });

  const stand = { command: [process.execPath, path("../packages/federation/src/pwf3-quic/__tests__/fixture-link.mjs")] };
  // PWR_LINK_BIN is the desktop's own program. Together with PWRAGENT_LINK both ends are what ships.
  const native = process.env.PWRAGENT_LINK && process.env.PWR_LINK_BIN;
  const ends = [["stand-in", stand], ...(native ? [["native", { command: [process.env.PWR_LINK_BIN], loopback: true }]] : [])];
  const trip = async (gateway, viewer) => {
    // The session's own challenge there and back, however long it takes.
    const { signal } = gateway.sessions.at(-1);
    viewer.checkLiveness();
    await new Promise(done => setTimeout(done, 30));
    expect(signal.aborted).toBe(false);
  };

  describe.each(ends)("with a direct link (%s)", (mode, quic) => {
    it("moves the session to it, and ends at once when this iPhone is removed", async () => {
      const service = await start();
      const [phone, gateway] = await Promise.all([signedIn(service, mode), computer(service, quic)]);
      const one = page(phone, gateway);
      await vi.waitFor(async () => expect(await one.open()).toBe("ready:direct"), { timeout: 5000 });
      const viewer = await one.view();
      await vi.waitFor(async () => {
        await trip(gateway, viewer);
        expect(one.log.includes("direct:direct-lan")).toBe(true);
        // Both sides send a final marker frame on the relay before moving outbound.
        if (service.rooms) expect(service.rooms.at(-1).marked.size).toBe(2);
      }, { timeout: 15000 });
      const relayed = service.rooms?.at(-1).frames;
      const records = () => one.log.filter(entry => entry === "record").length;
      const before = records();
      for (let n = 0; n < 5; n++) await trip(gateway, viewer);
      await vi.waitFor(async () => {
        if (records() < before + 2) await trip(gateway, viewer);
        expect(records()).toBeGreaterThanOrEqual(before + 2);
      }, { timeout: 5000 });
      // One session, from start to end, and none of its records in the service.
      expect(service.rooms?.at(-1).frames).toBe(relayed);
      expect(gateway.sessions).toHaveLength(1);
      expect(viewer.scopes).toBe(15);
      // The link ends first, and only the slower relay says why.
      if (!checkout) service.relayLagMs = 300;
      gateway.approved.length = 0;
      gateway.refresh();
      expect(await one.closed).toBe("access-removed");
    }, 60000);
  });

  it("stays on the relay while no direct link comes up, and looks again", async () => {
    const service = await start();
    const [phone, gateway] = await Promise.all([signedIn(service, "faults:no-path,no-path"), computer(service, stand)]);
    const one = page(phone, gateway);
    await vi.waitFor(async () => expect(await one.open()).toBe("ready:direct"), { timeout: 5000 });
    const viewer = await one.view();
    await vi.waitFor(() => expect(gateway.pipes).toHaveLength(1), { timeout: 5000 });
    expect(gateway.pipes[0]).toHaveProperty("failed");
    await trip(gateway, viewer);
    // It does not wait for its pause when the network is another one.
    for (const attempt of [2, 3]) {
      await phone.call("network", { id: one.id });
      await vi.waitFor(async () => {
        await trip(gateway, viewer);
        expect(gateway.pipes).toHaveLength(attempt);
      }, { timeout: 4000 });
    }
    await vi.waitFor(async () => { await trip(gateway, viewer); expect(one.log).toContain("direct:direct-lan"); }, { timeout: 4000 });
    expect(gateway.sessions).toHaveLength(1);
    await one.close();
  }, 60000);

  it("ends the session when a link that carried records is lost", async () => {
    const service = await start();
    const [phone, gateway] = await Promise.all([signedIn(service, "faults:late"), computer(service, stand)]);
    const one = page(phone, gateway);
    await vi.waitFor(async () => expect(await one.open()).toBe("ready:direct"), { timeout: 5000 });
    await one.view();
    expect(await one.closed).toBe("access:connect-ended");
    expect(one.log).toContain("direct:direct-lan");
    await vi.waitFor(() => expect(gateway.sessions[0].signal.aborted).toBe(true));
    // The next connection starts on the relay again.
    const two = page(phone, gateway);
    await two.open();
    expect((await two.view()).scopes).toBe(15);
    await two.close();
  }, 60000);

  /** A computer that only carries numbered records, over the desktop's own pipe. */
  function counter(gateway) {
    const all = [];
    gateway.ingress.answer = async (_key, join) => {
      const side = { received: [], broken: false };
      all.push(side);
      const socket = new WebSocket(join.url, ["pwrconnect.session.v1", "pwrconnect-ticket." + join.ticket]);
      const ended = Promise.withResolvers(), life = new AbortController();
      side.close = () => { life.abort(); side.pipe.close(); socket.close(); ended.resolve("closed"); };
      side.pipe = new RecordPipe({
        first: true, relay: (frame, done) => socket.send(frame, { binary: true }, error => { if (!error) done(); }),
        receive: record => side.received.push(Buffer.from(record)), broken: () => { side.broken = true; side.close(); },
      });
      socket.on("message", (data, binary) => { if (binary) side.pipe.frame(data); });
      socket.on("close", () => side.close());
      socket.on("error", () => {});
      const heard = new Map();
      side.signal = (attempt, payload) => {
        if (heard.has(attempt)) return heard.get(attempt)(payload);
        if (!payload.length || !side.pipe.free) return;
        side.pipe.open();
        const early = [payload], gone = new AbortController();
        let listener;
        heard.set(attempt, next => { if (!next.length) gone.abort(); else if (listener) listener(next); else early.push(next); });
        openLink({ ...stand, role: "listen", streams: 1, channel: { signal: gone.signal, send: next => side.tell(attempt, next),
          listen(receive) { listener = receive; early.splice(0).forEach(next => receive(next)); } } }, life.signal).then(link => {
          side.pipe.attach(link.streams[0]);
          void link.closed.then(() => side.pipe.lost());
        }, () => { side.pipe.lost(); side.tell(attempt, new Uint8Array()); });
      };
      return { ended: ended.promise, close: side.close };
    };
    return all;
  }

  it("gives and takes every record once and in order, wherever the move or the loss falls", async () => {
    const service = await start();
    const key = keyPair(), gateway = phoneGateway();
    gateway.approved.push(key.raw);
    const sides = counter(gateway);
    await computer(service, undefined, gateway);
    const wait = fc.constantFrom(0, 0, 30, 60, 90);
    // The relay is paced, so only a few are of full size.
    const size = fc.oneof({ weight: 20, arbitrary: fc.constantFrom(25, 40, 3000) }, { weight: 1, arbitrary: fc.constant(65559) });
    const sends = fc.array(fc.tuple(wait, size), { minLength: 30, maxLength: 60, size: "max" });
    let moved = 0;
    await fc.assert(fc.asyncProperty(sends, sends, fc.constantFrom("stand-in", "stand-in", "faults:late", "faults:no-path"), async (up, down, mode) => {
      const phone = await signedIn(service, mode), id = crypto.randomUUID(), got = [];
      let over = false;
      const record = (n, length) => { const bytes = Buffer.alloc(length, n); bytes.writeUInt32BE(n); return bytes; };
      const nap = ms => ms ? new Promise(done => setTimeout(done, ms)) : undefined;
      await phone.call("open", { id, key: gateway.computer.raw.toString("base64url"), phone: seed(key.privateKey) });
      const side = sides.at(-1);
      side.tell = (attempt, payload) => { void phone.call("signal", { id, attempt: String(attempt), data: Buffer.from(payload).toString("base64") }).catch(() => {}); };
      const reading = (async () => {
        for (;;) {
          const next = await phone.call("next", { id }), [kind, first, second] = next.split(":");
          if (kind === "signal") side.signal(Number(first), Buffer.from(second, "base64"));
          else if (kind === "direct") moved++;
          else got.push(Buffer.from(next, "base64"));
        }
      })().catch(() => { over = true; });
      await phone.call("direct", { id });
      const talking = (async () => { for (const [n, [ms, length]] of up.entries()) { await nap(ms); await phone.call("send", { id, data: record(n, length).toString("base64") }); } })().catch(() => { over = true; });
      const answering = (async () => {
        for (const [n, [ms, length]] of down.entries()) {
          await nap(ms);
          await new Promise(done => { side.pipe.write(record(n, length), done); void reading.then(done); });
          if (over) return;
        }
      })();
      await Promise.all([talking, answering]);
      if (mode !== "faults:late") {
        await vi.waitFor(() => expect([got.length, side.received.length]).toEqual([down.length, up.length]), { timeout: 5000 });
        expect(over || side.broken).toBe(false);
      }
      for (const [seen, sent] of [[got, down], [side.received, up]]) {
        expect(seen.length).toBeLessThanOrEqual(sent.length);
        seen.forEach((bytes, n) => expect(bytes.equals(record(n, sent[n][1]))).toBe(true));
      }
      await phone.call("close", { id });
      await reading;
      phone.child.kill();
    }), { numRuns: 5 });
    expect(moved).toBeGreaterThan(0);
  }, 40000);
});
