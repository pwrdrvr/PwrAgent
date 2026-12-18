// Metadata, never a serialized payload. Keys and string values may both carry
// arbitrary model text, user input or credentials. Only project fixed counters,
// flags and structural names. Do not truncate a string and call it redacted.
const counters = new Set(["count", "number", "limit", "total", "failed", "succeeded", "index", "attempt", "score"]);
const flags = new Set(["ok", "success", "approved", "enabled", "dry", "dryRun", "passed", "failed", "skipped", "valid", "ready"]);
const containers = new Set(["input", "inputs", "output", "answer", "result", "items", "value", "checks"]);

export function workflowStepPreview(value: unknown): string {
  let remaining = 24;
  function project(item: unknown, key: string, depth: number): unknown {
    if (--remaining < 0 || depth > 4) return "…";
    if (item == null) return null;
    if (typeof item === "number" && counters.has(key) && Number.isFinite(item)) return item;
    if (typeof item === "boolean" && (flags.has(key) || !key)) return item;
    if (typeof item !== "object") return "[redacted]";
    if (Array.isArray(item)) {
      const sample = item.slice(0, 4).map(entry => project(entry, "", depth + 1));
      if (item.length > 4) sample.push("…");
      return sample;
    }
    const out: Record<string, unknown> = {};
    for (const name in item) {
      if (!Object.hasOwn(item, name)) continue;
      if (remaining <= 0) {
        out["…"] = "…";
        break;
      }
      if (!containers.has(name) && !counters.has(name) && !flags.has(name)) {
        out.other = "[redacted]";
        remaining--;
        continue;
      }
      out[name] = project((item as Record<string, unknown>)[name], name, depth + 1);
    }
    return out;
  }
  return JSON.stringify(project(value, "", 0));
}
