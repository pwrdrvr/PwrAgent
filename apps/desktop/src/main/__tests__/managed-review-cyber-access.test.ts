import { describe, expect, it } from "vitest";
import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { ReviewRunMode } from "@pwragent/shared/contracts/agent";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { scheduledRow } from "../app-server/pwf3-owner-projections";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";

const eligible = { cyber: ["standard", "daybreakBlue"] as CyberAccessProgram[], daybreakAvailability: "available" as const };
const refused = { cyber: [] as CyberAccessProgram[], daybreakAvailability: "unavailableForModel" as const };

function setup(threadProgram: CyberAccessProgram | undefined, confirmed = true) {
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "review/start"] },
    models: [
      { id: "blue", label: "Blue model", current: true, ...(confirmed ? { availableAccessPrograms: eligible } : {}) },
      { id: "blue-2", label: "Other Blue model", availableAccessPrograms: eligible },
      { id: "plain", label: "Plain model", availableAccessPrograms: refused },
    ],
  });
  const overlayStore = createOverlayStoreMock({
    overlays: {
      "codex:thread-parent": {
        backend: "codex", threadId: "thread-parent", model: "blue",
        ...(threadProgram ? { cyberAccessProgram: threadProgram } : {}),
      } as ThreadOverlayState,
    },
  });
  return { codexClient, overlayStore, registry: createDesktopBackendRegistry({ codexClient, overlayStore }) };
}

type Case = {
  thread?: CyberAccessProgram;
  chosen?: CyberAccessProgram;
  model?: string;
  runMode?: ReviewRunMode;
};
const cases: Case[] = [undefined, "standard", "daybreakBlue"].flatMap((thread) =>
  [undefined, "standard", "daybreakBlue"].flatMap((chosen) =>
    [undefined, "plain"].flatMap((model) =>
      [undefined, "codex-sub-agent", "pwragent-sub-agent"].map((runMode) =>
        ({ thread, chosen, model, runMode }) as Case))))
  // Naming a program for a model that offers none is refused below.
  .filter(({ chosen, model }) => !(chosen && model === "plain"));

describe("review Cyber access", () => {
  /**
   * Rule: a review runs with the program chosen for it, else the thread's own
   * where the review's model offers it. A Daybreak review never reaches Codex's
   * review/start, which cannot carry a program, and never changes the thread.
   */
  it("requests the chosen or inherited program, or refuses", async () => {
    for (const { thread, chosen, model, runMode } of cases) {
      const label = JSON.stringify({ thread, chosen, model, runMode });
      const { codexClient, overlayStore, registry } = setup(thread);
      const start = registry.startReview({
        backend: "codex", threadId: "thread-parent", target: { type: "uncommittedChanges" },
        ...(chosen ? { cyberAccessProgram: chosen } : {}),
        ...(model ? { model } : {}),
        ...(model || chosen ? { reviewBackend: "codex" as const } : {}),
        ...(runMode ? { runMode } : {}),
      });
      const expected = chosen ?? (model === "plain" ? undefined : thread);
      if (chosen === "daybreakBlue" && runMode === "codex-sub-agent") {
        await expect(start, label).rejects.toThrow(/cannot use Daybreak/);
        expect(codexClient.lastStartReviewParams, label).toBeUndefined();
        expect(codexClient.startTurnCalls, label).toHaveLength(0);
      } else {
        await start;
        const managed = runMode === "pwragent-sub-agent" || expected === "daybreakBlue";
        expect(codexClient.lastStartReviewParams === undefined, label).toBe(managed);
        expect(codexClient.startTurnCalls, label).toHaveLength(managed ? 1 : 0);
        if (managed) {
          const turn = codexClient.startTurnCalls[0] as { cyberAccessProgram?: CyberAccessProgram };
          expect(turn.cyberAccessProgram, label).toBe(expected);
        }
      }
      const saved = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "thread-parent" });
      expect(saved?.cyberAccessProgram, label).toBe(thread);
      await registry.close();
    }
  });

  it("requests the thread's Daybreak while the catalog has no answer, and fails a choice the model refuses", async () => {
    const unconfirmed = setup("daybreakBlue", false);
    await unconfirmed.registry.startReview({
      backend: "codex", threadId: "thread-parent", target: { type: "uncommittedChanges" },
    });
    expect(unconfirmed.codexClient.lastStartReviewParams).toBeUndefined();
    expect(unconfirmed.codexClient.startTurnCalls).toMatchObject([{ cyberAccessProgram: "daybreakBlue" }]);
    await unconfirmed.registry.close();

    const unsupported = setup(undefined);
    await expect(unsupported.registry.startReview({
      backend: "codex", reviewBackend: "codex", threadId: "thread-parent", target: { type: "uncommittedChanges" },
      model: "plain", cyberAccessProgram: "daybreakBlue",
    })).rejects.toThrow(/Cyber access option Daybreak Blue is unavailable for/);
    await unsupported.registry.close();
  });

  it("starts Codex's own review of a Standard thread while the model catalog is unreadable", async () => {
    const { codexClient, registry } = setup("standard");
    codexClient.listModels = async () => { throw new Error("catalog unavailable"); };
    await registry.startReview({ backend: "codex", threadId: "thread-parent", target: { type: "uncommittedChanges" } });
    expect(codexClient.lastStartReviewParams).toBeDefined();
    await registry.close();
  });

  it("projects a scheduled review to viewers without the local-only fields", () => {
    const action: ScheduledThreadAction = {
      id: "scheduled-action:1", backend: "codex", threadId: "thread-parent", kind: "review", origin: "desktop",
      status: "scheduled", scheduledFor: 1, displayText: "Review", createdAt: 1, updatedAt: 1,
      review: { target: { type: "commit", sha: "abc", title: null }, reviewBackend: "codex", model: "blue" },
    };
    const drift = mainBoundaryTripwire.snapshot().total;
    expect(scheduledRow({ ...action, review: {
      ...action.review!, cyberAccessProgram: "daybreakBlue", continuation: "Make a PR", requestedBy: { causalMessagingAmbiguous: true },
    } })).toEqual(scheduledRow(action));
    expect(mainBoundaryTripwire.snapshot().total).toBe(drift);
  });
});
