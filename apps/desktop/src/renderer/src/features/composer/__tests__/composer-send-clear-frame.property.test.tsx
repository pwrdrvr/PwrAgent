import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import fc from "fast-check";
import { useMemo, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { buildDirectoryReferenceMarkdown } from "../../../lib/directory-references";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Composer as ProductionComposer } from "../Composer";
import { hydrateComposerDraft } from "../composer-draft-hydration";
import { buildThreadComposerScopeKey, useComposerDraftStore } from "../useComposerDraftStore";

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: async (request) => navigationQueryFixture(request, props),
  }), [props.desktopApi]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

beforeAll(() => {
  const rect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const text = Text.prototype as Text & { getClientRects?: () => DOMRect[]; getBoundingClientRect?: () => DOMRect };
  text.getClientRects ??= () => [];
  text.getBoundingClientRect ??= () => rect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => rect;
});

afterEach(() => {
  cleanup();
});

const backend: BackendSummary = {
  kind: "codex", label: "Codex", available: true, methods: ["thread/start", "turn/start"],
  capabilities: {
    listThreads: true, createThread: true, resumeThread: true, renameThread: false,
    readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
    transcriptPagination: true, toolUse: false, approvalRequests: true, multiDirectoryThreads: true,
  },
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
};

function directory(label: string): NavigationDirectorySummary {
  return {
    key: `directory:/work/${label}`,
    kind: "directory",
    label,
    path: `/work/${label}`,
    threadKeys: [],
    needsAttentionCount: 0,
  };
}

type Inspection = "none" | "microtask" | "task";
type Scenario = {
  /** Project chips in the draft; zero sends plain text. */
  chips: number;
  /** Chips whose project the thread already links (no references row entry). */
  linked: number;
  /** How the reference inspection IPC answers, if the API has one. */
  inspection: Inspection;
  trigger: "enter" | "button";
};

const PROJECTS = ["orca", "bb", "t3code"];

type Frame = {
  step: string;
  empty: boolean;
  editorText: string;
  editorChips: number;
  references: number;
};

/**
 * Sends a draft, outside `act()` so React schedules the work as it does in
 * the app, and reads the composer at every task boundary — each a state the
 * browser can paint. One draft must be on screen at each: the placeholder
 * (`is-empty`) and the references row describe the text the editor shows.
 */
async function replay(scenario: Scenario): Promise<void> {
  const directories = PROJECTS.slice(0, scenario.chips).map(directory);
  const markdown = [
    "We can check",
    ...directories.map((entry) =>
      buildDirectoryReferenceMarkdown({ label: entry.label, path: entry.path! })),
    "for the CWD",
  ].join(" ");
  const { result, unmount: unmountStore } = renderHook(() => useComposerDraftStore());
  const store = result.current;
  store.set(buildThreadComposerScopeKey("codex", "thread-references"), {
    ...hydrateComposerDraft(markdown, [], undefined, undefined),
    imageAttachments: [],
  });
  const startTurn = vi.fn(async () => ({
    backend: "codex" as const, threadId: "thread-references", turnId: "turn-1",
  }));
  const answer = { pdfPaths: [], filePaths: [] };
  const inspectPdfReferencePaths = scenario.inspection === "microtask"
    ? vi.fn(async () => answer)
    // The app inspects over IPC, which answers in a later task.
    : vi.fn(() => new Promise<typeof answer>((resolve) => setTimeout(() => resolve(answer), 0)));
  const { container, unmount } = render(
    <Composer
      backends={[backend]}
      desktopApi={{
        onAgentEvent: () => () => undefined,
        startTurn,
        ...(scenario.inspection === "none" ? {} : { inspectPdfReferencePaths }),
      }}
      directories={directories}
      draftStore={store}
      skills={[]}
      thread={{
        id: "thread-references", title: "References", titleSource: "explicit", source: "codex",
        executionMode: "default",
        linkedDirectories: directories.slice(0, scenario.linked).map((entry) => ({
          id: entry.key, label: entry.label, path: entry.path!, kind: "local" as const,
        })),
        inbox: { inInbox: false },
      }}
    />,
  );
  const read = (step: string): Frame => ({
    step,
    empty: container.querySelector(".composer-tiptap-input")?.classList.contains("is-empty") ?? true,
    editorText: (container.querySelector(".ProseMirror")?.textContent ?? "").trim(),
    editorChips: container.querySelectorAll('.ProseMirror [data-mention-kind="directory"]').length,
    references: container.querySelectorAll(".composer__directory-reference").length,
  });
  const check = (frame: Frame) => {
    // The placeholder paints over the editor; it belongs to an empty editor
    // only. The references row lists the unlinked projects among the chips
    // the editor shows (the thread links the first `linked` of them).
    expect(frame).toEqual({
      ...frame,
      empty: frame.editorText === "",
      references: Math.max(0, frame.editorChips - scenario.linked),
    });
  };

  const before = read("before");
  expect(before).toEqual({
    step: "before",
    empty: false,
    editorText: expect.stringContaining("We can check"),
    editorChips: scenario.chips,
    references: scenario.chips - scenario.linked,
  });
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    if (scenario.trigger === "enter") {
      fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    }
    check(read("send"));
    for (let task = 0; task < 12; task++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      check(read(`task ${task}`));
    }
    expect(startTurn).toHaveBeenCalledOnce();
    expect(read("final")).toEqual({
      step: "final", empty: true, editorText: "", editorChips: 0, references: 0,
    });
  } finally {
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    unmount();
    unmountStore();
  }
}

const scenario: fc.Arbitrary<Scenario> = fc.record({
  chips: fc.integer({ min: 0, max: PROJECTS.length }),
  linkedShare: fc.integer({ min: 0, max: PROJECTS.length }),
  inspection: fc.constantFrom<Inspection>("none", "microtask", "task"),
  trigger: fc.constantFrom("enter" as const, "button" as const),
}).map(({ linkedShare, ...rest }) => ({ ...rest, linked: Math.min(linkedShare, rest.chips) }));

describe("composer send with project references", () => {
  // The reported send: two unlinked project chips, inspected over IPC. The
  // clear landed after the inspection's await, and the editor caught up only
  // after a paint: the sent text under the placeholder, without its row.
  it("clears the editor with the draft when inspection answers in a later task", () =>
    replay({ chips: 2, linked: 0, inspection: "task", trigger: "enter" }));

  // An already-resolved inspection still defers the clear past the key press.
  it("clears the editor with the draft when inspection answers in a microtask", () =>
    replay({ chips: 1, linked: 1, inspection: "microtask", trigger: "button" }));

  // Rendered composer: the CI budget caps this at 5 runs. A local search of
  // 500 runs passed with the fix; raise the literal temporarily to repeat it.
  it("shows one draft at every task boundary of a send", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: 5,
    });
  });
});
