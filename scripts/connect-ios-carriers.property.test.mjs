import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { openCarrier, Refusals, refusedMs } from "../apps/ios/carriers";
import { explain, failure } from "../apps/ios/connection-facts";
import { PhoneSocket, to64 } from "../apps/ios/phone-socket";

const computer = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002";
const permanent = ["access:connect-declined", "access:connect-unlisted"];
const passing = ["access:connect-offline", "access:connect-no-answer", "access:connect-limit", "access:connect-failed", "access:no-internet", "access:timeout"];
const cloudflare = fc.constantFrom("ready", "sign-in", "access:http-530", "access:no-internet", "access:timeout", "access:storage");
const connect = fc.constantFrom("ready", "access:connect-sign-in", ...permanent, ...passing);
const step = fc.record({ cloudflare, connect, interactive: fc.boolean(), pairing: fc.boolean(), wait: fc.constantFrom(0, 1000, refusedMs, -3_600_000) });

/** Swift's side: what each way would answer now, and which of them was asked. */
function phone(answers) {
  const asked = [];
  return { asked, async open(carrier) {
    asked.push(carrier);
    const answer = answers[carrier];
    if (answer.startsWith("access:")) throw new Error(answer);
    return answer;
  } };
}

it("uses Connect exactly when Access does not work, and asks for a sign-in only when nothing else can help", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12, size: "max" }), async steps => {
    let now = 1_000_000_000_000, refusedAt;
    const refusals = new Refusals(() => now);
    for (const { cloudflare, connect, interactive, pairing, wait } of steps) {
      now += wait;
      const { asked, open } = phone({ cloudflare, connect });
      const got = await openCarrier(open, { interactive, computer, refusals, pairing, stopped: () => false })
        .then(way => way ?? "sign-in", error => error.message);
      const barred = refusedAt !== undefined && now - refusedAt >= 0 && now - refusedAt < refusedMs;
      const tried = cloudflare !== "ready" && !interactive && !pairing && !barred;
      // Signing in is about Cloudflare Access alone. A new iPhone is only ever approved there.
      expect(asked).toEqual(tried ? ["cloudflare", "connect"] : ["cloudflare"]);
      if (tried && permanent.includes(connect)) refusedAt = now;
      const works = cloudflare === "ready" ? "cloudflare" : tried && connect === "ready" ? "connect" : undefined;
      if (works) expect(got).toBe(works);
      // With Access working, or down, what it said counts. Without it, a way that may work again is tried again.
      else if (cloudflare !== "sign-in") expect(got).toBe(cloudflare);
      else expect(got).toBe(tried && passing.includes(connect) ? connect : "sign-in");
    }
  }), { numRuns: 100 });
});

it("does not open the second way for a page that gave up during the first", async () => {
  const { asked, open } = phone({ cloudflare: "sign-in", connect: "ready" });
  await openCarrier(open, { interactive: false, computer, refusals: new Refusals(), stopped: () => asked.length > 0 });
  expect(asked).toEqual(["cloudflare"]);
});

it("keeps one computer's refusal from the others, and forgets it when told to", () => {
  const refusals = new Refusals();
  refusals.note(computer, new Error("access:connect-declined"));
  expect([refusals.has(computer), refusals.has(other)]).toEqual([true, false]);
  refusals.clear();
  expect(refusals.has(computer)).toBe(false);
});

it("explains every way that Connect can fail, in words of its own", () => {
  const said = passing.filter(word => word.includes("connect-")).map(word => explain(failure(new Error(word)), "Studio").what);
  expect(new Set(said).size).toBe(said.length);
  for (const what of said) expect(what).toContain("PwrDrvr Connect");
});

it("passes a direct link's setup messages through the session, and records only to it", async () => {
  const calls = [], next = [Promise.withResolvers()], sent = [], records = [];
  const push = value => { next.at(-1).resolve(value); next.push(Promise.withResolvers()); };
  let taken = 0;
  vi.stubGlobal("window", { webkit: { messageHandlers: { phone: { async postMessage(call) {
    calls.push([call.action, call.attempt, call.data].filter(part => part !== undefined).join(" "));
    if (call.action === "open") return call.connect ? "ready:direct" : "sign-in";
    return call.action === "next" ? next[taken++].promise : "";
  } } } } });
  try {
    const life = new AbortController(), socket = new PhoneSocket({ id: computer, key: "key", hostname: "studio.example.com", team: "team" }, life.signal);
    socket.addEventListener("message", event => records.push([...new Uint8Array(event.data)]));
    expect(await socket.open(false)).toBe(true);
    expect([socket.carrier, socket.path]).toEqual(["connect", undefined]);
    socket.send(Uint8Array.of(1));
    // One that comes before the session can carry it is dropped. The next attempt has its own.
    push("signal:1:" + to64(Uint8Array.of(9)));
    await vi.waitFor(() => expect(taken).toBe(2));
    socket.direct.ready((attempt, payload) => { if (attempt === 3) throw new Error("full"); sent.push([attempt, ...payload]); });
    push("signal:2:" + to64(Uint8Array.of(1, 7)));
    push("signal:2:");
    push("signal:3:" + to64(Uint8Array.of(1)));
    push("direct:direct-lan");
    push(to64(Uint8Array.of(5, 6)));
    await vi.waitFor(() => expect(records).toEqual([[5, 6]]));
    expect(sent).toEqual([[2, 1, 7], [2]]);
    expect(socket.path).toBe("direct-lan");
    socket.direct.receive(2, new Uint8Array());
    expect(calls.filter(call => !call.startsWith("next"))).toEqual(["open", "open", "send AQ==", "direct", "signal 2 "]);
    life.abort();
  } finally { vi.unstubAllGlobals(); }
});
