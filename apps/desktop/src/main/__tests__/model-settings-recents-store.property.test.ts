import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { codexSpeedSettings, selectedCodexSpeed, type CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import { resolveModelSettingsFromOptions } from "../app-server/thread-model-options";
import { listModelSettingsRecents, recordModelSettingsRecent } from "../state/model-settings-recents-store";
import type { StateDb } from "../state/state-db";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const codexOptions: BackendLaunchpadOptions = {
  models: [
    {
      id: "gpt-6.2-astra",
      label: "GPT-6.2-Astra",
      supportsReasoning: true,
      supportsFast: true,
      serviceTiers: ["priority"],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "xhigh",
    },
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      supportsReasoning: true,
      supportsFast: true,
      serviceTiers: ["priority", "ultrafast"],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "gpt-6-luna",
      label: "GPT-6-Luna",
      supportsReasoning: true,
      supportsFast: false,
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
  ],
  supportsFastMode: true,
};

type LaunchpadState = {
  backend: "codex";
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
};

type Command =
  | { kind: "toggleFastOnly"; fast: boolean }
  | { kind: "setSpeed"; speed: CodexSpeed }
  | { kind: "changeModel"; model: string }
  | { kind: "changeEffort"; effort: string }
  | { kind: "reopen" }
  | { kind: "startThread" };

const commandArbitrary: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("toggleFastOnly" as const), fast: fc.boolean() }),
  fc.record({ kind: fc.constant("setSpeed" as const), speed: fc.constantFrom<CodexSpeed>("standard", "fast", "ultrafast") }),
  fc.record({ kind: fc.constant("changeModel" as const), model: fc.constantFrom("gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna") }),
  fc.record({ kind: fc.constant("changeEffort" as const), effort: fc.constantFrom("low", "medium", "high", "xhigh") }),
  fc.constant({ kind: "reopen" as const }),
  fc.constant({ kind: "startThread" as const }),
);

function effectiveIdentity(recent: ModelSettingsRecent): string {
  const speed = recent.backend === "codex" ? selectedCodexSpeed(recent) : "standard";
  return JSON.stringify([recent.backend, recent.model ?? "", recent.reasoningEffort ?? "", speed]);
}

function replayLaunchpadToStore(commands: Command[], sharedDb?: StateDb) {
  const db = sharedDb ?? openInMemoryStateDb({ profileName: "dev" });
  if (sharedDb) {
    db.raw.prepare("DELETE FROM meta WHERE key = ?").run("modelSettingsRecents");
  }
  let launchpad: LaunchpadState = {
    backend: "codex",
    model: "gpt-6.2-astra",
    reasoningEffort: "xhigh",
  };
  let expectedOrder: string[] = [];

  try {
    for (const command of commands) {
      if (command.kind === "toggleFastOnly") {
        // Mirrors Composer.tsx fastOnly -> updateDirectoryLaunchpadForKey
        const next = { ...launchpad, fastMode: command.fast };
        const resolved = resolveModelSettingsFromOptions("codex", codexOptions, next);
        // Mirrors thread-directory-service.ts clearing serviceTier when only fastMode is patched.
        resolved.serviceTier = undefined;
        launchpad = { backend: "codex", ...resolved };
      } else if (command.kind === "setSpeed") {
        // Mirrors Composer.tsx speedOptions.includes("ultrafast") / pickRecent
        const patch = codexSpeedSettings(command.speed);
        const next = { ...launchpad, ...patch };
        const resolved = resolveModelSettingsFromOptions("codex", codexOptions, next);
        launchpad = { backend: "codex", ...resolved };
      } else if (command.kind === "changeModel") {
        const next = { ...launchpad, model: command.model };
        const resolved = resolveModelSettingsFromOptions("codex", codexOptions, next);
        launchpad = { backend: "codex", ...resolved };
      } else if (command.kind === "changeEffort") {
        const next = { ...launchpad, reasoningEffort: command.effort };
        const resolved = resolveModelSettingsFromOptions("codex", codexOptions, next);
        launchpad = { backend: "codex", ...resolved };
      } else if (command.kind === "reopen") {
        const resolved = resolveModelSettingsFromOptions("codex", codexOptions, launchpad);
        launchpad = { backend: "codex", ...resolved };
      } else {
        // Even if a caller sends raw launchpad speed fields (including an older peer),
        // the store canonicalizes Codex speed and deduplicates without extra writes.
        const raw: ModelSettingsRecent = {
          backend: launchpad.backend,
          ...(launchpad.model ? { model: launchpad.model } : {}),
          ...(launchpad.reasoningEffort ? { reasoningEffort: launchpad.reasoningEffort } : {}),
          ...(launchpad.serviceTier ? { serviceTier: launchpad.serviceTier } : {}),
          ...(launchpad.fastMode ? { fastMode: true } : {}),
        };
        const expectedSpeed = selectedCodexSpeed(launchpad);
        const identity = JSON.stringify([launchpad.backend, launchpad.model ?? "", launchpad.reasoningEffort ?? "", expectedSpeed]);
        const changesBefore = (db.raw.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
        recordModelSettingsRecent(db, "composer", raw);
        const changesAfter = (db.raw.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
        const alreadyFront = expectedOrder[0] === identity;
        expectedOrder = [identity, ...expectedOrder.filter((entry) => entry !== identity)].slice(0, 10);

        const stored = listModelSettingsRecents(db, "composer");
        expect(stored.map(effectiveIdentity)).toEqual(expectedOrder);
        // Re-running the newest effective setting must not write to SQLite.
        expect(changesAfter - changesBefore).toBe(alreadyFront ? 0 : 1);
      }
    }
  } finally {
    if (!sharedDb) {
      db.close();
    }
  }
}

describe("model settings recents store model", () => {
  // Pinned counterexample: setSpeed("fast") produced serviceTier: "priority" + fastMode: true
  // through resolveModelSettingsFromOptions, while toggleFastOnly(true) cleared serviceTier.
  // Starting a thread under each created two Fast rows in SQLite for the same setting.
  it("deduplicates Fast starts after setSpeed and toggleFastOnly without extra writes", () => {
    replayLaunchpadToStore([
      { kind: "setSpeed", speed: "fast" },
      { kind: "startThread" },
      { kind: "toggleFastOnly", fast: true },
      { kind: "startThread" },
    ]);
  });

  // Pinned counterexample: reopening a Fast launchpad or changing effort restores
  // serviceTier: "priority", which previously duplicated an earlier fastMode-only start.
  it("deduplicates Fast starts across fastOnly toggle followed by launchpad reopen", () => {
    replayLaunchpadToStore([
      { kind: "toggleFastOnly", fast: true },
      { kind: "startThread" },
      { kind: "reopen" },
      { kind: "startThread" },
    ]);
  });

  // Pinned counterexample: existing profiles on disk already hold duplicate entries from
  // before canonicalization; listing them must immediately collapse duplicates.
  it("collapses pre-existing duplicate Fast entries already persisted in SQLite on read", () => {
    const db = openInMemoryStateDb({ profileName: "dev" });
    try {
      db.setMeta("modelSettingsRecents", JSON.stringify({
        composer: [
          { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", fastMode: true },
          { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium", fastMode: true },
          { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium", serviceTier: "priority", fastMode: true },
          { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
          { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", serviceTier: "priority", fastMode: true },
        ],
      }));
      expect(listModelSettingsRecents(db, "composer")).toEqual([
        { backend: "codex", model: "gpt-6.2-astra", reasoningEffort: "xhigh", fastMode: true },
        { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium", fastMode: true },
        { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      ]);
    } finally {
      db.close();
    }
  });

  it("deduplicates equivalent Codex speed representations across real launchpad transitions", () => {
    const db = openInMemoryStateDb({ profileName: "dev" });
    try {
      fc.assert(
        fc.property(
          fc.array(commandArbitrary, { minLength: 1, maxLength: 24, size: "max" }),
          (commands) => replayLaunchpadToStore(commands, db),
        ),
        { numRuns: 5 },
      );
    } finally {
      db.close();
    }
  });

  it("collapses legacy duplicate speed entries already persisted in SQLite on read", () => {
    const db = openInMemoryStateDb({ profileName: "dev" });
    try {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              backend: fc.constantFrom("codex" as const, "claude" as const),
              model: fc.constantFrom("gpt-6.2-astra", "gpt-6.2-sol", "opus"),
              reasoningEffort: fc.option(fc.constantFrom("medium", "xhigh"), { nil: undefined }),
              serviceTier: fc.option(fc.constantFrom("priority", "fast", "ultrafast", "flex"), { nil: undefined }),
              fastMode: fc.option(fc.boolean(), { nil: undefined }),
            }),
            { minLength: 1, maxLength: 12, size: "max" },
          ),
          (persisted) => {
            db.setMeta("modelSettingsRecents", JSON.stringify({ composer: persisted }));
            const listed = listModelSettingsRecents(db, "composer");
            const ids = listed.map(effectiveIdentity);
            expect(new Set(ids).size).toBe(ids.length);
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      db.close();
    }
  });
});
