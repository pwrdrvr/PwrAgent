import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  DBUS_MESSAGE_TYPE,
  DBusMessageFramer,
  DBusWireError,
  decodeMessage,
  encodeMessage,
  externalAuthRequest,
  parseDBusAddresses,
  sessionBusAddresses,
  splitSignature,
  type DBusMessage,
  type DBusValue,
} from "../linux-dbus-wire";

// PwrAgent waits for the desktop portal's answer over its own session-bus
// connection, so its D-Bus encoder must produce messages a real bus accepts
// and its decoder must read what dbus-daemon and GDBus send. The golden
// messages below are bytes captured with `dbus-monitor --pcap` from
// dbus-daemon 1.16.6 and xdg-desktop-portal 1.20.3 (Debian 13) answering a
// request this client made: they are the independent oracle for decoding.

const PREDICTED_HANDLE = "/org/freedesktop/portal/desktop/request/1_2/pwragent_c1685dd4e8d1f257";

/** dbus-daemon's reply to Hello (libdbus encoding): the unique name ":1.2". */
const HELLO_REPLY = "6c02010109000000010000003d00000006017300040000003a312e32000000000501750001000000080167000173000007017300140000006f72672e667265656465736b746f702e4442757300000000040000003a312e3200";
/** The portal's OpenURI reply (GDBus encoding): the request handle. */
const OPEN_URI_REPLY = "6c0201014a0000005b0000002d00000006017300040000003a312e320000000008016700016f0000050175000300000007017300040000003a312e3300000000450000002f6f72672f667265656465736b746f702f706f7274616c2f6465736b746f702f726571756573742f315f322f7077726167656e745f6331363835646434653864316632353700";
/** The portal's Response after it started the browser: 0. */
const RESPONSE_OPENED = "6c040101080000005e000000bd00000001016f00450000002f6f72672f667265656465736b746f702f706f7274616c2f6465736b746f702f726571756573742f315f322f7077726167656e745f63313638356464346538643166323537000000020173001e0000006f72672e667265656465736b746f702e706f7274616c2e52657175657374000006017300040000003a312e3200000000080167000675617b73767d00000000000301730008000000526573706f6e7365000000000000000007017300040000003a312e33000000000000000000000000";
/** The portal's Response to an invalid link (`https://[not a host/`): 2. */
const RESPONSE_REJECTED = "6c0401010800000066000000bd00000001016f00450000002f6f72672f667265656465736b746f702f706f7274616c2f6465736b746f702f726571756573742f315f392f7077726167656e745f61353363363265306430313639666238000000020173001e0000006f72672e667265656465736b746f702e706f7274616c2e52657175657374000006017300040000003a312e3900000000080167000675617b73767d00000000000301730008000000526573706f6e7365000000000000000007017300040000003a312e33000000000200000000000000";

const bytes = (hex: string) => Buffer.from(hex, "hex");

describe("decodeMessage on captured bus traffic", () => {
  it("reads dbus-daemon's Hello reply", () => {
    expect(decodeMessage(bytes(HELLO_REPLY))).toMatchObject({
      type: DBUS_MESSAGE_TYPE.methodReturn,
      replySerial: 1,
      sender: "org.freedesktop.DBus",
      destination: ":1.2",
      signature: "s",
      body: [":1.2"],
    });
  });

  it("reads the portal's OpenURI reply", () => {
    expect(decodeMessage(bytes(OPEN_URI_REPLY))).toMatchObject({
      type: DBUS_MESSAGE_TYPE.methodReturn,
      replySerial: 3,
      sender: ":1.3",
      signature: "o",
      body: [PREDICTED_HANDLE],
    });
  });

  it.each([
    [RESPONSE_OPENED, 0, PREDICTED_HANDLE],
    [RESPONSE_REJECTED, 2, "/org/freedesktop/portal/desktop/request/1_9/pwragent_a53c62e0d0169fb8"],
  ])("reads the portal's Response signal", (hex, response, path) => {
    expect(decodeMessage(bytes(hex))).toEqual({
      type: DBUS_MESSAGE_TYPE.signal,
      flags: 1,
      serial: expect.any(Number),
      path,
      interface: "org.freedesktop.portal.Request",
      member: "Response",
      destination: expect.stringMatching(/^:1\.\d+$/),
      sender: ":1.3",
      signature: "ua{sv}",
      body: [response, []],
    });
  });

  it("frames the captured messages however the stream splits them", () => {
    const stream = Buffer.concat([HELLO_REPLY, OPEN_URI_REPLY, RESPONSE_OPENED].map(bytes));
    fc.assert(fc.property(fc.uniqueArray(fc.integer({ min: 1, max: stream.length - 1 })), (cuts) => {
      const framer = new DBusMessageFramer();
      const points = [0, ...cuts.sort((a, b) => a - b), stream.length];
      const messages = points.slice(1).flatMap((end, index) => framer.push(stream.subarray(points[index], end)));
      expect(messages.map((message) => message.body[0])).toEqual([":1.2", PREDICTED_HANDLE, 0]);
    }));
  });
});

describe("DBusMessageFramer size limit", () => {
  const reply = bytes(OPEN_URI_REPLY);

  it("accepts a message exactly at the limit", () => {
    expect(new DBusMessageFramer(reply.length).push(reply).map((message) => message.body[0]))
      .toEqual([PREDICTED_HANDLE]);
  });

  it("refuses a larger one from its 16-byte fixed header", () => {
    expect(() => new DBusMessageFramer(reply.length - 1).push(reply.subarray(0, 16)))
      .toThrow(DBusWireError);
    // A header announcing a 64 MiB body is refused just as early.
    const huge = Buffer.from(reply.subarray(0, 16));
    huge.writeUInt32LE(64 * 1024 * 1024, 4);
    expect(() => new DBusMessageFramer(1024 * 1024).push(huge)).toThrow(DBusWireError);
  });
});

/** A complete type paired with a value of that type. */
interface Typed {
  type: string;
  value: DBusValue;
}

const basicTyped: fc.Arbitrary<Typed> = fc.oneof(
  fc.integer({ min: 0, max: 0xff }).map((value) => ({ type: "y", value })),
  fc.boolean().map((value) => ({ type: "b", value })),
  fc.integer({ min: -0x8000, max: 0x7fff }).map((value) => ({ type: "n", value })),
  fc.integer({ min: 0, max: 0xffff }).map((value) => ({ type: "q", value })),
  fc.integer({ min: -0x80000000, max: 0x7fffffff }).map((value) => ({ type: "i", value })),
  fc.integer({ min: 0, max: 0xffffffff }).map((value) => ({ type: "u", value })),
  fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }).map((value) => ({ type: "x", value })),
  fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }).map((value) => ({ type: "t", value })),
  fc.double({ noNaN: true }).map((value) => ({ type: "d", value })),
  fc.string({ unit: "grapheme", maxLength: 40 }).filter((value) => !value.includes("\0"))
    .map((value) => ({ type: "s", value })),
  // Links can be long, and the writer grows past its first 256 bytes. The
  // default size never reaches a long maxLength, so ask for length directly.
  fc.string({ unit: "grapheme", minLength: 200, maxLength: 400, size: "max" })
    .filter((value) => !value.includes("\0"))
    .map((value) => ({ type: "s", value })),
  fc.constantFrom("/", "/org/freedesktop/portal/desktop/request/1_42/pwragent_0f")
    .map((value) => ({ type: "o", value })),
);

const { typed } = fc.letrec<{ typed: Typed }>((tie) => ({
  typed: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    basicTyped,
    tie("typed").map((inner) => ({ type: "v", value: { signature: inner.type, value: inner.value } })),
    // An array of one element type, possibly empty.
    fc.tuple(tie("typed"), fc.nat({ max: 3 })).map(([element, count]) => ({
      type: `a${element.type}`,
      value: Array.from({ length: count }, () => element.value),
    })),
    fc.array(tie("typed"), { minLength: 1, maxLength: 4 }).map((fields) => ({
      type: `(${fields.map((field) => field.type).join("")})`,
      value: fields.map((field) => field.value),
    })),
    fc.tuple(basicTyped, tie("typed"), fc.nat({ max: 2 })).map(([key, entry, count]) => ({
      type: `a{${key.type}${entry.type}}`,
      value: Array.from({ length: count }, () => [key.value, entry.value]),
    })),
  ),
}));

const message: fc.Arbitrary<DBusMessage> = fc.record({
  type: fc.constantFrom(...Object.values(DBUS_MESSAGE_TYPE)),
  flags: fc.integer({ min: 0, max: 7 }),
  serial: fc.integer({ min: 1, max: 0xffffffff }),
  path: fc.constant("/org/freedesktop/portal/desktop"),
  member: fc.constant("OpenURI"),
  replySerial: fc.option(fc.integer({ min: 1, max: 0xffffffff }), { nil: undefined }),
  destination: fc.option(fc.constant("org.freedesktop.portal.Desktop"), { nil: undefined }),
}, { requiredKeys: ["type", "flags", "serial"] }).chain((header) =>
  fc.array(typed, { maxLength: 3 }).map((fields) => ({
    ...header,
    signature: fields.map((field) => field.type).join(""),
    body: fields.map((field) => field.value),
  })),
);

describe("encodeMessage", () => {
  it("decodes back to the message it encoded", () => {
    fc.assert(fc.property(message, (original) => {
      const decoded = decodeMessage(encodeMessage(original));
      const expected = Object.fromEntries(Object.entries(original).filter(([, value]) => value !== undefined));
      expect(decoded).toEqual(expected);
    }));
  });

  it("encodes the portal call with its handle_token, past the writer's first buffer", () => {
    const url = `https://claude.ai/oauth/authorize?state=${"x".repeat(600)}`;
    const call: DBusMessage = {
      type: DBUS_MESSAGE_TYPE.methodCall,
      flags: 0,
      serial: 3,
      path: "/org/freedesktop/portal/desktop",
      interface: "org.freedesktop.portal.OpenURI",
      member: "OpenURI",
      destination: "org.freedesktop.portal.Desktop",
      signature: "ssa{sv}",
      body: ["", url, [["handle_token", { signature: "s", value: "pwragent_0f" }]]],
    };
    expect(decodeMessage(encodeMessage(call))).toEqual(call);
  });

  it("refuses a value that does not fit its type", () => {
    const bad = (signature: string, body: DBusValue[]) => () => encodeMessage({
      type: DBUS_MESSAGE_TYPE.methodCall,
      flags: 0,
      serial: 1,
      signature,
      body,
    });
    expect(bad("u", [-1])).toThrow(DBusWireError);
    expect(bad("s", ["a\0b"])).toThrow(DBusWireError);
    expect(bad("(ss)", [["one"]])).toThrow(DBusWireError);
    expect(bad("s", [])).toThrow(DBusWireError);
  });
});

describe("decodeMessage", () => {
  it("reports any malformed input as a wire error", () => {
    const valid = bytes(OPEN_URI_REPLY);
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.nat({ max: valid.length - 1 }), fc.integer({ min: 0, max: 0xff })), { minLength: 1, maxLength: 4 }),
      (edits) => {
        const corrupted = Buffer.from(valid);
        for (const [index, value] of edits) corrupted[index] = value;
        try {
          new DBusMessageFramer().push(corrupted);
        } catch (error) {
          expect(error).toBeInstanceOf(DBusWireError);
        }
      },
    ));
  });

  it("reads big-endian messages", () => {
    // `Hello` reply ":1.7", serial 2, written by a big-endian peer.
    const bigEndian = Buffer.from([
      0x42, 2, 1, 1, 0, 0, 0, 9, 0, 0, 0, 2, 0, 0, 0, 0x0f,
      5, 1, 0x75, 0, 0, 0, 0, 1, 8, 1, 0x67, 0, 1, 0x73, 0, 0,
      0, 0, 0, 4, 0x3a, 0x31, 0x2e, 0x37, 0,
    ]);
    expect(decodeMessage(bigEndian)).toMatchObject({ replySerial: 1, signature: "s", body: [":1.7"] });
  });
});

describe("splitSignature", () => {
  it.each([
    ["ssa{sv}", ["s", "s", "a{sv}"]],
    ["ua{sv}", ["u", "a{sv}"]],
    ["a(yv)", ["a(yv)"]],
    ["", []],
  ])("splits %s", (signature, types) => {
    expect(splitSignature(signature)).toEqual(types);
  });

  it.each(["a", "(", "()", "{sv}", "a{vs}", "a{sss}", "z"])("refuses %s", (signature) => {
    expect(() => splitSignature(signature)).toThrow(DBusWireError);
  });
});

describe("session bus address", () => {
  it.each([
    ["unix:path=/run/user/1000/bus", [{ kind: "path", path: "/run/user/1000/bus" }]],
    ["unix:abstract=/tmp/dbus-AbC,guid=0f", [{ kind: "abstract", name: "/tmp/dbus-AbC" }]],
    ["tcp:host=localhost,port=1;unix:path=/tmp/a%20b", [{ kind: "path", path: "/tmp/a b" }]],
    ["unix:path=/bad%zz;unix:path=/good", [{ kind: "path", path: "/good" }]],
    ["unix:tmpdir=/tmp", []],
  ])("parses %s", (address, sockets) => {
    expect(parseDBusAddresses(address)).toEqual(sockets);
  });

  it("falls back to the user bus in XDG_RUNTIME_DIR", () => {
    expect(sessionBusAddresses({ XDG_RUNTIME_DIR: "/run/user/1000" }))
      .toEqual([{ kind: "path", path: "/run/user/1000/bus" }]);
    expect(sessionBusAddresses({})).toEqual([]);
  });

  it("authenticates as the process's uid", () => {
    expect(externalAuthRequest(1000).toString("latin1")).toBe("\0AUTH EXTERNAL 31303030\r\n");
  });
});

it("copies fragmented D-Bus payloads at most once after validating the header", () => {
  const reply = bytes(OPEN_URI_REPLY);
  const framer = new DBusMessageFramer(reply.length);
  const concat = vi.spyOn(Buffer, "concat");
  try {
    const messages = Array.from(reply, byte => framer.push(Uint8Array.of(byte))).flat();
    const copied = concat.mock.results.reduce((sum, call) => sum + call.value.length, 0);
    expect(messages).toEqual([decodeMessage(reply)]);
    expect(copied).toBeLessThanOrEqual(reply.length);
  } finally {
    concat.mockRestore();
  }
});
