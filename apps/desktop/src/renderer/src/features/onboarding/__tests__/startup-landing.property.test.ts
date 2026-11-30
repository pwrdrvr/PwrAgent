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

const directoryCandidateArb: fc.Arbitrary<StartupLandingDirectoryCandidate> = fc.record({
  key: fc.string({ minLength: 1, maxLength: 24 }),
  kind: fc.constantFrom("directory" as const, "workspace" as const, "unlinked" as const),
  label: fc.string({ minLength: 1, maxLength: 16 }),
  path: fc.option(fc.string({ minLength: 1, maxLength: 32 }), { nil: undefined }),
  latestUpdatedAt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
  launchpad: fc.option(
    fc.record({
      registeredAt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: undefined }),
      updatedAt: fc.integer({ min: 0, max: 1_000_000 }),
    }),
    { nil: undefined },
  ),
});

describe("startup landing and Day-1 gating properties", () => {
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
          const recency = (entry: StartupLandingDirectoryCandidate) =>
            Math.max(
              entry.latestUpdatedAt ?? 0,
              entry.launchpad?.registeredAt ?? 0,
              entry.launchpad?.updatedAt ?? 0,
            );
          const chosenRecency = recency(forward!);
          for (const candidate of realProjects) {
            expect(chosenRecency).toBeGreaterThanOrEqual(recency(candidate));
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

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (totalThreadCount, hasActiveTurn, dismissed, isRemote, hasAssistantReply, worktreeAvailable) => {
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
            isRemote,
            dismissed,
          });
          expect(shown).toBe(
            totalThreadCount === 1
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
