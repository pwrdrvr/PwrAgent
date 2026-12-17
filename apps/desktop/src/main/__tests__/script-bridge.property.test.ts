import fc from "fast-check";
import { expect, it } from "vitest";
import { ScriptBridge, scriptOperations } from "../scripts/script-bridge";

const request = [1, 1, "tools.call", { name: "inspect", args: {} }];
const wire = JSON.stringify(request);

it.each([
  undefined, null, request, "{}", "null", "[]", ":", "[", wire + wire,
  JSON.stringify(request.slice(0, 3)), JSON.stringify([...request, { actor: "other" }]),
  JSON.stringify([2, ...request.slice(1)]), '[1,1,"kv.set",{"key":"a","key":"b"}]',
  '[1,1,"kv.set",{"key":"a","value":1e999}]',
  JSON.stringify([1, 1, "log", ["log", ["é".repeat(33000)]]]),
  JSON.stringify([1, 1, "result", "[".repeat(66000)]),
  '[1,1,"result",' + "[".repeat(100) + "]".repeat(100) + "]",
])("closes on malformed wire %#", (bad) => {
  const channel = new ScriptBridge();
  expect(channel.receive(bad)).toEqual({ violation: "INVALID_FRAME" });
  expect(channel.receive(wire)).toEqual({ closed: true });
});

it("accepts only the closed operation table regardless of argument shape", () => {
  for (const op of [...scriptOperations, "constructor", "toString", "__proto__", "agent.sendMessage", "tool", "ok"]) {
    for (const args of [null, [], 0, "", {}, { name: "inspect", args: {} }]) {
      const channel = new ScriptBridge();
      const outcome = channel.receive(JSON.stringify([1, 1, op, args]));
      if (new Set<string>(scriptOperations).has(op)) expect(outcome).toEqual({ id: 1, op, args });
      else expect(outcome).toEqual({ violation: "UNKNOWN_OPERATION" });
    }
  }
});

it("an invalid, skipped or replayed sequence permanently fences later requests", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: -1, max: 2 }), { maxLength: 32, size: "max" }), (steps) => {
    const channel = new ScriptBridge();
    let closed = false;
    for (const [i, offset] of steps.entries()) {
      const id = i + 1 + offset;
      const received = channel.receive(JSON.stringify([1, id, "kv.get", {}]));
      if (closed) expect(received).toEqual({ closed: true });
      else if (offset === 0) expect(received).toEqual({ id, op: "kv.get", args: {} });
      else {
        expect(received).toEqual({ violation: "INVALID_FRAME" });
        closed = true;
      }
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

it("limits calls, correlates replies once, and fences replies on disconnect", () => {
  const channel = new ScriptBridge();
  for (let id = 1; id <= 64; id++) {
    expect(channel.receive(JSON.stringify([1, id, "kv.get", {}]))).toMatchObject({ id });
  }
  expect(channel.reply(2, "ok", false)).toBe('[1,2,"ok",false]');
  expect(channel.reply(2, "ok", "stale")).toBeUndefined();
  expect(channel.reply(3, "ok", "é".repeat(131072))).toContain("OUTPUT_LIMIT");
  expect(channel.receive('[1,65,"kv.get",{}]')).toEqual({ violation: "INVALID_FRAME" });
  expect(channel.reply(1, "ok", "late")).toBeUndefined();
});

it("counts UTF-8 and escaping at the exact reply limit without charging array indexes", () => {
  const channel = new ScriptBridge();
  const prefix = Array(128).fill("é\n");
  const empty = JSON.stringify([1, 1, "ok", [...prefix, ""]]);
  const fill = "x".repeat(262_144 - Buffer.byteLength(empty));
  channel.receive(wire);
  expect(channel.reply(1, "ok", [...prefix, fill])).toBe(JSON.stringify([1, 1, "ok", [...prefix, fill]]));
  channel.receive(JSON.stringify([1, 2, "kv.get", {}]));
  expect(channel.reply(2, "ok", [...prefix, fill + "x"])).toContain("OUTPUT_LIMIT");
});
