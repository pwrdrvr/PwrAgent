import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDefaults } from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { applyFactoryBriefSettingsPatch } from "../factory-brief-model";
import { createFactoryTaskStart } from "../factory-start-task";

const aster = { key: "directory:/example/aster", label: "Aster", path: "/example/aster" };

const backends = [
  {
    kind: "codex",
    label: "Codex",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "gpt-5.5", label: "GPT-5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        { id: "gpt-5.5-mini", label: "GPT-5.5 mini", supportsReasoning: true, reasoningEfforts: ["low", "medium"] },
      ],
      reasoningEfforts: ["low", "medium", "high"],
    },
  },
  {
    kind: "claude",
    label: "Claude",
    available: true,
    capabilities: { createThread: true },
    launchpadOptions: {
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5", current: true, supportsReasoning: true, reasoningEfforts: ["low", "high", "max"] },
      ],
    },
  },
] as unknown as BackendSummary[];

describe("factory brief start request", () => {
  const settingsArb = fc.record({
    backend: fc.constantFrom("codex" as const, "claude" as const),
    model: fc.option(fc.constantFrom("gpt-5.5", "gpt-5.5-mini", "claude-opus-5-5"), { nil: undefined }),
    reasoningEffort: fc.option(fc.constantFrom("low", "medium", "high"), { nil: undefined }),
    workMode: fc.constantFrom("local" as const, "worktree" as const),
  });
  const attachmentArb = fc.oneof(
    fc.record({ type: fc.constant("image" as const), name: fc.string(), url: fc.webUrl() }),
    fc.record({ type: fc.constant("localFile" as const), name: fc.string(), path: fc.string({ minLength: 1 }) }),
  );

  it("carries the chosen settings, isolation and every attachment, in order", async () => {
    await fc.assert(fc.asyncProperty(
      settingsArb, fc.boolean(), fc.array(attachmentArb, { maxLength: 6 }), fc.string(),
      async (picked, isolated, attachments, text) => {
        const materializeDirectoryLaunchpad = vi.fn(async (request: unknown) => request);
        const start = createFactoryTaskStart({ materializeDirectoryLaunchpad } as never, aster, {
          settings: { ...picked, executionMode: "default" },
        });
        const request = await start(text, isolated, attachments) as never as {
          launchpad: NavigationLaunchpadDefaults;
          requiredWorkMode?: string;
          input: AppServerTurnInputItem[];
        };
        expect(request.launchpad.backend).toBe(picked.backend);
        expect(request.launchpad.model).toBe(picked.model);
        expect(request.launchpad.reasoningEffort).toBe(picked.reasoningEffort);
        expect(request.launchpad.workMode).toBe(isolated ? "worktree" : picked.workMode);
        expect(request.requiredWorkMode).toBe(isolated ? "worktree" : undefined);
        expect(request.input).toEqual([{ type: "text", text }, ...attachments]);
      },
    ));
  });

  it("a provider switch lands on a model that provider offers, and switching back restores the pick", () => {
    fc.assert(fc.property(
      fc.constantFrom("gpt-5.5", "gpt-5.5-mini"), fc.constantFrom("low", "medium"),
      (model, reasoningEffort) => {
        const start: NavigationLaunchpadDefaults = { backend: "codex", executionMode: "default", model: "gpt-5.5" };
        const picked = applyFactoryBriefSettingsPatch(start, { model, reasoningEffort }, backends);
        const away = applyFactoryBriefSettingsPatch(picked, { backend: "claude", codexModelProviderId: undefined }, backends);
        expect(away.backend).toBe("claude");
        // Unset means the provider's own default, resolved by the owner.
        expect(away.model ?? "").not.toMatch(/^gpt-/);
        const back = applyFactoryBriefSettingsPatch(away, { backend: "codex", codexModelProviderId: undefined }, backends);
        expect(back).toEqual(expect.objectContaining({ backend: "codex", model, reasoningEffort }));
      },
    ));
  });
});
