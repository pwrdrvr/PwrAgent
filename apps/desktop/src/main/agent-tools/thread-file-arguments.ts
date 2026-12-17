import path from "node:path";
import type { ThreadFileSource } from "@pwragent/shared/contracts/thread-orchestration-tools";

export const threadFilesSchema = {
  type: "array",
  description: "Absolute workspace paths, distinct names, 128 MiB total. Remote needs PWF3. Avoid Base64.",
  minItems: 1,
  maxItems: 8,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["sourcePath"],
    properties: {
      sourcePath: { type: "string" },
    },
  },
};

export function readThreadFiles(value: unknown): ThreadFileSource[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > threadFilesSchema.maxItems) return undefined;
  const files: ThreadFileSource[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 1
      || typeof item.sourcePath !== "string" || !path.isAbsolute(item.sourcePath) || item.sourcePath.includes("\0")) {
      return undefined;
    }
    files.push({ sourcePath: item.sourcePath });
  }
  return files;
}
