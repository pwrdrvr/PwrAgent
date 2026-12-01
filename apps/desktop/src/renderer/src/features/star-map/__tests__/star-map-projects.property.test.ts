import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadProjectLabel } from "../star-map-projects";

function checkScratchThreadProjectLabel(params: {
  windows: boolean;
  primaryLabel: string;
  folderName: string;
}) {
  const root = params.windows
    ? "C:/Users/dev/.pwragent/projects"
    : "/Users/dev/.pwragent/projects";
  const rawPath = `${root}/${params.folderName}`;
  const path = params.windows ? rawPath.replaceAll("/", "\\") : rawPath;
  const thread: NavigationThreadSummary = {
    id: "scratch-thread",
    source: "codex",
    title: "Quick test",
    titleSource: "explicit",
    updatedAt: 1_000,
    createdAt: 900,
    linkedDirectories: [
      {
        id: path,
        kind: "local",
        label: params.primaryLabel,
        path,
        scratchWorkspaceRoot: root,
      },
    ],
    inbox: { inInbox: false },
  };
  expect(threadProjectLabel(thread)).toBe("Scratch");
}

// Pinned counterexample: when primary.label already equals "Scratch",
// `descriptor.label !== primary.label` was false and fell through to the
// raw scratch root basename ("projects") instead of "Scratch".
it("keeps Scratch label when primary linked directory is already labeled Scratch", () => {
  checkScratchThreadProjectLabel({
    windows: false,
    primaryLabel: "Scratch",
    folderName: "2026-12-01-a1b2c3",
  });
});

it("always labels Star Map scratch threads as Scratch", () => {
  fc.assert(
    fc.property(
      fc.record({
        windows: fc.boolean(),
        primaryLabel: fc.constantFrom("Scratch", "Workspaces", "2026-12-01-a1b2c3", "projects"),
        folderName: fc.constantFrom("2026-12-01-a1b2c3", "2026-11-21-5d89f1"),
      }),
      checkScratchThreadProjectLabel,
    ),
    { numRuns: Number(process.env.MBT_RUNS ?? 50) },
  );
});
