import { Duplex } from "node:stream";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DBUS_MESSAGE_TYPE,
  DBusMessageFramer,
  encodeMessage,
  type DBusMessage,
  type DBusValue,
} from "../linux-dbus-wire";
import {
  openUriThroughPortal,
  portalRequestPath,
  type PortalOpenUriResult,
} from "../linux-portal-open-uri";

// The portal answers an OpenURI request with a Response signal on the
// request's handle, sent only to the connection that asked, after the method
// has returned. The client must report exactly that answer: the code on its
// own handle, never a Response for another request, never success merely
// because the call returned. It must subscribe before calling so an early
// answer is not lost, and close its connection when it stops waiting, which
// is what withdraws a request the portal has not answered.

const UNIQUE_NAME = ":1.42";
const TOKEN = "pwragent_0f1e2d3c";
const PREDICTED = portalRequestPath(UNIQUE_NAME, TOKEN);
const RENAMED = `${PREDICTED}/x7`;
const URL = "https://claude.ai/oauth/authorize?state=it's";
const PORTAL_UNIQUE_NAME = ":1.3";

type PortalBehavior =
  /** No portal on the bus: the call fails. */
  | { kind: "missing" }
  /** The portal takes the request, then sends these signals. */
  | { kind: "accepts"; handle: "predicted" | "renamed"; signals: SignalPlan[]; then: "wait" | "hang-up" };

interface SignalPlan {
  /** The request's own handle, or another request's. */
  on: "own" | "other";
  /** The portal, or another client addressing this connection. */
  from: "portal" | "intruder";
  response: number;
}

interface Scenario {
  auth: "ok" | "rejected";
  portal: PortalBehavior;
  /** Where the bus splits its output into chunks. */
  chunkSizes: number[];
  /**
   * Traffic a real bus also sends this connection, before each reply:
   * NameAcquired after Hello, a peer's method call, and replies to serials
   * the client never used. None of it may change the outcome.
   */
  noise: boolean;
}

/** What the client must report for a scenario. */
function expectedResult(scenario: Scenario): PortalOpenUriResult["kind"] | number {
  if (scenario.auth === "rejected" || scenario.portal.kind === "missing") return "failed";
  const own = scenario.portal.signals.find((signal) => signal.on === "own" && signal.from === "portal");
  if (own) return own.response;
  return scenario.portal.then === "wait" ? "no-response" : "failed";
}

class FakeSessionBus {
  readonly received: DBusMessage[] = [];
  readonly stream: Duplex;
  private authText = "";
  private authenticated = false;
  private framer = new DBusMessageFramer();
  private serial = 100;
  private output: Buffer[] = [];

  constructor(private readonly scenario: Scenario) {
    this.stream = new Duplex({
      read: () => {},
      write: (chunk: Buffer, _encoding, callback) => {
        this.receive(chunk);
        callback();
      },
    });
  }

  private receive(chunk: Buffer): void {
    if (!this.authenticated) {
      this.authText += chunk.toString("latin1");
      if (this.authText.endsWith("\r\n") && this.authText.startsWith("\0AUTH EXTERNAL ")) {
        if (this.authText.includes("BEGIN\r\n")) {
          this.authenticated = true;
        } else if (this.scenario.auth === "ok") {
          this.send(Buffer.from("OK 0123456789abcdef0123456789abcdef\r\n", "latin1"));
        } else {
          this.send(Buffer.from("REJECTED EXTERNAL\r\n", "latin1"));
        }
      }
      return;
    }
    for (const message of this.framer.push(chunk)) this.handle(message);
  }

  private handle(call: DBusMessage): void {
    this.received.push(call);
    const reply = (signature: string, body: DBusValue[]) => this.message({
      type: DBUS_MESSAGE_TYPE.methodReturn,
      flags: 1,
      replySerial: call.serial,
      destination: UNIQUE_NAME,
      signature,
      body,
    });
    if (this.scenario.noise) this.sendNoise();
    if (call.member === "Hello") {
      reply("s", [UNIQUE_NAME]);
      if (this.scenario.noise) {
        this.message({
          type: DBUS_MESSAGE_TYPE.signal,
          flags: 1,
          path: "/org/freedesktop/DBus",
          interface: "org.freedesktop.DBus",
          member: "NameAcquired",
          destination: UNIQUE_NAME,
          signature: "s",
          body: [UNIQUE_NAME],
        }, "org.freedesktop.DBus");
      }
      return;
    }
    if (call.member === "AddMatch") {
      reply("", []);
      return;
    }
    if (call.member !== "OpenURI") return;
    const { portal } = this.scenario;
    if (portal.kind === "missing") {
      this.message({
        type: DBUS_MESSAGE_TYPE.error,
        flags: 1,
        errorName: "org.freedesktop.DBus.Error.ServiceUnknown",
        replySerial: call.serial,
        destination: UNIQUE_NAME,
        signature: "s",
        body: ["The name is not activatable"],
      });
      return;
    }
    const handle = portal.handle === "predicted" ? PREDICTED : RENAMED;
    reply("o", [handle]);
    for (const signal of portal.signals) {
      this.message({
        type: DBUS_MESSAGE_TYPE.signal,
        flags: 1,
        path: signal.on === "own" ? handle : "/org/freedesktop/portal/desktop/request/1_7/other",
        interface: "org.freedesktop.portal.Request",
        member: "Response",
        destination: UNIQUE_NAME,
        signature: "ua{sv}",
        body: [signal.response, []],
      }, signal.from === "portal" ? PORTAL_UNIQUE_NAME : ":1.99");
    }
    if (portal.then === "hang-up") this.flush(() => this.stream.push(null));
  }

  private sendNoise(): void {
    this.message({
      type: DBUS_MESSAGE_TYPE.methodCall,
      flags: 0,
      path: "/",
      interface: "org.freedesktop.DBus.Peer",
      member: "Ping",
      destination: UNIQUE_NAME,
      signature: "",
      body: [],
    }, ":1.99");
    for (const replySerial of [998, 999]) {
      this.message({
        type: replySerial === 998 ? DBUS_MESSAGE_TYPE.error : DBUS_MESSAGE_TYPE.methodReturn,
        flags: 1,
        errorName: replySerial === 998 ? "org.freedesktop.DBus.Error.Failed" : undefined,
        replySerial,
        destination: UNIQUE_NAME,
        signature: "o",
        body: [RENAMED],
      }, ":1.99");
    }
  }

  private message(message: Omit<DBusMessage, "serial">, sender = PORTAL_UNIQUE_NAME): void {
    this.serial += 1;
    this.send(encodeMessage({ ...message, serial: this.serial, sender }));
  }

  private send(bytes: Buffer): void {
    this.output.push(bytes);
    this.flush();
  }

  /** Delivers queued output asynchronously, in the scenario's chunk sizes. */
  private flush(after?: () => void): void {
    const pending = Buffer.concat(this.output);
    this.output = [];
    const chunks: Buffer[] = [];
    let offset = 0;
    for (const size of this.scenario.chunkSizes) {
      if (offset >= pending.length) break;
      chunks.push(pending.subarray(offset, offset + size));
      offset += size;
    }
    if (offset < pending.length) chunks.push(pending.subarray(offset));
    setImmediate(() => {
      for (const chunk of chunks) {
        if (!this.stream.destroyed) this.stream.push(chunk);
      }
      after?.();
    });
  }
}

const signalPlan: fc.Arbitrary<SignalPlan> = fc.record({
  on: fc.constantFrom("own" as const, "other" as const),
  from: fc.constantFrom("portal" as const, "portal" as const, "intruder" as const),
  response: fc.integer({ min: 0, max: 2 }),
});

const scenario: fc.Arbitrary<Scenario> = fc.record({
  auth: fc.constantFrom("ok" as const, "ok" as const, "rejected" as const),
  portal: fc.oneof(
    fc.constant<PortalBehavior>({ kind: "missing" }),
    fc.record({
      kind: fc.constant("accepts" as const),
      handle: fc.constantFrom("predicted" as const, "renamed" as const),
      signals: fc.array(signalPlan, { maxLength: 3 }),
      then: fc.constantFrom("wait" as const, "hang-up" as const),
    }),
  ),
  chunkSizes: fc.array(fc.integer({ min: 1, max: 64 }), { maxLength: 12 }),
  noise: fc.boolean(),
});

async function run(scenario: Scenario): Promise<{ result: PortalOpenUriResult; bus: FakeSessionBus }> {
  const bus = new FakeSessionBus(scenario);
  const result = await openUriThroughPortal(URL, { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, {
    connect: () => bus.stream,
    uid: 1000,
    token: TOKEN,
    callTimeoutMs: 1000,
    responseTimeoutMs: 1,
  });
  return { result, bus };
}

describe("openUriThroughPortal", () => {
  it("reports the portal's own answer, and closes the connection when done", async () => {
    await fc.assert(fc.asyncProperty(scenario, async (generated) => {
      const { result, bus } = await run(generated);

      const expected = expectedResult(generated);
      if (typeof expected === "number") expect(result).toEqual({ kind: "responded", response: expected });
      else expect(result.kind).toBe(expected);
      expect(bus.stream.destroyed).toBe(true);

      if (generated.auth === "rejected") {
        expect(bus.received).toEqual([]);
        return;
      }
      const calls = bus.received.map((message) => message.member);
      // Subscribed to the predicted handle before calling.
      expect(calls.slice(0, 3)).toEqual(["Hello", "AddMatch", "OpenURI"]);
      expect(bus.received[1]!.body).toEqual([
        `type='signal',interface='org.freedesktop.portal.Request',member='Response',path='${PREDICTED}'`,
      ]);
      expect(bus.received[2]).toMatchObject({
        destination: "org.freedesktop.portal.Desktop",
        path: "/org/freedesktop/portal/desktop",
        interface: "org.freedesktop.portal.OpenURI",
        signature: "ssa{sv}",
        body: ["", URL, [["handle_token", { signature: "s", value: TOKEN }]]],
      });
    }), { numRuns: 30 });
  });

  it("waits for the answer after the call returns", async () => {
    // The `gdbus call` failure: the call returned a handle, and the portal
    // then reported that it could not open the link.
    const { result } = await run({
      auth: "ok",
      portal: { kind: "accepts", handle: "predicted", signals: [{ on: "own", from: "portal", response: 2 }], then: "wait" },
      chunkSizes: [],
      noise: false,
    });
    expect(result).toEqual({ kind: "responded", response: 2 });
  });

  it("listens on the handle the portal returned when it differs", async () => {
    const { result, bus } = await run({
      auth: "ok",
      portal: { kind: "accepts", handle: "renamed", signals: [{ on: "own", from: "portal", response: 1 }], then: "wait" },
      chunkSizes: [],
      noise: false,
    });
    expect(result).toEqual({ kind: "responded", response: 1 });
    expect(bus.received.at(-1)?.body[0]).toContain(`path='${RENAMED}'`);
  });

  it("ignores another request's answer", async () => {
    const { result } = await run({
      auth: "ok",
      portal: { kind: "accepts", handle: "predicted", signals: [{ on: "other", from: "portal", response: 0 }], then: "wait" },
      chunkSizes: [3],
      noise: false,
    });
    expect(result).toEqual({ kind: "no-response" });
  });

  it("ignores an answer on its handle from a client other than the portal", async () => {
    const { result } = await run({
      auth: "ok",
      portal: {
        kind: "accepts",
        handle: "predicted",
        signals: [{ on: "own", from: "intruder", response: 0 }, { on: "own", from: "portal", response: 2 }],
        then: "wait",
      },
      chunkSizes: [],
      noise: false,
    });
    expect(result).toEqual({ kind: "responded", response: 2 });
  });

  it("tries the next bus address when one cannot be reached", async () => {
    const bus = new FakeSessionBus({
      auth: "ok",
      portal: { kind: "accepts", handle: "predicted", signals: [{ on: "own", from: "portal", response: 0 }], then: "wait" },
      chunkSizes: [],
      noise: false,
    });
    const tried: string[] = [];
    const result = await openUriThroughPortal(URL, {
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/gone;unix:path=/run/user/1000/bus",
    }, {
      connect: (address) => {
        const path = address.kind === "path" ? address.path : address.name;
        tried.push(path);
        if (path.endsWith("/bus")) return bus.stream;
        const unreachable = new Duplex({ read: () => {}, write: (_chunk, _encoding, callback) => callback() });
        process.nextTick(() => unreachable.destroy(new Error(`connect ENOENT ${path}`)));
        return unreachable;
      },
      uid: 1000,
      token: TOKEN,
    });
    expect(tried).toEqual(["/run/user/1000/gone", "/run/user/1000/bus"]);
    expect(result).toEqual({ kind: "responded", response: 0 });
  });

  it("refuses an oversized message from its header instead of buffering it", async () => {
    // After OK, the bus announces a 64 MiB message and sends only its header.
    const header = Buffer.alloc(16);
    header.write("l", 0, "latin1");
    header.writeUInt8(DBUS_MESSAGE_TYPE.signal, 1);
    header.writeUInt8(1, 3);
    header.writeUInt32LE(64 * 1024 * 1024, 4);
    header.writeUInt32LE(1, 8);
    const oversized = new Duplex({
      read: () => {},
      write: (chunk: Buffer, _encoding, callback) => {
        if (chunk.toString("latin1").startsWith("\0AUTH")) {
          setImmediate(() => oversized.push(Buffer.concat([Buffer.from("OK 0123456789abcdef0123456789abcdef\r\n"), header])));
        }
        callback();
      },
    });
    const result = await openUriThroughPortal(URL, { XDG_RUNTIME_DIR: "/run/user/1000" }, {
      connect: () => oversized,
      uid: 1000,
      callTimeoutMs: 1000,
    });
    expect(result.kind).toBe("failed");
    expect(result.kind === "failed" && result.message).toContain("over the 1048576-byte limit");
  });

  it("fails without a session bus address", async () => {
    expect(await openUriThroughPortal(URL, {})).toEqual({ kind: "failed", message: "no session bus address" });
  });

  it("fails when the bus never answers", async () => {
    const silent = new Duplex({ read: () => {}, write: (_chunk, _encoding, callback) => callback() });
    const result = await openUriThroughPortal(URL, { XDG_RUNTIME_DIR: "/run/user/1000" }, {
      connect: () => silent,
      callTimeoutMs: 5,
    });
    expect(result).toEqual({ kind: "failed", message: "the session bus did not answer" });
    expect(silent.destroyed).toBe(true);
  });
});
