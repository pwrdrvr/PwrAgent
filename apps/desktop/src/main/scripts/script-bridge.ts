// Protocol v1. Sequence numbers cover *all* frames, including logs and the
// terminal result. Only calls get replies. A port belongs to exactly one run.
export const scriptOperations = [
  "tools.call", "scripts.run", "kv.digest", "kv.get", "kv.set", "kv.delete",
  "decisions.available", "agent.select", "decisions.invoke", "decisions.invokeBatch", "decisions.classify", "agent.prompt",
] as const;

export type ScriptOperation = typeof scriptOperations[number];
export type GuestOperation = ScriptOperation | "step.call";
export type ScriptViolation = "INVALID_FRAME" | "UNKNOWN_OPERATION" | "VALIDATION_LIMIT";
export type ScriptError = "VALIDATION_ERROR" | "CAPABILITY_DENIED" | "CALL_FAILED" | "OUTPUT_LIMIT"
  | "STEP_CONFLICT" | "STEP_UNCERTAIN" | "TASK_TIMEOUT" | "TASK_FAILED" | "INVALID_OUTPUT";
const maxReplyBytes = 262_144;
type Call = { id: number; op: GuestOperation; args: unknown };
type Frame = Call
  | { id: number; op: "log"; args: ["log" | "warn" | "error", unknown[]] }
  | { id: number; op: "result"; args: unknown }
  | { id: number; op: "failure"; args: string };

export function validScriptData(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(([key, child]) =>
    key !== "__proto__" && key !== "constructor" && key !== "prototype" && validScriptData(child, depth + 1));
}

function decode(wire: unknown, expected: number): Frame | ScriptViolation {
  if (typeof wire !== "string" || Buffer.byteLength(wire) > 65_536) return "INVALID_FRAME";
  try {
    const frame: unknown = JSON.parse(wire);
    if (!Array.isArray(frame) || frame.length !== 4 || frame[0] !== 1 || frame[1] !== expected
      || typeof frame[2] !== "string" || !validScriptData(frame[3])
      // Canonical tuples also reject duplicate keys and ambiguous encodings.
      || JSON.stringify(frame) !== wire) return "INVALID_FRAME";
    const [, id, op, args] = frame;
    switch (op) {
      case "step.call": return { id, op, args };
      case "log":
        if (!Array.isArray(args) || args.length !== 2 || !["log", "warn", "error"].includes(args[0])
          || !Array.isArray(args[1])) return "INVALID_FRAME";
        return { id, op, args: [args[0], args[1]] };
      case "failure":
        return typeof args === "string" && args.length <= 1024 ? { id, op, args } : "INVALID_FRAME";
      case "result": return { id, op, args };
      default: {
        const operation = scriptOperations.find(name => name === op);
        return operation ? { id, op: operation, args } : "UNKNOWN_OPERATION";
      }
    }
  } catch {
    return "INVALID_FRAME";
  }
}

export class ScriptBridge {
  private sequence = 0;
  private closed = false;
  private calls = 0;
  private logs = 0;
  private readonly pending = new Set<number>();

  close() {
    this.closed = true;
    this.pending.clear();
  }

  receive(wire: unknown): Frame | { violation: ScriptViolation } | { closed: true } {
    if (this.closed) return { closed: true };
    const frame = decode(wire, ++this.sequence);
    if (typeof frame === "string") {
      this.close();
      return { violation: frame };
    }
    if (frame.op === "failure") {
      this.close();
      return frame;
    }
    if (frame.op === "result") {
      const incomplete = this.pending.size > 0;
      this.close();
      return incomplete ? { violation: "INVALID_FRAME" } : frame;
    }
    if (frame.op === "log") {
      if (++this.logs <= 64) return frame;
    } else if (++this.calls <= 64) {
      this.pending.add(frame.id);
      return frame;
    }
    this.close();
    return { violation: "INVALID_FRAME" };
  }

  reply(
    id: number, outcome: "ok" | ScriptError, data: unknown,
    redact?: (key: string, value: unknown) => unknown,
  ): string | undefined {
    if (!this.pending.delete(id)) return;
    return ScriptBridge.encode(id, outcome, data, redact);
  }

  static encode(
    id: number, outcome: "ok" | ScriptError, data: unknown,
    redact?: (key: string, value: unknown) => unknown,
  ): string {
    try {
      // Charge a lower bound on the raw JSON during traversal, before copying
      // strings or expanding more repeated rows. Array indexes aren't on wire.
      let remaining = maxReplyBytes;
      const wire = JSON.stringify([1, id, outcome, data], function (key, value: unknown) {
        if (!Array.isArray(this)) remaining -= key.length;
        remaining -= typeof value === "string" ? value.length + 2 : 1;
        if (remaining < 0) throw new RangeError("Script response limit");
        return redact ? redact(key, value) : value;
      });
      // Escapes, UTF-8 and redaction can all change the final byte count.
      if (Buffer.byteLength(wire) <= maxReplyBytes && validScriptData(JSON.parse(wire)[3])) return wire;
    } catch {
      // Never expose serializer exceptions, cyclic objects or raw host data.
    }
    return JSON.stringify([1, id, "OUTPUT_LIMIT", "Script response limit"]);
  }
}
