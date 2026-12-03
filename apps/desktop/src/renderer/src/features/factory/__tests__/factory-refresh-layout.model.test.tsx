import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FactoryWindow } from "../FactoryWindow";

/**
 * A routine read never moves the board. Refresh, returning to the window and
 * selecting a card all start a read; while it is in flight the window shows
 * the same top-level layout it showed before the read, reports the read in
 * the toolbar's refresh slot, and keeps the last confirmed board painted.
 *
 * jsdom does no layout, so the oracle is structural: the `.factory-screen`
 * children above the workspace are what decide the board's top edge, and a
 * transient row there (the old "Reading Factory evidence…" banner) is the
 * shift. `e2e/factory-refresh-layout.spec.ts` measures the pixels.
 */
type Command = { kind: "refresh" } | { kind: "open"; pr: number };

const projectKey = "directory:/example/aster";
const repo = { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" } as const;
const aster = { key: projectKey, label: "Aster", path: "/example/aster", origin: { owner: repo.owner, repository: repo.name } };
const PRS = 3;

function projection(request: FactoryProjectReadRequest): FactoryProjectProjection {
  const pullRequests = Array.from({ length: PRS }, (_, n) => ({
    number: n + 1, title: `Improve cache ${n + 1}`, url: `https://github.com/northwind-labs/Aster/pull/${n + 1}`,
    lifecycle: "open" as const, draft: false, firstParty: true,
    revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
  }));
  const selected = request.selection ? pullRequests[request.selection.number - 1] : undefined;
  return {
    projectKey, repository: repo, authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
    inventory: "observed", truncated: false, pullRequests,
    ...(selected ? {
      selected: { kind: "observed" as const, evidence: {
        pullRequest: selected, revision: selected.revision, revisionState: "current" as const,
        ci: "pending" as const, review: "absent" as const, reviewCoverage: "complete" as const, digest: "synthetic",
        candidate: { kind: "none" as const }, receipts: [],
      } },
    } : {}),
  };
}

/** Every read waits until the test releases it, so the pending state can be observed. */
function heldReads() {
  const waiting: Array<() => void> = [];
  const read = vi.fn((request: FactoryProjectReadRequest) => new Promise<FactoryProjectProjection>((resolve) => {
    waiting.push(() => resolve(projection(request)));
  }));
  return {
    read,
    get pending() { return waiting.length; },
    async release() {
      await act(async () => {
        for (const resolve of waiting.splice(0)) resolve();
      });
    },
  };
}

/** The rows that sit above the board and so decide where it starts. */
function chromeAboveBoard(): string[] {
  const screenRoot = document.querySelector(".factory-screen");
  if (!screenRoot) throw new Error("Factory screen is not mounted.");
  const rows: string[] = [];
  for (const child of Array.from(screenRoot.children)) {
    if (child.classList.contains("factory-workspace")) break;
    rows.push(`${child.tagName.toLowerCase()}.${child.className}[${child.getAttribute("role") ?? ""}]`);
  }
  return rows;
}

function boardTitles(): string[] {
  return Array.from({ length: PRS }, (_, n) => `Improve cache ${n + 1}`)
    .filter((title) => screen.queryAllByText(title).length > 0);
}

async function click(element: HTMLElement) {
  await act(async () => { fireEvent.click(element); });
}

async function mountLoaded() {
  const reads = heldReads();
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: reads.read,
  });
  render(<FactoryWindow />);
  await click(await screen.findByRole("option", { name: /^Aster\b/ }));
  await waitFor(() => expect(reads.pending).toBe(1));
  await reads.release();
  await screen.findAllByText("Improve cache 1");
  return reads;
}

async function replay(commands: Command[]) {
  // Each generated run, including a shrink after a failed one, starts from a
  // fresh window rather than the last run's tree and recents.
  cleanup();
  window.localStorage.clear();
  const reads = await mountLoaded();
  const idleChrome = chromeAboveBoard();
  const refreshButton = () => screen.getByRole("button", { name: "Refresh pull requests" });
  const status = () => screen.getByTestId("factory-refresh-status");

  for (const command of commands) {
    const before = boardTitles();
    if (command.kind === "refresh") {
      await click(refreshButton());
    } else {
      const row = screen.queryAllByRole("button", { name: new RegExp(`Improve cache ${command.pr}\\b`) })[0];
      if (!row) continue;
      await click(row);
    }

    if (reads.pending > 0) {
      expect(chromeAboveBoard()).toEqual(idleChrome);
      expect(document.querySelector(".factory-banner")).toBeNull();
      expect(refreshButton()).toHaveAttribute("aria-busy", "true");
      expect(status()).toHaveTextContent("Refreshing…");
      // Stale-while-revalidate: the last confirmed board stays painted.
      expect(boardTitles()).toEqual(before);
    }

    await reads.release();
    expect(chromeAboveBoard()).toEqual(idleChrome);
    expect(refreshButton()).not.toHaveAttribute("aria-busy");
    expect(status().querySelector("[aria-live]")).toHaveTextContent("");
  }
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("says a project's first read is running where its board will appear", async () => {
  const reads = heldReads();
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => [aster],
    openFactoryThread: vi.fn(async () => {}),
    readFactoryProject: reads.read,
  });
  render(<FactoryWindow />);
  const option = await screen.findByRole("option", { name: /^Aster\b/ });
  const status = screen.getByTestId("factory-refresh-status").querySelector("[aria-live]");
  await click(option);
  await waitFor(() => expect(reads.pending).toBe(1));
  expect(screen.getByText("Reading pull requests…")).toBeInTheDocument();
  // The live region existed before the read began, so the read is announced.
  expect(screen.getByTestId("factory-refresh-status").querySelector("[aria-live]")).toBe(status);
  expect(status).toHaveTextContent("Refreshing…");
  await reads.release();
  expect(screen.queryByText("Reading pull requests…")).toBeNull();
  await screen.findAllByText("Improve cache 1");
});

// Shrunk counterexample from the property on pre-fix code: selecting a card
// alone mounted the "Reading Factory evidence…" banner above the board.
it("keeps the chrome above the board fixed when a card is selected", async () => {
  await replay([{ kind: "open", pr: 1 }]);
});

it("keeps the chrome above the board fixed through a refresh and a card selection", async () => {
  await replay([{ kind: "refresh" }, { kind: "open", pr: 2 }, { kind: "refresh" }]);
});

it("keeps the chrome above the board fixed through any sequence of routine reads", async () => {
  const command: fc.Arbitrary<Command> = fc.oneof(
    fc.constant({ kind: "refresh" as const }),
    fc.integer({ min: 1, max: PRS }).map((pr) => ({ kind: "open" as const, pr })),
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 3 }), replay), { numRuns: 5 });
});
