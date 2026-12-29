import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadReactionMutation } from "@pwragent/shared/thread-reactions";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import type { LaunchReviewPorts } from "./factory-launch-review-ports";

export function launchState<T>(directory: string, key: unknown) {
  const path = join(directory, createHash("sha256").update(JSON.stringify(key)).digest("hex") + ".json");
  return {
    read(): T | undefined {
      try {
        return JSON.parse(readFileSync(path, "utf8")) as T;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    write(value: T) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temp = path + "." + randomUUID();
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flush: true, flag: "wx" });
      renameSync(temp, path);
    },
  };
}

type Identity = Pick<FactoryLaunchInput, "backend" | "threadId">;
export type LaunchReaction = (request: Identity & { mutation: ThreadReactionMutation }) =>
  Promise<{ ok: true; added: string[] } | { ok: false }>;

// Reactions are a projection only. Never clobber an operator's other emoji,
// restore a manually removed reaction on replay or spend again on a display error.
export function launchActivity(directory: string, mutate: LaunchReaction): Required<Pick<LaunchReviewPorts, "mark" | "clear">> {
  const state = ({ backend, threadId }: Identity) =>
    launchState<Record<string, { turnId: string; owned: boolean }>>(directory, ["markers", backend, threadId]);
  return {
    async mark({ backend, threadId }, emoji, turnId) {
      try {
        const file = state({ backend, threadId });
        const current = file.read() ?? {};
        if (current[emoji]?.turnId === turnId) return;
        const result = await mutate({ backend, threadId, mutation: { action: "add", emojis: [emoji] } });
        if (result.ok) file.write({ ...current, [emoji]: { turnId, owned: current[emoji]?.owned || result.added.includes(emoji) } });
      } catch {
        // Best effort only. The original owner receipts remain authoritative.
      }
    },
    async clear({ backend, threadId }, markers) {
      try {
        const file = state({ backend, threadId });
        const current = file.read();
        if (!current) return;
        const emojis = markers.filter(emoji => current[emoji]?.owned);
        if (!emojis.length) return;
        const result = await mutate({ backend, threadId, mutation: { action: "remove", emojis } });
        if (!result.ok) return;
        for (const emoji of emojis) delete current[emoji];
        file.write(current);
      } catch {
        // A presentation failure cannot invalidate or duplicate a provider turn.
      }
    },
  };
}
