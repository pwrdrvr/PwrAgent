import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  directorySupportsNewWorktree,
  hasRegisteredProjectDirectory,
  resolveEffectiveLaunchpadConnectionsDock,
  selectStartupLandingDirectory,
  shouldShowDayOneEmptyHero,
  shouldShowSecondThreadWorktreePrompt,
  type StartupLandingDirectoryCandidate,
} from "../startup-landing";
import {
  formatDirectoryDisplayLabel,
  NEW_SCRATCH_THREAD_LABEL,
  SCRATCH_THREAD_PICKER_LABEL,
  SCRATCH_WORKSPACE_LABEL,
} from "../../../lib/scratch-workspace-labels";

const adversarialLabelArb = fc.oneof(
  fc.string({ minLength: 1, maxLength: 16 }),
  fc.constantFrom("Cafe\u0301", "Caf\u00e9", "app", "app\u200b", "App"),
);

const timestampArb = fc.oneof(
  fc.integer({ min: 0, max: 1_000_000 }),
  fc.constantFrom(Number.NaN, -1, Number.NEGATIVE_INFINITY),
);

const directoryCandidateArb: fc.Arbitrary<StartupLandingDirectoryCandidate> = fc.record({
  key: fc.string({ minLength: 1, maxLength: 24 }),
  kind: fc.constantFrom("directory" as const, "workspace" as const, "unlinked" as const),
  label: adversarialLabelArb,
  path: fc.option(fc.string({ minLength: 1, maxLength: 32 }), { nil: undefined }),
  latestUpdatedAt: fc.option(timestampArb, { nil: undefined }),
  launchpad: fc.option(
    fc.record({
      registeredAt: fc.option(timestampArb, { nil: undefined }),
      updatedAt: timestampArb,
    }),
    { nil: undefined },
  ),
});

function expectedRecency(entry: StartupLandingDirectoryCandidate): number {
  const finite = (value: number | undefined): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  return Math.max(
    finite(entry.latestUpdatedAt),
    finite(entry.launchpad?.registeredAt),
    finite(entry.launchpad?.updatedAt),
  );
}

describe("startup landing and Day-1 gating properties", () => {
  // Pinned counterexample: NFC vs NFD collation-equivalent labels with equal recency
  // previously depended on input array order because localeCompare returned 0 while === was false.
  it("keeps selectStartupLandingDirectory order-independent across collation-equivalent labels", () => {
    const nfd: StartupLandingDirectoryCandidate = {
      key: "directory:/repos/cafe-z",
      kind: "directory",
      label: "Cafe\u0301",
      latestUpdatedAt: 100,
    };
    const nfc: StartupLandingDirectoryCandidate = {
      key: "directory:/repos/cafe-a",
      kind: "directory",
      label: "Caf\u00e9",
      latestUpdatedAt: 100,
    };
    expect(selectStartupLandingDirectory([nfd, nfc])?.key).toBe(
      selectStartupLandingDirectory([nfc, nfd])?.key,
    );
  });

  // Pinned counterexample: a NaN timestamp in the first candidate previously poisoned
  // bestRecency = NaN and beat every real directory that followed it.
  it("ignores non-finite timestamps when picking the newest startup landing directory", () => {
    const broken: StartupLandingDirectoryCandidate = {
      key: "directory:/repos/broken",
      kind: "directory",
      label: "Broken",
      latestUpdatedAt: Number.NaN,
    };
    const healthy: StartupLandingDirectoryCandidate = {
      key: "directory:/repos/healthy",
      kind: "directory",
      label: "Healthy",
      latestUpdatedAt: 500,
    };
    expect(selectStartupLandingDirectory([broken, healthy])?.key).toBe(healthy.key);
    expect(selectStartupLandingDirectory([healthy, broken])?.key).toBe(healthy.key);
  });

  it("selectStartupLandingDirectory is order-independent and picks the newest real project directory", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(directoryCandidateArb, {
          selector: (entry) => entry.key,
          maxLength: 20,
        }),
        (directories) => {
          const forward = selectStartupLandingDirectory(directories);
          const reversed = selectStartupLandingDirectory([...directories].reverse());
          expect(forward?.key).toBe(reversed?.key);

          const realProjects = directories.filter((entry) => entry.kind === "directory");
          if (realProjects.length === 0) {
            expect(forward).toBeUndefined();
            return;
          }
          expect(forward).toBeDefined();
          expect(forward?.kind).toBe("directory");
          const chosenRecency = expectedRecency(forward!);
          for (const candidate of realProjects) {
            expect(chosenRecency).toBeGreaterThanOrEqual(expectedRecency(candidate));
          }
        },
      ),
    );
  });

  it("resolveEffectiveLaunchpadConnectionsDock defers promo tiles on fresh profiles unless explicitly configured", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("launchpad" as const, "sidebar" as const, "pending" as const),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (storedDock, explicitlyConfigured, navigationLoaded, hasAnyThreads, settingsFailed) => {
          const result = resolveEffectiveLaunchpadConnectionsDock({
            storedDock,
            explicitlyConfigured,
            navigationLoaded,
            hasAnyThreads,
            settingsFailed,
          });
          if (explicitlyConfigured) {
            expect(result.autoDeferredOnFreshProfile).toBe(false);
            expect(result.dock).toBe(storedDock === "pending" ? "launchpad" : storedDock);
            return;
          }
          if (storedDock === "pending" && !settingsFailed) {
            expect(result.dock).toBe("pending");
            return;
          }
          if (!navigationLoaded) {
            expect(result.dock).toBe("pending");
            return;
          }
          if (!hasAnyThreads) {
            expect(result).toEqual({ dock: "sidebar", autoDeferredOnFreshProfile: true });
            return;
          }
          expect(result.autoDeferredOnFreshProfile).toBe(false);
          expect(result.dock).toBe(storedDock === "pending" ? "launchpad" : storedDock);
        },
      ),
    );
  });

  it("shouldShowDayOneEmptyHero shows only for local non-materializing root scratch launchpads with no projects", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("directory" as const, "workspace" as const, "unlinked" as const),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (directoryKind, hasParent, materializing, isRemote, hasRegisteredProjects, scratchModeChosen) => {
          const shown = shouldShowDayOneEmptyHero({
            launchpad: {
              directoryKind,
              ...(hasParent ? { parentThreadId: "parent-1" } : {}),
            },
            launchpadMaterializing: materializing,
            isRemote,
            hasRegisteredProjects,
            scratchModeChosen,
          });
          expect(shown).toBe(
            directoryKind === "workspace"
            && !hasParent
            && !materializing
            && !isRemote
            && !hasRegisteredProjects
            && !scratchModeChosen,
          );
        },
      ),
    );
  });

  it("shouldShowSecondThreadWorktreePrompt requires a fresh profile's first idle completed thread in a Git repo", () => {
    const completedEntries: AppServerThreadEntry[] = [
      { type: "message", id: "u1", role: "user", text: "Summarize README" },
      { type: "message", id: "a1", role: "assistant", text: "Here is the summary." },
    ];
    const gitDirectory: Pick<NavigationDirectorySummary, "kind" | "path" | "gitStatus"> = {
      kind: "directory",
      path: "/repo/demo",
      gitStatus: { currentBranch: "main", worktreeCreationAvailable: true },
    };

    // Pinned counterexample: while Thread 2 is already materializing (pendingThreadStartCount = 1),
    // totalThreadCount is still 1; returning to Thread 1 must not re-offer the Thread 2 CTA.
    expect(
      shouldShowSecondThreadWorktreePrompt({
        selectedThread: {},
        selectedDirectory: gitDirectory,
        transcriptEntries: completedEntries,
        totalThreadCount: 1,
        pendingThreadStartCount: 1,
      }),
    ).toBe(false);

    // Pinned counterexample: if selectedThread itself carries threadStatus: "active" before
    // activeTurnId hydrates, do not offer "Run a second task in parallel" mid-turn.
    expect(
      shouldShowSecondThreadWorktreePrompt({
        selectedThread: { threadStatus: "active" },
        selectedDirectory: gitDirectory,
        transcriptEntries: completedEntries,
        totalThreadCount: 1,
      }),
    ).toBe(false);

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          totalThreadCount,
          pendingThreadStartCount,
          hasActiveTurn,
          dismissed,
          isRemote,
          hasAssistantReply,
          worktreeAvailable,
        ) => {
          const shown = shouldShowSecondThreadWorktreePrompt({
            selectedThread: {},
            selectedDirectory: {
              ...gitDirectory,
              gitStatus: {
                currentBranch: "main",
                worktreeCreationAvailable: worktreeAvailable,
              },
            },
            transcriptEntries: hasAssistantReply ? completedEntries : completedEntries.slice(0, 1),
            activeTurnId: hasActiveTurn ? "turn-1" : undefined,
            totalThreadCount,
            pendingThreadStartCount,
            isRemote,
            dismissed,
          });
          expect(shown).toBe(
            totalThreadCount === 1
            && pendingThreadStartCount === 0
            && !hasActiveTurn
            && !dismissed
            && !isRemote
            && hasAssistantReply
            && worktreeAvailable,
          );
        },
      ),
    );
  });

  it("unifies scratch workspace display labels across legacy Workspaces and Scratch entries", () => {
    expect(SCRATCH_WORKSPACE_LABEL).toBe("Scratch");
    expect(SCRATCH_THREAD_PICKER_LABEL).toBe("Scratch thread");
    expect(NEW_SCRATCH_THREAD_LABEL).toBe("New scratch thread");
    expect(formatDirectoryDisplayLabel({ kind: "workspace", label: "Workspaces" })).toBe("Scratch");
    expect(formatDirectoryDisplayLabel({ kind: "workspace", label: "Scratch" })).toBe("Scratch");
    expect(formatDirectoryDisplayLabel({ kind: "directory", label: "PwrAgnt" })).toBe("PwrAgnt");
    expect(formatDirectoryDisplayLabel(undefined)).toBeUndefined();
    expect(hasRegisteredProjectDirectory([{ kind: "workspace" }])).toBe(false);
    expect(hasRegisteredProjectDirectory([{ kind: "workspace" }, { kind: "directory" }])).toBe(true);
    expect(directorySupportsNewWorktree({ kind: "workspace", path: "/tmp/projects" })).toBe(false);
  });
});
