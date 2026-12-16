import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import {
  providerEnvOverlayRevision,
  resolveProviderEnvOverlay,
} from "../settings/provider-env-overlay-resolver";

/**
 * Model of one Claude thread across Settings saves (claude-backend.md,
 * "Settings environment rows"):
 * - a turn on a session with no background work starts on a process that
 *   carries the rows saved when the turn started;
 * - a process holding background work keeps the rows it started with;
 * - a turn whose vault key cannot be used starts no process.
 */
type Command =
  | { kind: "save"; region: string }
  | { kind: "breakKey" }
  | { kind: "fixKey" }
  | { kind: "turn"; background: boolean };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("save" as const), region: fc.constantFrom("us-east-1", "us-west-2", "eu-west-1") }),
  fc.constant({ kind: "breakKey" as const }),
  fc.constant({ kind: "fixKey" as const }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("turn" as const), background: fc.boolean() }) },
);

const SECRET = "ABSKmodel-bedrock-value";
const KEY: ApiKeyRecord = {
  id: "ak_bedrock0001",
  provider: "custom",
  name: "Bedrock team token",
  fingerprint: "ABSK…alue",
  valueSha256Prefix: "0123abcd",
  allowedFeatures: ["agent_environment"],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function overlayFor(region: string): ProviderEnvOverlay {
  return {
    env: [
      { name: "CLAUDE_CODE_USE_BEDROCK", value: { kind: "literal", value: "1" } },
      { name: "AWS_REGION", value: { kind: "literal", value: region } },
      { name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: KEY.id } },
    ],
    customModels: [],
  };
}

async function replay(commands: readonly Command[]): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-env-model-"));
  let overlay = overlayFor("us-east-1");
  let keyUsable = true;
  const keys = () => [keyUsable ? KEY : { ...KEY, allowedFeatures: [], updatedAt: "2026-12-02T00:00:00.000Z" }];
  const launches: Options[] = [];
  /** The launch each prompt arrived on, in order. */
  const promptLaunch: number[] = [];
  const backgroundLaunches = new Set<number>();
  let nextTurnBackground = false;
  let finishedTurns = 0;
  const backend = new ClaudeBackend({
    store: new ClaudeSessionStore(root),
    query: (args) => {
      const launch = launches.push(args.options ?? {}) - 1;
      async function* stream() {
        for await (const _ of args.prompt as AsyncIterable<SDKUserMessage>) {
          promptLaunch.push(launch);
          if (nextTurnBackground) {
            backgroundLaunches.add(launch);
            yield { type: "system", subtype: "task_started", task_id: `task-${launch}`, description: "Fixture task",
              task_type: "local_bash", is_backgrounded: true } as SDKMessage;
          }
          yield { type: "result", subtype: "success", is_error: false, result: "OK" } as SDKMessage;
        }
      }
      return Object.assign(stream(), { close: vi.fn() }) as unknown as Query;
    },
    inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
    resolveEnv: async () => ({ PATH: "/fixture" }),
    resolveProviderEnvOverlay: async () => await resolveProviderEnvOverlay("claude", {
      readOverlay: () => overlay,
      readApiKeyRecords: keys,
      readSecret: async () => SECRET,
    }),
    providerEnvRevision: () => providerEnvOverlayRevision(overlay, keys()),
    discoverModels: async () => [],
    emit: async ({ notification }) => {
      if (notification.method === "turn/completed" || notification.method === "turn/failed") finishedTurns++;
    },
    request: async () => ({ decision: "accept" }),
    cancelRequest: async () => {},
  });
  try {
    const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
    /** The launch still holding background work, if any. */
    let retained: number | undefined;
    for (const [step, command] of commands.entries()) {
      if (command.kind === "save") {
        overlay = overlayFor(command.region);
        continue;
      }
      if (command.kind === "breakKey" || command.kind === "fixKey") {
        keyUsable = command.kind === "fixKey";
        continue;
      }
      const savedRegion = overlay.env[1]!.value.kind === "literal" ? overlay.env[1]!.value.value : "";
      const prompts = promptLaunch.length;
      const finished = finishedTurns;
      nextTurnBackground = command.background;
      const started = backend.startTurn({ threadId, input: [{ type: "text", text: `turn ${step}` }] });
      if (!keyUsable && retained === undefined) {
        // A broken key refuses a fresh launch rather than falling back.
        await expect(started).rejects.toThrow(/Claude environment in Settings/);
        expect({ step, prompts: promptLaunch.length }).toEqual({ step, prompts });
        continue;
      }
      await started;
      await vi.waitFor(() => expect(promptLaunch.length).toBe(prompts + 1));
      const launch = promptLaunch.at(-1)!;
      const env = launches[launch]!.env!;
      if (retained !== undefined) {
        expect({ step, launch }).toEqual({ step, launch: retained });
        // Claude holds this turn open until the background task settles,
        // which the fixture never reports, so the scenario ends here.
        break;
      }
      // Callers start a thread's next turn after this one ends.
      await vi.waitFor(() => expect(finishedTurns).toBe(finished + 1), { timeout: 2_000 });
      {
        expect({ step, region: env.AWS_REGION, token: env.AWS_BEARER_TOKEN_BEDROCK })
          .toEqual({ step, region: savedRegion, token: SECRET });
      }
      if (backgroundLaunches.has(launch)) retained = launch;
    }
  } finally {
    await backend.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("Claude Settings environment lifecycle model", () => {
  // Shrunk from the model with the turn's strict check removed: the turn
  // started on a process without the Bedrock token.
  it("starts no process for a turn while its vault key is unusable", async () => {
    await replay([{ kind: "breakKey" }, { kind: "turn", background: false }]);
  });

  it("starts the next idle turn with newly saved rows", async () => {
    await replay([{ kind: "turn", background: false }, { kind: "save", region: "eu-west-1" }, { kind: "turn", background: false }]);
  });

  it("keeps a process holding background work on its own rows after a save", async () => {
    await replay([{ kind: "turn", background: true }, { kind: "save", region: "eu-west-1" }, { kind: "turn", background: false }]);
  });

  it("starts each turn with the saved rows unless background work holds the process", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(commandArb, { minLength: 1, maxLength: 8, size: "max" }),
      replay,
    ), {
      // A real ClaudeBackend per run; the pinned cases above cover the
      // paths, and MBT_RUNS=300 searches locally.
      numRuns: Number(process.env.MBT_RUNS ?? 3),
    });
  });
});
