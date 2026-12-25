import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ListThreadArtifactsResponse, ThreadArtifactDocument } from "@pwragent/shared/artifact-review";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ReadMarkdownFileResponse } from "@pwragent/shared/contracts/settings";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ArtifactsContextPanel } from "../context-panels/ArtifactsContextPanel";
import { useThreadArtifactReviewer } from "../useThreadArtifactReviewer";

/**
 * The promise: a reviewer that is open on an artifact stays put. Only the
 * operator, or a change to that artifact's own file, may replace what it
 * shows, and nothing blanks a document that has already loaded.
 *
 * Driven through the controller ThreadView mounts, with fresh thread and prop
 * objects on every render, because that is what other threads' work produces.
 */

function artifact(name: string, revision = 1): ThreadArtifactDocument {
  return {
    id: `/brain/${name}`,
    name,
    title: name,
    path: `/brain/${name}`,
    provider: "antigravity",
    updatedAtMs: revision,
    modifiedAtMs: revision,
  };
}

function thread(updatedAt: number): NavigationThreadSummary {
  return {
    id: "thread-1",
    title: "Thread",
    source: "acp:antigravity",
    updatedAt,
    linkedDirectories: [],
  } as unknown as NavigationThreadSummary;
}

async function flush() {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

function setup(options: { rail?: boolean } = {}) {
  const contents = new Map<string, string>();
  let artifacts = [artifact("plan.md"), artifact("notes.md")];
  for (const item of artifacts) {
    contents.set(item.path, `# ${item.name}\n\nBody of ${item.name}.\n\n## Risks\n\nRisk list.`);
  }
  const readMarkdownFile = vi.fn(async ({ path }: { path: string }): Promise<ReadMarkdownFileResponse> => ({
    path,
    content: contents.get(path),
  }));
  const listThreadArtifacts = vi.fn(async (): Promise<ListThreadArtifactsResponse> => ({
    // IPC clones, so every listing is a new array of new objects.
    artifacts: structuredClone(artifacts),
  }));
  const desktopApi = { readMarkdownFile, listThreadArtifacts } as unknown as DesktopApi;
  const onAnswer = vi.fn(async (): Promise<boolean> => true);
  let open: ((query?: string) => void) | undefined;

  function Host(props: { updatedAt: number; composerDisabled?: boolean }) {
    const selected = thread(props.updatedAt);
    const controller = useThreadArtifactReviewer(
      { desktopApi, composerDisabled: props.composerDisabled },
      selected,
      "acp:antigravity:thread-1",
      true,
      { directoryPaths: [], fileViewerContext: undefined },
      false,
      onAnswer,
    );
    open = controller.composerOpenHandler;
    return (
      <>
        {options.rail && controller.contextPanelProps
          ? <ArtifactsContextPanel {...controller.contextPanelProps} />
          : null}
        {controller.modal}
      </>
    );
  }

  const view = render(<Host updatedAt={1} />);
  return {
    contents,
    listThreadArtifacts,
    readMarkdownFile,
    onAnswer,
    setArtifacts: (next: ThreadArtifactDocument[]) => { artifacts = next; },
    rerender: (updatedAt: number, composerDisabled?: boolean) =>
      view.rerender(<Host updatedAt={updatedAt} composerDisabled={composerDisabled} />),
    open: (query?: string) => act(() => open?.(query)),
    scroller: () => document.querySelector<HTMLElement>(".artifact-review-modal .artifact-review__body")!,
  };
}

afterEach(cleanup);

describe("an open artifact reviewer stays put", () => {
  it("keeps the loaded document through unrelated thread renders, without reading it again", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const paragraph = screen.getByText("Body of plan.md.");
    expect(harness.readMarkdownFile).toHaveBeenCalledTimes(1);

    for (let render = 0; render < 20; render += 1) {
      harness.rerender(1);
      // Synchronously, before any read could settle: no "Loading artifact…"
      // frame may collapse the scroller and drop its position.
      expect(paragraph.isConnected).toBe(true);
    }
    await flush();
    expect(paragraph.isConnected).toBe(true);
    expect(harness.readMarkdownFile).toHaveBeenCalledTimes(1);
  });

  it("does not read an unchanged file again when the thread updates", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const paragraph = screen.getByText("Body of plan.md.");
    for (let updatedAt = 2; updatedAt < 8; updatedAt += 1) {
      harness.rerender(updatedAt);
      await flush();
      expect(paragraph.isConnected).toBe(true);
    }
    expect(harness.readMarkdownFile).toHaveBeenCalledTimes(1);
  });

  it("shows a rewritten artifact in place, without a loading frame", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const scroller = harness.scroller();
    const heading = screen.getByRole("heading", { name: "Risks" });
    harness.contents.set("/brain/plan.md", "# plan.md\n\nRewritten body.\n\n## Risks\n\nRisk list.");
    harness.setArtifacts([artifact("plan.md", 2), artifact("notes.md")]);
    harness.rerender(2);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText("Loading artifact…")).toBeNull();
    await flush();
    expect(screen.getByText("Rewritten body.")).toBeTruthy();
    expect(harness.scroller()).toBe(scroller);
    expect(heading.isConnected).toBe(true);
  });

  it("keeps the document while Refresh re-reads it", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const paragraph = screen.getByText("Body of plan.md.");
    fireEvent.click(screen.getByRole("button", { name: "Refresh artifacts" }));
    expect(paragraph.isConnected).toBe(true);
    await flush();
    expect(paragraph.isConnected).toBe(true);
    expect(harness.readMarkdownFile).toHaveBeenCalledTimes(2);
  });

  it("never moves the operator off the artifact they picked", async () => {
    const harness = setup();
    await flush();
    harness.open("plan");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
    await flush();
    expect(screen.getByText("Body of notes.md.")).toBeTruthy();
    harness.setArtifacts([artifact("plan.md", 3), artifact("notes.md")]);
    harness.rerender(2);
    await flush();
    expect(screen.getByText("Body of notes.md.")).toBeTruthy();
  });

  it("still opens an artifact that only the refreshed list contains", async () => {
    const harness = setup();
    await flush();
    harness.contents.set("/brain/walkthrough.md", "Body of walkthrough.");
    harness.setArtifacts([artifact("walkthrough.md", 2), artifact("plan.md"), artifact("notes.md")]);
    harness.open("walkthrough");
    await flush();
    expect(screen.getByText("Body of walkthrough.")).toBeTruthy();
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("Listing failed"))],
    ["reports an error", () => Promise.resolve({ artifacts: [], error: "Listing failed" })],
  ])("keeps the document and its draft when a listing %s", async (_label, fail) => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const paragraph = screen.getByText("Body of plan.md.");
    const feedback = screen.getByLabelText("General review feedback or approval note");
    fireEvent.change(feedback, { target: { value: "Half-written note" } });
    harness.listThreadArtifacts.mockImplementationOnce(fail);
    harness.rerender(2);
    await flush();
    expect(paragraph.isConnected).toBe(true);
    expect(screen.getByDisplayValue("Half-written note")).toBe(feedback);
    expect(screen.getByRole("alert").textContent).toContain("Listing failed");
  });

  it("keeps the document and says so when re-reading it fails", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const paragraph = screen.getByText("Body of plan.md.");
    harness.readMarkdownFile.mockResolvedValueOnce({ path: "/brain/plan.md", error: "File is busy" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh artifacts" }));
    await flush();
    expect(paragraph.isConnected).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("File is busy");
  });

  it("keeps drafts when the dialog closes and shares them with the rail", async () => {
    const harness = setup({ rail: true });
    await flush();
    harness.open();
    await flush();
    const dialog = screen.getByRole("dialog");
    fireEvent.change(
      dialog.querySelector(".artifact-review__footer textarea")!,
      { target: { value: "Half-written note" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Close artifact reviewer" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByDisplayValue("Half-written note")).toBeTruthy();
    harness.open();
    await flush();
    expect(screen.getAllByDisplayValue("Half-written note")).toHaveLength(2);
  });

  it("cannot send one draft twice by reopening the dialog mid-send", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    let accept!: (accepted: boolean) => void;
    harness.onAnswer.mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }));
    fireEvent.change(
      screen.getByLabelText("General review feedback or approval note"),
      { target: { value: "Add a rollback" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Close artifact reviewer" }));
    harness.open();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Sending…" }));
    expect(harness.onAnswer).toHaveBeenCalledTimes(1);
    await act(async () => accept(true));
    expect(screen.queryByDisplayValue("Add a rollback")).toBeNull();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeTruthy();
  });

  it("reports a send only on the artifact it was sent for", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    let accept!: (accepted: boolean) => void;
    harness.onAnswer.mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: /^notes\.md/ }));
    await flush();
    await act(async () => accept(true));
    expect(screen.queryByText("Approval sent to thread.")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  });

  it("keeps a comment and an open editor on their section when the file changes", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Add comment on Risks" }));
    fireEvent.change(screen.getByLabelText("Comment on Risks"), { target: { value: "Name an owner" } });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    fireEvent.click(screen.getByRole("button", { name: "Add comment on Risks" }));
    fireEvent.change(screen.getByLabelText("Comment on Risks"), { target: { value: "Second" } });

    harness.contents.set("/brain/plan.md", "# plan.md\n\nBody.\n\n## Scope\n\nNew.\n\n## Risks\n\nRisk list.");
    harness.setArtifacts([artifact("plan.md", 2), artifact("notes.md")]);
    harness.rerender(2);
    await flush();
    const risks = document.querySelector("[data-section-index='2']")!;
    expect(risks.textContent).toContain("Name an owner");
    expect(risks.contains(screen.getByLabelText("Comment on Risks"))).toBe(true);
    expect(screen.getByDisplayValue("Second")).toBeTruthy();
  });

  it("keeps the feedback field mounted while replies are briefly disabled", async () => {
    const harness = setup();
    await flush();
    harness.open();
    await flush();
    const feedback = screen.getByLabelText("General review feedback or approval note");
    harness.rerender(1, true);
    expect(feedback.isConnected).toBe(true);
    expect(screen.getByText("Replies are currently disabled for this thread.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await flush();
    expect(harness.onAnswer).not.toHaveBeenCalled();
  });

  it("does not flash a loading state over an empty list on each thread update", async () => {
    const harness = setup({ rail: true });
    harness.setArtifacts([]);
    await flush();
    harness.rerender(2);
    await flush();
    expect(screen.getByText("No artifacts yet for this thread.")).toBeTruthy();
    harness.rerender(3);
    expect(screen.getByText("No artifacts yet for this thread.")).toBeTruthy();
    await flush();
  });
});
