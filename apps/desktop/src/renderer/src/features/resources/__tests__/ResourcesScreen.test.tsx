import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ResourceCheckoutActionRequest,
  ResourceCheckoutActionResult,
  ResourceCheckoutsChangedEvent,
  ResourceCheckoutsSnapshot,
  ResourceDomain,
} from "@pwragent/shared/contracts/resource-checkouts";
import { RequestCheckoutDialog } from "../ResourceDialogs";
import { ResourcesScreen } from "../ResourcesScreen";
import { createDesktopResourceCheckoutsSource, type ResourceCheckoutsSource } from "../resource-checkouts-source";
import { buildPreviewSnapshot, createPreviewResourceCheckoutsSource } from "../preview/resource-checkouts-preview";

afterEach(() => {
  cleanup();
});

const NOW = Date.UTC(2026, 10, 21, 15, 0, 0);

function liveSource(initial: ResourceCheckoutsSnapshot) {
  let current = initial;
  const listeners = new Set<(event: ResourceCheckoutsChangedEvent) => void>();
  const perform = vi.fn(async (_request: ResourceCheckoutActionRequest): Promise<ResourceCheckoutActionResult> => ({
    outcome: "queued",
    queueEntryId: "q-new",
    position: 1,
  }));
  const source: ResourceCheckoutsSource = {
    origin: "live",
    read: vi.fn(async () => current),
    subscribe(onChanged) {
      listeners.add(onChanged);
      return () => listeners.delete(onChanged);
    },
    perform,
  };
  const publish = async (next: ResourceCheckoutsSnapshot) => {
    current = next;
    await act(async () => {
      for (const listener of listeners) listener({ revision: next.revision });
    });
  };
  return { source, perform, publish };
}

async function renderScreen(source: ResourceCheckoutsSource) {
  const onOpenThread = vi.fn();
  const view = render(<ResourcesScreen source={source} onClose={() => undefined} onOpenThread={onOpenThread} />);
  await act(async () => {});
  return { ...view, onOpenThread };
}

function row(name: string): HTMLElement {
  const title = screen.getAllByText(name).find((node) => node.classList.contains("resources-row__title"));
  if (!title) throw new Error(`no row ${name}`);
  return title.closest("li") as HTMLElement;
}

function selectRow(name: string) {
  fireEvent.click(within(row(name)).getByRole("button", { name: new RegExp(`^${name}`) }));
}

function inspector(): HTMLElement {
  return document.querySelector(".resources-inspector") as HTMLElement;
}

describe("ResourcesScreen", () => {
  it("labels preview data on the screen, and never labels a live source as preview", async () => {
    const preview = await renderScreen(createPreviewResourceCheckoutsSource({ now: () => NOW, latencyMs: 0 }));
    expect(screen.getByTestId("resources-preview-banner")).toHaveTextContent("actions are simulated");
    preview.unmount();

    await renderScreen(liveSource(buildPreviewSnapshot(NOW)).source);
    expect(screen.queryByTestId("resources-preview-banner")).toBeNull();
  });

  it("says when this profile's agents can't check out, and clears it once they can", async () => {
    const base = buildPreviewSnapshot(NOW);
    const { source, publish } = liveSource({ ...base, agentTools: "disabled" });
    await renderScreen(source);
    const notice = screen.getByTestId("resources-agent-tools-off");
    expect(notice).toHaveTextContent(`Agents on the ${base.viewer.profile} profile can't find or reserve resources.`);
    expect(notice).toHaveTextContent("Settings › Federation › Resource checkouts");

    expect(notice).toHaveTextContent("You can still request a checkout yourself.");

    await publish({ ...base, revision: base.revision + 1, agentTools: "enabled" });
    expect(screen.queryByTestId("resources-agent-tools-off")).toBeNull();
  });

  it("offers the operator's own request only when some resource allows one", async () => {
    const base = buildPreviewSnapshot(NOW);
    const blocked = {
      ...base,
      agentTools: "disabled" as const,
      resources: base.resources.map((resource) => ({
        ...resource,
        actions: {
          ...resource.actions,
          request: { allowed: false as const, reason: "not_authorized" as const, detail: "Viewers can't request." },
        },
      })),
    };
    await renderScreen(liveSource(blocked).source);
    const notice = screen.getByTestId("resources-agent-tools-off");
    expect(notice).toHaveTextContent("Settings › Federation › Resource checkouts.");
    expect(notice).not.toHaveTextContent("request a checkout yourself");
  });

  it("shows a cached busy resource behind an unreachable authority as unreachable, with its request blocked", async () => {
    await renderScreen(liveSource(buildPreviewSnapshot(Date.now())).source);
    expect(within(row("gpu-bench-02")).getByText("Authority unreachable")).toBeInTheDocument();
    selectRow("gpu-bench-02");
    const request = within(inspector()).getByTestId("resources-action-request");
    expect(request).toHaveAttribute("aria-disabled", "true");
    expect(request.getAttribute("data-tooltip")).toMatch(/can't be reached/);
  });

  it("keeps busy, unreachable, interactive and unresolved resources distinct", async () => {
    await renderScreen(liveSource(buildPreviewSnapshot(Date.now())).source);
    const conditionOf = (name: string) => row(name).querySelector("[data-condition]")?.getAttribute("data-condition");
    expect(conditionOf("studio-m4 quiet benchmark window")).toBe("busy");
    expect(conditionOf("gpu-bench-02")).toBe("unreachable");
    expect(conditionOf("win-lab-07")).toBe("waiting_interactive");
    expect(conditionOf("lin-ci-box")).toBe("ownership_unresolved");
    expect(conditionOf("mac-lab-03")).toBe("recovery_required");
  });

  it("explains unresolved ownership and resolves it through a confirmation dialog", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const { source, perform } = liveSource(base);
    perform.mockResolvedValueOnce({ outcome: "accepted", message: "Ownership resolved." });
    await renderScreen(source);
    selectRow("lin-ci-box");
    const unresolved = base.resources.find((resource) => resource.displayName === "lin-ci-box")!;
    const resolution = unresolved.ownershipConflict!.resolution!;
    const note = within(inspector()).getByRole("note");
    expect(note).toHaveTextContent(unresolved.ownershipConflict!.reason);
    expect(within(note).getByTestId("resources-callout-next-step")).toHaveTextContent(unresolved.ownershipConflict!.remedy);
    expect(within(inspector()).queryByTestId("resources-action-request")).toBeNull();

    fireEvent.click(within(note).getByTestId("resources-action-resolve"));
    const dialog = screen.getByRole("dialog", { name: `Resolve ownership of ${unresolved.displayName}?` });
    expect(dialog).toHaveTextContent(resolution.consequence);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: resolution.label }));
    });
    expect(perform).toHaveBeenCalledTimes(1);
    expect(perform.mock.calls[0]![0]).toMatchObject({
      kind: "resolve_ownership",
      resourceId: unresolved.resourceId,
      resolution: resolution.kind,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("checks the canonical identity as it is typed, by the authority's rule", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const { source, perform } = liveSource(base);
    await renderScreen(source);
    fireEvent.click(screen.getByRole("button", { name: "Register Resource" }));
    const dialog = screen.getByRole("dialog", { name: "Register resource" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Bench scope" } });
    const key = within(dialog).getByRole("textbox", { name: "Canonical identity" });
    const save = within(dialog).getByRole("button", { name: "Save draft" });

    fireEvent.change(key, { target: { value: "machine:abc:cpu" } });
    expect(key).toHaveAttribute("aria-invalid", "true");
    expect(key).toHaveAccessibleDescription(/reserved/);
    expect(save).toBeDisabled();

    fireEvent.change(key, { target: { value: "Bench Scope" } });
    expect(key).toHaveAccessibleDescription(/lowercase scheme/);
    expect(save).toBeDisabled();

    fireEvent.change(key, { target: { value: (key as HTMLInputElement).placeholder } });
    expect(key).not.toHaveAttribute("aria-invalid");
    expect(save).toBeEnabled();
    await act(async () => {
      fireEvent.click(save);
    });
    expect(perform.mock.calls[0]![0]).toMatchObject({
      kind: "register_definition",
      draft: { canonicalKey: (key as HTMLInputElement).placeholder },
    });
  });

  it("does not show a request as queued until the authority's snapshot says so", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const { source, perform, publish } = liveSource(base);
    await renderScreen(source);
    selectRow("win-lab-07");
    fireEvent.click(within(inspector()).getByTestId("resources-action-request"));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What the checkout is for"), { target: { value: "Retry headed suite" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Join queue" }));
    });
    expect(perform).toHaveBeenCalledTimes(1);
    const request = perform.mock.calls[0]![0];
    expect(request).toMatchObject({ kind: "request", resourceId: "res-win", purpose: "Retry headed suite" });
    expect(request.idempotencyKey).toMatch(/^rco-/);
    // The authority said "queued", but no snapshot shows it yet.
    expect(within(row("win-lab-07")).getByLabelText("1 waiting")).toBeInTheDocument();

    await publish({
      ...base,
      revision: base.revision + 1,
      resources: base.resources.map((resource) => resource.resourceId === "res-win"
        ? {
          ...resource,
          queue: [
            ...resource.queue,
            { queueEntryId: "q-new", position: 2, requester: { kind: "operator", label: "You" }, purpose: "Retry headed suite", requestedAt: Date.now(), eligibility: { eligible: true }, viewerOwns: true },
          ],
          actions: { ...resource.actions, cancel_request: { allowed: true } },
        }
        : resource),
    });
    expect(within(row("win-lab-07")).getByLabelText("2 waiting")).toBeInTheDocument();
    expect(within(inspector()).getByTestId("resources-action-cancel_request")).toBeInTheDocument();
  });

  it("keeps the newer snapshot when an older read lands late", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const reads: Array<(snapshot: ResourceCheckoutsSnapshot) => void> = [];
    let emit: ((event: ResourceCheckoutsChangedEvent) => void) | undefined;
    const source: ResourceCheckoutsSource = {
      origin: "live",
      read: () => new Promise((resolve) => reads.push(resolve)),
      subscribe(onChanged) {
        emit = onChanged;
        return () => undefined;
      },
      perform: vi.fn(),
    };
    render(<ResourcesScreen source={source} onOpenThread={() => undefined} />);
    await act(async () => emit!({ revision: 3 }));
    expect(reads).toHaveLength(2);
    const renamed = (revision: number, name: string): ResourceCheckoutsSnapshot => ({
      ...base,
      revision,
      resources: base.resources.map((resource) => resource.resourceId === "res-serial" ? { ...resource, displayName: name } : resource),
    });
    await act(async () => reads[1]!(renamed(3, "bench rig rev 3")));
    await act(async () => reads[0]!(renamed(2, "bench rig rev 2")));
    expect(screen.getAllByText("bench rig rev 3").length).toBeGreaterThan(0);
    expect(screen.queryByText("bench rig rev 2")).toBeNull();
  });

  it("resends the same idempotency key when Extend is retried after an unknown outcome", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const held: ResourceCheckoutsSnapshot = {
      ...base,
      resources: base.resources.map((resource) => resource.resourceId === "res-serial"
        ? {
          ...resource,
          condition: "busy",
          allocations: [{ allocationId: "alloc-held", state: "granted", holder: { kind: "operator", label: "You" }, taskLabel: "Flash", executorLabel: "atlas-mini · default", grantedAt: NOW, deadlineAt: NOW + 30 * 60_000, renewalsUsed: 0, renewalsAllowed: 1, generation: 4, authorityEpoch: 2, lastKnown: false, viewerOwns: true }],
          actions: { ...resource.actions, extend: { allowed: true }, release: { allowed: true } },
        }
        : resource),
    };
    const { source, perform } = liveSource(held);
    perform
      .mockResolvedValueOnce({ outcome: "unknown", message: "The broker did not answer." })
      .mockResolvedValueOnce({ outcome: "accepted", message: "Extended." })
      .mockResolvedValueOnce({ outcome: "accepted", message: "Extended." });
    await renderScreen(source);
    selectRow("bench serial rig");
    const extend = async () => {
      await act(async () => {
        fireEvent.click(within(inspector()).getByTestId("resources-action-extend"));
      });
    };
    await extend();
    await extend();
    await extend();
    const keys = perform.mock.calls.map(([request]) => request.idempotencyKey);
    expect(perform.mock.calls[0]![0]).toMatchObject({ kind: "extend", allocationId: "alloc-held", generation: 4 });
    // The retry after "unknown" cannot apply twice; a new extend after a
    // definite answer is a new intent.
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("moves the inspector off a resource the scope hides", async () => {
    await renderScreen(createPreviewResourceCheckoutsSource({ latencyMs: 0 }));
    selectRow("win-lab-07");
    expect(within(inspector()).getAllByText("win-lab-07").length).toBeGreaterThan(0);
    const thisMachine = screen.getAllByRole("button", { name: "This machine" })
      .find((button) => button.hasAttribute("aria-pressed"));
    await act(async () => {
      fireEvent.click(thisMachine!);
    });
    expect(within(inspector()).queryByText("win-lab-07")).toBeNull();
    expect(row("studio-m4 compute")).toBeInTheDocument();
  });

  it("reports a dialog's failure in the dialog only", async () => {
    const base = buildPreviewSnapshot(Date.now());
    const { source, perform } = liveSource(base);
    perform.mockResolvedValueOnce({ outcome: "rejected", reason: "not_authorized", message: "Not allowed for this profile." });
    await renderScreen(source);
    selectRow("win-lab-07");
    fireEvent.click(within(inspector()).getByTestId("resources-action-request"));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What the checkout is for"), { target: { value: "Retry headed suite" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Join queue" }));
    });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Not allowed for this profile.");
    expect(document.querySelector(".resources-notice")).toBeNull();
  });

  it("blocks administrative release until fencing is verified and an audit note is written", async () => {
    await renderScreen(createPreviewResourceCheckoutsSource({ latencyMs: 0 }));
    selectRow("mac-lab-03");
    fireEvent.click(within(inspector()).getByTestId("resources-action-recover"));
    const dialog = screen.getByRole("dialog");
    const admin = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Administrative release" });
    expect(admin()).toHaveAttribute("aria-disabled", "true");
    expect(admin().getAttribute("data-tooltip")).toMatch(/verified fencing/);

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Fence old workload" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {});
    expect(admin()).toHaveAttribute("aria-disabled", "true");
    expect(admin().getAttribute("data-tooltip")).toMatch(/audit note/);

    fireEvent.change(within(screen.getByRole("dialog")).getByPlaceholderText("Why the owner can't complete its own cleanup"), {
      target: { value: "Executor fenced; owner thread is archived." },
    });
    expect(admin()).not.toHaveAttribute("aria-disabled");
  });

  it("replays an unknown recovery intent but uses a fresh key after a confirmed rejection", async () => {
    const { source, perform } = liveSource(buildPreviewSnapshot(Date.now()));
    perform.mockResolvedValueOnce({ outcome: "unknown", message: "Response lost" });
    perform.mockResolvedValueOnce({ outcome: "rejected", reason: "fencing_required", message: "Still running" });
    perform.mockResolvedValueOnce({ outcome: "accepted" });
    await renderScreen(source);
    selectRow("mac-lab-03");
    fireEvent.click(within(inspector()).getByTestId("resources-action-recover"));
    for (let attempt = 0; attempt < 3; attempt++) {
      await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Fence old workload" })));
    }
    const [first, second, third] = perform.mock.calls.map(([request]) => request);
    expect(second).toEqual(first);
    expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("recovers the selected allocation and never retargets its dialog after release", async () => {
    const base = buildPreviewSnapshot(NOW);
    const resource = base.resources.find(({ displayName }) => displayName === "mac-lab-03")!;
    const first = { ...resource.recovery!, allocationId: "missing", generation: 1, actions: {} };
    const second = { ...resource.recovery!, allocationId: "selected", generation: 2, actions: { fence: { allowed: true as const } } };
    const failed: ResourceDomain = {
      ...resource,
      recovery: first, recoveries: [first, second], actions: {},
      allocations: [
        { ...resource.allocations[0], allocationId: first.allocationId, generation: first.generation, taskLabel: "Missing process group" },
        { ...resource.allocations[0], allocationId: second.allocationId, generation: second.generation, taskLabel: "Finished shard" },
      ],
    };
    const snapshot = (revision: number, replacement: ResourceDomain) => ({
      ...base, revision, resources: base.resources.map((candidate) => candidate === resource ? replacement : candidate),
    });
    const { source, perform, publish } = liveSource(snapshot(base.revision, failed));
    await renderScreen(source);
    selectRow(resource.displayName);
    expect(within(inspector()).queryByRole("button", { name: "Recover Missing process group" })).toBeNull();
    fireEvent.click(within(inspector()).getByRole("button", { name: "Recover Finished shard" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Fence old workload" }));
    });
    expect(perform).toHaveBeenCalledWith(expect.objectContaining({
      kind: "fence", allocationId: second.allocationId, generation: second.generation,
    }));
    await publish(snapshot(base.revision + 1, { ...failed, recoveries: [first], allocations: failed.allocations.slice(0, 1) }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("This allocation no longer needs recovery.")).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Fence old workload" })).toBeNull();
  });

  it.each([1, 2, 5])("sends the selected number of counted units (%i) with a waiter present", async (units) => {
    const resource = buildPreviewSnapshot(NOW).resources[0];
    const submit = vi.fn(async (_request: ResourceCheckoutActionRequest): Promise<ResourceCheckoutActionResult> => ({ outcome: "accepted" }));
    const queue = buildPreviewSnapshot(NOW).resources.flatMap((entry) => entry.queue).slice(0, 1);
    expect(queue).toHaveLength(1);
    render(<RequestCheckoutDialog resource={{ ...resource, queue, sharing: { mode: "counted", capacity: 5, inUse: 3, unitLabel: "slots" } }}
      action={{ kind: "request", label: "Request checkout", gate: { allowed: true }, emphasis: "primary" }} now={NOW} submit={submit} onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("radio", { name: "Choose slots" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "CPU slots" }), { target: { value: String(units) } });
    fireEvent.change(screen.getByPlaceholderText("What the checkout is for"), { target: { value: "Partial grant" } });
    expect(screen.getByText("1 currently waiting.", { exact: false })).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: units > 2 ? "Join queue" : "Request checkout" })));
    expect(submit.mock.calls[0][0]).toMatchObject({ kind: "request", units });
  });

  it("lets a full machine request follow the authority's capacity", async () => {
    const resource = buildPreviewSnapshot(NOW).resources[0];
    const submit = vi.fn(async (_request: ResourceCheckoutActionRequest): Promise<ResourceCheckoutActionResult> => ({ outcome: "accepted" }));
    render(<RequestCheckoutDialog resource={resource}
      action={{ kind: "request", label: "Request checkout", gate: { allowed: true }, emphasis: "primary" }}
      now={NOW} submit={submit} onClose={() => undefined} />);
    expect(screen.getByRole("radio", { name: "All CPU slots", checked: true })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("What the checkout is for"), { target: { value: "Full test suite" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Join queue" })));
    expect(submit.mock.calls[0][0]).not.toHaveProperty("units");
  });

  it("opens the holder's thread from the inspector", async () => {
    const { onOpenThread } = await renderScreen(liveSource(buildPreviewSnapshot(Date.now())).source);
    selectRow("win-lab-07");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Open thread Verify installer shutdown on Windows" }));
    expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr-win" }));
  });

  // Rule: every holder and every waiter is a thread chip with its own title,
  // and clicking one opens exactly the thread it names, owner included.
  it("names each holder and waiter by a thread chip that opens that thread", async () => {
    const snapshot = buildPreviewSnapshot(Date.now());
    const { onOpenThread } = await renderScreen(liveSource(snapshot).source);
    for (const resource of snapshot.resources) {
      const threads = [
        ...resource.allocations.map((allocation) => allocation.holder),
        ...resource.queue.map((entry) => entry.requester),
      ].flatMap((holder) => holder.kind === "thread" ? [holder.thread] : []);
      if (threads.length === 0) continue;
      selectRow(resource.displayName);
      for (const thread of threads) {
        onOpenThread.mockClear();
        const [chip] = within(inspector()).getAllByRole("button", { name: `Open thread ${thread.title}` });
        fireEvent.click(chip!);
        expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(thread);
      }
    }
  });
});

describe("createDesktopResourceCheckoutsSource", () => {
  it("returns no source unless the main process serves all three calls", () => {
    expect(createDesktopResourceCheckoutsSource(undefined)).toBeNull();
    expect(createDesktopResourceCheckoutsSource({ readResourceCheckouts: async () => buildPreviewSnapshot(NOW) })).toBeNull();
    const source = createDesktopResourceCheckoutsSource({
      readResourceCheckouts: async () => buildPreviewSnapshot(NOW),
      onResourceCheckoutsChanged: () => () => undefined,
      performResourceCheckoutAction: async () => ({ outcome: "accepted" }),
    });
    expect(source?.origin).toBe("live");
  });
});

describe("ResourcesScreen focus", () => {
  it.each([false, true])("scrolls once on first appearance only if the focus is still selected (moved away: %s)", async (moveAway) => {
    const base = buildPreviewSnapshot(NOW);
    const focus = { resourceId: "res-gpu", nonce: 1 };
    const { source, publish } = liveSource({ ...base, resources: base.resources.filter((r) => r.resourceId !== focus.resourceId) });
    const scrolled: Array<string | undefined> = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.dataset.resourceId); };
    try {
      render(<ResourcesScreen source={source} focus={focus} onOpenThread={() => undefined} />);
      await act(async () => {});
      if (moveAway) selectRow("bench serial rig");
      await publish({ ...base, revision: base.revision + 1 });
      await publish({ ...base, revision: base.revision + 2 });
      expect(scrolled).toEqual(moveAway ? [] : [focus.resourceId]);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("names a missing resource instead of showing an unrelated checkout", async () => {
    const { source } = liveSource(buildPreviewSnapshot(NOW));
    render(<ResourcesScreen source={source} focus={{ resourceId: "retired-bench", nonce: 1 }} onOpenThread={() => undefined} />);
    expect(await screen.findByText("retired-bench")).toBeVisible();
    selectRow("bench serial rig");
    expect(within(inspector()).getByRole("heading", { name: "bench serial rig" })).toBeVisible();
  });

  it("selects a focused resource, clearing a search that hid it, and again on each new request", async () => {
    const { source } = liveSource(buildPreviewSnapshot(NOW));
    const view = render(<ResourcesScreen source={source} onOpenThread={() => undefined} />);
    await act(async () => {});
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter by name, kind or identity" }), { target: { value: "serial" } });
    expect(screen.queryByText("gpu-bench-02", { selector: ".resources-row__title" })).not.toBeInTheDocument();

    view.rerender(<ResourcesScreen source={source} focus={{ resourceId: "res-gpu", nonce: 1 }} onOpenThread={() => undefined} />);
    await act(async () => {});
    expect(screen.getByRole("searchbox", { name: "Filter by name, kind or identity" })).toHaveValue("");
    expect(within(inspector()).getByRole("heading", { name: "gpu-bench-02" })).toBeInTheDocument();

    // The operator moves on; the same request does not pull them back.
    selectRow("bench serial rig");
    view.rerender(<ResourcesScreen source={source} focus={{ resourceId: "res-gpu", nonce: 1 }} onOpenThread={() => undefined} />);
    await act(async () => {});
    expect(within(inspector()).getByRole("heading", { name: "bench serial rig" })).toBeInTheDocument();

    // Asking again from a thread does.
    view.rerender(<ResourcesScreen source={source} focus={{ resourceId: "res-gpu", nonce: 2 }} onOpenThread={() => undefined} />);
    await act(async () => {});
    expect(within(inspector()).getByRole("heading", { name: "gpu-bench-02" })).toBeInTheDocument();
  });

  it("explains why each queued request has not started on a first-in, first-out resource", async () => {
    const base = buildPreviewSnapshot(NOW);
    const snapshot: ResourceCheckoutsSnapshot = {
      ...base,
      resources: base.resources.map((resource) => resource.resourceId !== "res-compute" ? resource : {
        ...resource,
        policy: { ...resource.policy, queueOrder: "fifo" },
        queue: [...resource.queue, {
          queueEntryId: "q-small", position: 2, requester: { kind: "operator", label: "You" }, purpose: "Lint",
          requestedAt: NOW - 60_000, units: 1, eligibility: { eligible: true }, viewerOwns: true,
        }],
      }),
    };
    await renderScreen(liveSource(snapshot).source);
    selectRow("studio-m4 compute");
    const holds = within(inspector()).getAllByTestId("resources-queue-hold").map((node) => node.textContent);
    expect(holds).toEqual([
      "Needs 2 CPU slots, 1 free. Starts when 1 more frees up.",
      "Would fit now (1 of 1 free), but waits for #1: first in, first out.Fits now",
    ]);
    expect(within(inspector()).getByTestId("resources-queue-order")).toHaveTextContent("First in, first out");
  });

  it("names a counted resource's default backfill queue and why a request that fits still waits there", async () => {
    const base = buildPreviewSnapshot(NOW);
    const snapshot: ResourceCheckoutsSnapshot = {
      ...base,
      resources: base.resources.map((resource) => resource.resourceId !== "res-compute" ? resource : {
        ...resource,
        // No queue order set: a counted resource backfills.
        policy: { ...resource.policy, queueOrder: undefined },
        // Plain grants, which return their slots at a deadline; the preview's
        // managed jobs would stop backfill altogether. The first was granted
        // this minute, as a backfilled request is. The screen reads the real clock.
        allocations: resource.allocations.map((allocation, index) => ({
          ...allocation, state: "granted" as const, ...(index === 0 ? { grantedAt: Date.now() } : {}),
        })),
        queue: [...resource.queue, {
          queueEntryId: "q-small", position: 2, requester: { kind: "operator", label: "You" }, purpose: "Lint",
          requestedAt: NOW - 60_000, units: 1, eligibility: { eligible: true }, viewerOwns: true,
        }],
      }),
    };
    await renderScreen(liveSource(snapshot).source);
    selectRow("studio-m4 compute");
    expect(within(inspector()).getByTestId("resources-queue-order")).toHaveTextContent("Backfill");
    // Nothing in the inspector may still claim strict first in, first out.
    expect(inspector().textContent).not.toMatch(/First in, first out|Later requests wait behind it/);
    expect(inspector().textContent).toMatch(/Requests that fit can backfill if they delay #1 by no more than its remaining wait, never past the time #1 has waited as long as its own hold\./);
    expect(inspector().textContent).toMatch(/granted just now/);
    expect(inspector().textContent).not.toMatch(/now ago/);
    expect(within(inspector()).getAllByTestId("resources-queue-hold")[1]).toHaveTextContent(
      "Fits now (1 of 1 free), but would hold #1 back too long. It starts early only if it delays #1 by no more than #1 already has left to wait, and never past the time #1 has waited as long as its own hold.",
    );
  });

  it("tells every waiter a managed job's cleanup holds the queue while it is in recovery", async () => {
    const base = buildPreviewSnapshot(NOW);
    const snapshot: ResourceCheckoutsSnapshot = {
      ...base,
      resources: base.resources.map((resource) => resource.resourceId !== "res-compute" ? resource : {
        ...resource,
        allocations: resource.allocations.map((allocation, index) => index === 0 ? { ...allocation, state: "recovery_required" } : allocation),
        queue: [...resource.queue, {
          queueEntryId: "q-small", position: 2, requester: { kind: "operator", label: "You" }, purpose: "Lint",
          requestedAt: NOW - 60_000, units: 1, eligibility: { eligible: true }, viewerOwns: true,
        }],
      }),
    };
    await renderScreen(liveSource(snapshot).source);
    selectRow("studio-m4 compute");
    const holds = within(inspector()).getAllByTestId("resources-queue-hold").map((node) => node.textContent);
    expect(holds).toEqual([
      "A managed job outlived its hold. Nothing starts until an operator verifies its cleanup.",
      "A managed job outlived its hold. Nothing starts until an operator verifies its cleanup.",
    ]);
  });
});

/**
 * Rule: this machine's busy CPUs change without a revision, so the screen
 * reads the snapshot again on each 30-second tick and takes a same-revision
 * snapshot observed later. Reading only on a revision froze the busy line
 * while what was held stayed the same, the very case it exists to show.
 */
describe("ResourcesScreen busy CPUs", () => {
  it("updates the busy readout on the next tick without a revision", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date", "performance"] });
    vi.setSystemTime(NOW);
    try {
      const bucket = (at: number) => Math.floor(at / 30_000) * 30_000;
      const withBusy = (observedAt: number, busy: { startAt: number; busyCpus: number }[]): ResourceCheckoutsSnapshot => {
        const base = buildPreviewSnapshot(observedAt);
        return {
          ...base,
          resources: base.resources.map((resource) => resource.resourceId !== "res-compute" ? resource : {
            ...resource,
            usage: { observedSince: NOW - 10 * 60_000, points: [{ at: NOW - 10 * 60_000, held: 3, waiting: 0 }], busy },
          }),
        };
      };
      const first = withBusy(NOW, [{ startAt: bucket(NOW), busyCpus: 1.5 }]);
      const { source } = liveSource(first);
      await renderScreen(source);
      selectRow("studio-m4 compute");
      expect(within(inspector()).getByTestId("resources-usage-readout")).toHaveTextContent("1.5 busy");

      // Thirty seconds on: same revision, a new bucket at 3.5 busy CPUs.
      const later = withBusy(NOW + 30_000, [
        { startAt: bucket(NOW), busyCpus: 1.5 }, { startAt: bucket(NOW + 30_000), busyCpus: 3.5 },
      ]);
      expect(later.revision).toBe(first.revision);
      (source.read as ReturnType<typeof vi.fn>).mockResolvedValue(later);
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {});
      expect(within(inspector()).getByTestId("resources-usage-readout")).toHaveTextContent("3.5 busy");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readResourcesHashFocus", () => {
  it("reads the resource from the window hash and nothing else", async () => {
    const { readResourcesHashFocus } = await import("../ResourcesWindow");
    expect(readResourcesHashFocus("#resources")).toBeUndefined();
    expect(readResourcesHashFocus("#resources-preview")).toBeUndefined();
    expect(readResourcesHashFocus(`#resources/${encodeURIComponent("machine:mach_1:cpu")}`)).toEqual({ resourceId: "machine:mach_1:cpu", nonce: 0 });
    expect(readResourcesHashFocus("#resources/%E0%A4%A")).toBeUndefined();
    expect(readResourcesHashFocus(`#resources/${"x".repeat(513)}`)).toBeUndefined();
  });
});
