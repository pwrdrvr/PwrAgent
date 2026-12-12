import "./foreground-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  THREAD_DEPENDENCY_MERGE_BUILD_WAITING_REASON,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { DesktopApi } from "../../../lib/desktop-api";
import { StarMapScreen } from "../StarMapScreen";

/**
 * Shift-drag selects; a plain drag still pans. Both are click-drag on
 * empty space, so the modifier is what keeps them apart.
 */

/** What the map learns about itself once federation health lands. */
const LOCAL_HEALTH = {
  enabled: false,
  role: "client" as const,
  status: "disabled" as const,
  instanceId: "pwr_local",
  localCelestialIcon: "sun" as const,
  localLabel: "Harold-MBP-M5-Max",
  localProfileName: "default",
  peers: [],
};

function buildDesktopApi(): DesktopApi {
  return {
    readFederationHealth: vi.fn(async () => ({ health: LOCAL_HEALTH })),
    onAgentEvent: vi.fn(() => () => undefined),
    readStarMapArrangement: vi.fn(async () => ({ entries: [] })),
    setStarMapCardPosition: vi.fn(async () => undefined),
  } as unknown as DesktopApi;
}

/**
 * A bridge whose per-thread mutations resolve, so a menu action can be
 * followed all the way to what it asked the main process to do.
 */
function buildMutatingDesktopApi(overrides?: Partial<DesktopApi>): DesktopApi {
  return {
    ...buildDesktopApi(),
    archiveThread: vi.fn(async (request: { threadId: string }) => ({
      backend: "codex" as const,
      threadId: request.threadId,
    })),
    markThreadSeen: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as DesktopApi;
}

const ATTACHED_PR: PrSummary = {
  provider: "github.com",
  org: "acme",
  repo: "orbit",
  number: 12,
  title: "Change 12",
  url: "https://github.com/acme/orbit/pull/12",
  baseRefName: "main",
  state: "passing",
  checkState: "passing",
  lifecycleState: "open",
  reviewState: "ready_for_review",
  mergeState: "mergeable",
  allowedMergeMethods: ["squash"],
};

function thread(
  id: string,
  prs?: PrSummary[],
  patch?: Partial<NavigationThreadSummary>,
): NavigationThreadSummary {
  return {
    id,
    ...(prs ? { prs } : {}),
    ...patch,
    title: `Thread ${id}`,
    titleSource: "generated",
    linkedDirectories: [],
    source: "codex",
    inbox: { inInbox: true, reason: "updated-since-seen" },
    updatedAt: 100,
  } as unknown as NavigationThreadSummary;
}

function renderMap(
  count: number,
  overrides?: {
    desktopApi?: DesktopApi;
    onRefreshLocalThreads?: () => Promise<void>;
    /** Attached to the first thread. */
    prs?: PrSummary[];
    /** Merged into the first thread. */
    firstThread?: Partial<NavigationThreadSummary>;
    prAutoFixAvailable?: boolean;
  },
) {
  const desktopApi = overrides?.desktopApi ?? buildDesktopApi();
  const screenFor = (threadCount: number) => (
    <StarMapScreen
      desktopApi={desktopApi}
      localThreads={Array.from({ length: threadCount }, (_, index) =>
        index === 0 ? thread("t0", overrides?.prs, overrides?.firstThread) : thread(`t${index}`),
      )}
      sessionKeys={{}}
      localInstanceLabel="Mac-Mini-M4"
      onOpenLocalThread={() => undefined}
      onFocusLocalInstance={() => undefined}
      onRefreshLocalThreads={overrides?.onRefreshLocalThreads}
      prAutoFixAvailable={overrides?.prAutoFixAvailable}
    />
  );
  const result = render(screenFor(count));
  return {
    ...result,
    /** Re-render with a different thread count, as a filter change would. */
    showThreads: (next: number) => result.rerender(screenFor(next)),
  };
}

/**
 * Wait for the cards to carry their owning instance's DURABLE id.
 *
 * `ready()` only proves the instance body rendered; the local cloud is
 * keyed "local" until `readFederationHealth` resolves, and then remounts
 * under the durable id. Anything taken from the cloud before that — a
 * selection's keys, a card's DOM node — names a cloud about to disappear.
 * Nothing retries it, so the assertion that follows measures a race. This
 * is a precondition, not a timeout — a slower machine widens the window,
 * which is why CI hit it and this laptop rarely did.
 */
async function durableCardKeys() {
  await waitFor(() => {
    const keys = shells().map((shell) => shell.dataset.cardKey ?? "");
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key.startsWith("pwr_local::"))).toBe(true);
  });
}

/**
 * The first thread card's chip for `ATTACHED_PR`, taken from the durable
 * cloud. A chip taken earlier is detached when the cloud remounts, and
 * never shows the watches or opens the card that arrive afterwards.
 */
async function attachedPrChip(): Promise<HTMLElement> {
  await durableCardKeys();
  return await waitFor(() => {
    const element = document.querySelector<HTMLElement>(`[data-pr-url="${ATTACHED_PR.url}"]`);
    if (!element) throw new Error("no PR chip");
    return element;
  });
}

/** Sweep the whole cloud, so every card lands in the selection. */
async function sweepEverything(modifier: "shiftKey" | "metaKey" = "shiftKey") {
  await durableCardKeys();
  fireEvent.pointerDown(viewport(), {
    button: 0,
    [modifier]: true,
    clientX: -4000,
    clientY: -4000,
  });
  fireEvent.pointerMove(window, { clientX: 4000, clientY: 4000 });
  fireEvent.pointerUp(window, { clientX: 4000, clientY: 4000 });
}

function selectedShells(): HTMLElement[] {
  return shells().filter((shell) => shell.className.includes("--selected"));
}

function viewport(): HTMLElement {
  const element = document.querySelector(".star-map__viewport");
  if (!(element instanceof HTMLElement)) throw new Error("no viewport");
  return element;
}

/**
 * THREAD card shells, in render order.
 *
 * Keyed on `[data-thread-key]` rather than the `.star-map-card-shell` class,
 * because that class is shared with non-thread cards on the map (the
 * instance load card). Every assertion here indexes into this list, so a
 * fixture that happened to open a load card would silently shift them all
 * and fail looking like a selection bug.
 */
function shells(): HTMLElement[] {
  return [...document.querySelectorAll(".star-map-card-shell[data-thread-key]")]
    .filter((node): node is HTMLElement => node instanceof HTMLElement);
}

/** Thread ids a mocked per-thread mutation was actually asked about. */
function requestedThreadIds(request: unknown): string[] {
  const mocked = request as {
    mock?: { calls: [{ threadId: string }][] };
  };
  if (!mocked?.mock) throw new Error("request is not a mock");
  return mocked.mock.calls.map(([input]) => input.threadId).sort();
}

function openCardMenu(threadId: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `Actions for Thread ${threadId}` }),
  );
}

async function ready() {
  await waitFor(() => {
    expect(
      screen.getByRole("button", { name: /Open this instance/ }),
    ).toBeTruthy();
  });
}

describe("star map marquee selection", () => {
  afterEach(() => {
    window.localStorage.removeItem("pwragent.starMap.viewPreferences");
    window.localStorage.removeItem("pwragent.starMap.filterSelection");
  });

  it("selects the cards a shift-drag sweeps over", async () => {
    renderMap(4);
    await ready();
    expect(document.querySelector(".star-map-card-shell--selected")).toBeNull();

    // A sweep large enough to cover the whole cloud.
    await sweepEverything();

    await waitFor(() => {
      expect(
        document.querySelectorAll(".star-map-card-shell--selected").length,
      ).toBeGreaterThan(1);
    });
  });

  it("shows the marquee while the sweep is live and drops it after", async () => {
    renderMap(3);
    await ready();

    fireEvent.pointerDown(viewport(), {
      button: 0,
      shiftKey: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(window, { clientX: 400, clientY: 350 });
    await waitFor(() => {
      expect(document.querySelector(".star-map__marquee")).not.toBeNull();
    });

    fireEvent.pointerUp(window, { clientX: 400, clientY: 350 });
    await waitFor(() => {
      expect(document.querySelector(".star-map__marquee")).toBeNull();
    });
  });

  it("leaves a plain drag panning rather than selecting", async () => {
    renderMap(3);
    await ready();

    fireEvent.pointerDown(viewport(), { button: 0, clientX: -4000, clientY: -4000 });
    fireEvent.pointerMove(window, { clientX: 4000, clientY: 4000 });
    fireEvent.pointerUp(window, { clientX: 4000, clientY: 4000 });

    expect(document.querySelector(".star-map__marquee")).toBeNull();
    expect(document.querySelector(".star-map-card-shell--selected")).toBeNull();
  });

  it("carries the rest of the selection when one selected card is dragged", async () => {
    renderMap(4);
    await ready();

    await sweepEverything();

    await waitFor(() => {
      expect(
        document.querySelectorAll(".star-map-card-shell--selected").length,
      ).toBeGreaterThan(1);
    });

    const selected = shells().filter((shell) =>
      shell.className.includes("--selected"),
    );
    const dragged = selected[0];
    const passenger = selected[1];
    const passengerLeftBefore = Number.parseFloat(passenger.style.left);

    fireEvent.pointerDown(dragged, { button: 0, clientX: 500, clientY: 400 });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 560, clientY: 400 });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });

    // The passenger travels with the card under the pointer; without the
    // group hand-off it would sit still while its neighbour moved.
    await waitFor(() => {
      expect(Number.parseFloat(passenger.style.left)).not.toBe(
        passengerLeftBefore,
      );
    });
    fireEvent.pointerUp(window, { clientX: 560, clientY: 400 });
  });
});

describe("star map selection is amendable", () => {
  afterEach(() => {
    window.localStorage.removeItem("pwragent.starMap.viewPreferences");
    window.localStorage.removeItem("pwragent.starMap.filterSelection");
  });

  it("reports how many cards are selected", async () => {
    renderMap(4);
    await ready();
    expect(screen.queryByText(/cards selected/)).toBeNull();

    await sweepEverything();
    await waitFor(() => {
      expect(screen.getByText(/\d+ cards selected/)).toBeTruthy();
    });
    expect(screen.getByText(`${selectedShells().length} cards selected`)).toBeTruthy();
  });

  it("clears the selection on a click on empty canvas", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));

    // Press and release in the same spot: a click, not an abandoned pan.
    fireEvent.pointerDown(viewport(), { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerUp(window, { clientX: 300, clientY: 300 });

    await waitFor(() => expect(selectedShells()).toHaveLength(0));
  });

  it("keeps the selection when a pan is released somewhere else", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));
    const before = selectedShells().length;

    fireEvent.pointerDown(viewport(), { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 460, clientY: 380 });
    fireEvent.pointerUp(window, { clientX: 460, clientY: 380 });

    expect(selectedShells()).toHaveLength(before);
  });

  it("drops the selection on Escape, and a second press is a no-op", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));

    const layer = document.querySelector(".star-map");
    if (!(layer instanceof HTMLElement)) throw new Error("no layer");
    fireEvent.keyDown(layer, { key: "Escape" });

    await waitFor(() => expect(selectedShells()).toHaveLength(0));

    // Nothing left to unwind. The map lives in its own OS window, so a
    // bare Escape deliberately does nothing — closing is the OS chrome's
    // job, and the map must survive the reflexive dismiss tap.
    fireEvent.keyDown(layer, { key: "Escape" });
    expect(document.querySelector(".star-map")).not.toBeNull();
    expect(selectedShells()).toHaveLength(0);
  });

  it("takes a card back out of the selection on a modifier-click", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));
    const before = selectedShells().length;

    fireEvent.pointerDown(selectedShells()[0], {
      button: 0,
      shiftKey: true,
      clientX: 500,
      clientY: 400,
    });

    await waitFor(() => expect(selectedShells()).toHaveLength(before - 1));
  });

  it("extends the selection on a Cmd-sweep and replaces it on a Shift-sweep", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));
    const before = selectedShells().length;

    // A sweep over empty space. In add mode it takes nothing away...
    fireEvent.pointerDown(viewport(), {
      button: 0,
      metaKey: true,
      clientX: 6000,
      clientY: 6000,
    });
    fireEvent.pointerMove(window, { clientX: 6200, clientY: 6200 });
    fireEvent.pointerUp(window, { clientX: 6200, clientY: 6200 });
    expect(selectedShells()).toHaveLength(before);

    // ...while the same sweep in replace mode starts a fresh, empty one.
    fireEvent.pointerDown(viewport(), {
      button: 0,
      shiftKey: true,
      clientX: 6000,
      clientY: 6000,
    });
    fireEvent.pointerMove(window, { clientX: 6200, clientY: 6200 });
    fireEvent.pointerUp(window, { clientX: 6200, clientY: 6200 });
    await waitFor(() => expect(selectedShells()).toHaveLength(0));
  });

  it("remembers cards that left the map but does not move them", async () => {
    const desktopApi = buildDesktopApi();
    const { showThreads } = renderMap(4, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBe(4));

    // Two cards leave — a filter change, or the instance that owns them
    // dropping for a moment.
    showThreads(2);
    await waitFor(() => expect(shells()).toHaveLength(2));
    // Still remembered: an instance that flaps must not silently cost the
    // operator every card it owns.
    expect(screen.getByText("4 cards selected")).toBeTruthy();

    const dragged = selectedShells()[0];
    fireEvent.pointerDown(dragged, { button: 0, clientX: 500, clientY: 400 });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 560, clientY: 400 });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    fireEvent.pointerUp(window, { clientX: 560, clientY: 400 });

    // The absent cards take no offset. Committing one would land invisibly
    // and only surface when the card came back.
    const setCardPosition = desktopApi.setStarMapCardPosition;
    if (!setCardPosition) throw new Error("no setStarMapCardPosition");
    const moved = vi.mocked(setCardPosition).mock.calls;
    expect(moved.length).toBeGreaterThan(0);
    for (const call of moved) {
      expect(JSON.stringify(call)).not.toMatch(/t2|t3/);
    }
  });
});

/**
 * A selection that survives the kebab opening, then acts on one card, is
 * the worst of both worlds: the operator watched five cards stay lit,
 * chose a destructive action, and got one card archived and a re-laid-out
 * cloud that reads as "they all went". The map follows the thread list —
 * a menu opened on a selected row is about the selection.
 */
describe("star map card menu acts on the selection", () => {
  afterEach(() => {
    window.localStorage.removeItem("pwragent.starMap.viewPreferences");
    window.localStorage.removeItem("pwragent.starMap.filterSelection");
  });

  it("archives every selected card, not only the one whose kebab was used", async () => {
    const desktopApi = buildMutatingDesktopApi();
    renderMap(4, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(4));

    openCardMenu("t0");
    // The count is the operator's confirmation, before committing, that the
    // menu is about the cards they gathered.
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive 4 threads" }));

    await waitFor(() => {
      expect(requestedThreadIds(desktopApi.archiveThread)).toEqual([
        "t0",
        "t1",
        "t2",
        "t3",
      ]);
    });
  });

  it("marks the whole selection seen from one card's kebab", async () => {
    const desktopApi = buildMutatingDesktopApi();
    renderMap(3, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(3));

    openCardMenu("t1");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Mark 3 threads as seen" }),
    );

    await waitFor(() => {
      expect(requestedThreadIds(desktopApi.markThreadSeen)).toEqual([
        "t0",
        "t1",
        "t2",
      ]);
    });
  });

  it("acts on one card when its kebab is opened outside the selection", async () => {
    const desktopApi = buildMutatingDesktopApi();
    renderMap(4, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(4));

    // Take one card back out, then use its kebab: the menu is about the
    // card it hangs off, not the selection beside it.
    fireEvent.pointerDown(shells()[3], {
      button: 0,
      shiftKey: true,
      clientX: 500,
      clientY: 400,
    });
    await waitFor(() => expect(selectedShells()).toHaveLength(3));

    openCardMenu("t3");
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive thread" }));

    await waitFor(() => {
      expect(requestedThreadIds(desktopApi.archiveThread)).toEqual(["t3"]);
    });
    // ...and the selection it was never part of is left alone.
    expect(selectedShells()).toHaveLength(3);
  });

  it("archives the rest of the selection when one card fails, and says which", async () => {
    const desktopApi = buildMutatingDesktopApi({
      archiveThread: vi.fn(async (request: { threadId: string }) => {
        if (request.threadId === "t1") throw new Error("peer is offline");
        return { backend: "codex" as const, threadId: request.threadId };
      }),
    } as unknown as Partial<DesktopApi>);
    const onRefreshLocalThreads = vi.fn(async () => undefined);
    renderMap(3, { desktopApi, onRefreshLocalThreads });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(3));

    openCardMenu("t0");
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive 3 threads" }));

    const alert = await screen.findByRole("alert");
    // How much of the action survived is the operator's next question, and
    // the reason alone cannot answer it.
    expect(alert.textContent).toContain(
      "Could not archive 1 of 3 threads: peer is offline",
    );
    // One card refusing must not cancel the two that would have gone.
    expect(requestedThreadIds(desktopApi.archiveThread)).toEqual([
      "t0",
      "t1",
      "t2",
    ]);
    // The cloud is out of date for whichever cards did land, so it still
    // has to re-fetch.
    expect(onRefreshLocalThreads).toHaveBeenCalled();
    // The refused card is still sitting there, so it is still selected —
    // only the two that actually left drop out of the count.
    await waitFor(() => {
      expect(screen.getByText("1 card selected")).toBeTruthy();
    });
  });

  it("refreshes an owning cloud once, not once per archived card", async () => {
    const desktopApi = buildMutatingDesktopApi();
    const onRefreshLocalThreads = vi.fn(async () => undefined);
    renderMap(4, { desktopApi, onRefreshLocalThreads });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(4));

    openCardMenu("t0");
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive 4 threads" }));

    await waitFor(() => {
      expect(onRefreshLocalThreads).toHaveBeenCalledTimes(1);
    });
    // Let any straggling settle land before claiming it stayed at one.
    await act(async () => {
      await Promise.resolve();
    });
    expect(onRefreshLocalThreads).toHaveBeenCalledTimes(1);
  });

  it("skips selected cards that are no longer on the map", async () => {
    const desktopApi = buildMutatingDesktopApi();
    const { showThreads } = renderMap(4, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells()).toHaveLength(4));

    // Two cards leave — a filter change, or their instance dropping. They
    // stay in the selection on purpose (see above), but an action cannot
    // reach a card the map can no longer resolve.
    showThreads(2);
    await waitFor(() => expect(shells()).toHaveLength(2));
    expect(screen.getByText("4 cards selected")).toBeTruthy();

    openCardMenu("t0");
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive 2 threads" }));

    await waitFor(() => {
      expect(requestedThreadIds(desktopApi.archiveThread)).toEqual(["t0", "t1"]);
    });
  });

  it("stops counting cards it archived, unlike cards a filter took away", async () => {
    const desktopApi = buildMutatingDesktopApi();
    renderMap(4, { desktopApi });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(screen.getByText("4 cards selected")).toBeTruthy());

    openCardMenu("t0");
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive 4 threads" }));

    await waitFor(() => {
      expect(screen.queryByText(/cards selected/)).toBeNull();
    });
  });
});

/**
 * Selection in the projects lens.
 *
 * This block used to assert the opposite — that a sweep here selected
 * nothing. That guard came in with the change that pointed the card menu
 * at the selection, and its reason was that the lens "paints no selected
 * state on its cards, and its cards are not where the lane geometry says
 * they are": a selection the operator could neither see nor point at, with
 * a destructive menu action aimed at it.
 *
 * Both halves of that were descriptions of the implementation rather than
 * requirements, and both are now false. The lens paints selected state,
 * and the sweep reads the lens's own card geometry (`projectCardRects`)
 * instead of the instance-only map that was empty here. What the guard was
 * protecting — an invisible selection — cannot arise, so the lens gets the
 * multi-select the one lens that pools work across every machine wants.
 *
 * Group DRAG is still absent, and stays absent: a project is not an
 * instance, so there is no arrangement row to persist an offset to.
 */
describe("star map selection in the projects lens", () => {
  afterEach(() => {
    window.localStorage.removeItem("pwragent.starMap.viewPreferences");
    window.localStorage.removeItem("pwragent.starMap.filterSelection");
  });

  it("sweeps the lens's own card geometry", async () => {
    window.localStorage.setItem(
      "pwragent.starMap.viewPreferences",
      JSON.stringify({ layout: "projects" }),
    );
    const desktopApi = buildMutatingDesktopApi();
    renderMap(4, { desktopApi });
    await waitFor(() => expect(shells()).toHaveLength(4));

    await sweepEverything();

    await waitFor(() => {
      expect(screen.getByText("4 cards selected")).toBeTruthy();
    });
    // Painted, not just counted — the half the old guard was right to
    // insist on.
    expect(selectedShells()).toHaveLength(4);
    // And the kebab is about the whole selection, which is only safe
    // because the operator can see what it is about.
    openCardMenu("t0");
    expect(
      screen.getByRole("menuitem", { name: "Archive 4 threads" }),
    ).toBeTruthy();
  });

  it("offers no drag in its selection hint", async () => {
    window.localStorage.setItem(
      "pwragent.starMap.viewPreferences",
      JSON.stringify({ layout: "projects" }),
    );
    renderMap(4);
    await waitFor(() => expect(shells()).toHaveLength(4));
    await sweepEverything();
    await waitFor(() => {
      expect(screen.getByText("4 cards selected")).toBeTruthy();
    });

    // Cards here carry no `drag`, so the bar must not name one.
    const hint = document.querySelector(".star-map__selection-hint");
    expect(hint?.textContent).toBe("⇧-click to amend");
  });

  it("drops a selection swept before the durable instance id arrived", async () => {
    // Every pending read, not just the last one: `useCelestialIcons` reads
    // federation health too, so holding a single resolver lands the wrong
    // caller's promise and leaves the one that owns `instanceId` hanging.
    const pendingHealthReads: ((value: unknown) => void)[] = [];
    const desktopApi = {
      ...buildDesktopApi(),
      readFederationHealth: vi.fn(
        () =>
          new Promise((resolve) => {
            pendingHealthReads.push(resolve);
          }),
      ),
    } as unknown as DesktopApi;
    renderMap(4, { desktopApi });

    // Cards render under the placeholder id while health is still in
    // flight — this is the window a real operator can sweep in.
    await waitFor(() => expect(shells()).toHaveLength(4));
    expect(shells()[0].dataset.cardKey?.startsWith("local::")).toBe(true);

    fireEvent.pointerDown(viewport(), {
      button: 0,
      shiftKey: true,
      clientX: -4000,
      clientY: -4000,
    });
    fireEvent.pointerMove(window, { clientX: 4000, clientY: 4000 });
    fireEvent.pointerUp(window, { clientX: 4000, clientY: 4000 });
    await waitFor(() => {
      expect(screen.getByText("4 cards selected")).toBeTruthy();
    });

    await act(async () => {
      for (const resolve of pendingHealthReads) {
        resolve({ health: LOCAL_HEALTH });
      }
    });

    // Every card is now keyed to the durable id, so the swept keys point at
    // nothing. A counter still claiming four cards — none of them painted
    // selected, none of them reachable from the kebab — is worse than an
    // empty selection.
    await waitFor(() => {
      expect(shells()[0]?.dataset.cardKey?.startsWith("pwr_local::")).toBe(true);
    });
    expect(screen.queryByText(/cards selected/)).toBeNull();
    expect(selectedShells()).toHaveLength(0);
  });

  it("drops the selection when the operator switches lens", async () => {
    renderMap(4);
    await ready();
    await sweepEverything();
    await waitFor(() => expect(screen.getByText("4 cards selected")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByRole("button", { name: "Projects" }));

    await waitFor(() => {
      expect(screen.queryByText(/cards? selected/)).toBeNull();
    });
  });

  it("keeps a thread card's PR card input off the map, and merges from it", async () => {
    // The chip's card is the sidebar's: enterable, with Copy URL and merge.
    // It portals to document.body but stays in the card's React tree, so its
    // presses and keys bubble to the shell's drag and the map's Escape.
    const desktopApi = buildMutatingDesktopApi({
      readThreadPullRequestMerge: vi.fn(async () => ({ fallback: "squash" as const })),
      mergeThreadPullRequest: vi.fn(async () => ({ summary: "Squash-merged #12" })),
      manageThreadDependencies: vi.fn(async () => ({ dependencies: [], mergeHolds: [] })),
    } as unknown as Partial<DesktopApi>);
    renderMap(4, { desktopApi, prs: [ATTACHED_PR] });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));
    const before = selectedShells().length;

    const chip = await attachedPrChip();
    fireEvent.focus(chip);
    const card = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(".pr-status-card");
      if (!element) throw new Error("no PR card");
      return element;
    });
    // The map's window merges a thread's attached PR, as the sidebar does.
    await waitFor(() => expect(card.querySelector(".pr-status-card__actions--merge")).not.toBeNull());
    const copyUrl = [...card.querySelectorAll<HTMLElement>(".pr-status-card__action")]
      .find((button) => button.textContent === "Copy URL");
    if (!copyUrl) throw new Error("no Copy URL");

    // A modifier press on the card would take the thread out of the selection.
    fireEvent.pointerDown(copyUrl, { button: 0, shiftKey: true, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    // Escape closes the card; it is not a request to drop the selection.
    fireEvent.keyDown(copyUrl, { key: "Escape" });

    await act(async () => {});
    expect(selectedShells()).toHaveLength(before);

    // The keyboard opens the card by focusing the chip, which is inside the
    // map; Escape there closes the card and keeps the selection too.
    fireEvent.focus(chip);
    await waitFor(() => expect(document.querySelector(".pr-status-card")).not.toBeNull());
    fireEvent.keyDown(chip, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".pr-status-card")).toBeNull());
    expect(selectedShells()).toHaveLength(before);

    // The chip's own menu portals the same way; a modifier press on it,
    // even between its items, is not a press on the card.
    fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
    const menu = await screen.findByRole("menu");
    const separator = menu.querySelector<HTMLElement>("[role='separator']") ?? menu;
    fireEvent.pointerDown(separator, { button: 0, shiftKey: true, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(window, { clientX: 20, clientY: 20 });
    await act(async () => {});
    expect(selectedShells()).toHaveLength(before);
  });

  it("offers the sidebar's watch actions and lists a merge build wait on a thread card's PR", async () => {
    // The map's window lists the watches and Continue After waits that wake
    // its threads and runs the sidebar's actions on them, so a thread card's
    // PR card and chip menu say and do what the sidebar row's do.
    const ciWatch: ThreadPullRequestWatchSummary = {
      watchId: "watch-ci", backend: "codex", threadId: "t0",
      prKey: buildPullRequestStatusKey(ATTACHED_PR), prUrl: ATTACHED_PR.url, prNumber: ATTACHED_PR.number,
      headSha: "0123456789abcdef0123456789abcdef01234567", notifyOn: ["success", "failure"],
      createdAt: 1, failureHandledByAutoFix: false, kind: "checks",
    };
    const condition = { backend: "codex" as const, threadId: "t0", when: "merge_build" as const, prUrl: ATTACHED_PR.url };
    const mergeBuildWait: ThreadDependency = {
      id: "wait-merge-build", backend: "codex", threadId: "t0", mode: "all", onFailure: "notify", status: "waiting",
      wakeOn: "failure", automatic: true, conditions: [condition],
      evidence: [{
        condition, state: "waiting", reason: THREAD_DEPENDENCY_MERGE_BUILD_WAITING_REASON,
        observedAt: 1, prUrl: ATTACHED_PR.url,
      }],
      createdAt: 1, updatedAt: 1,
    };
    // CI's order: the chip renders in the cloud keyed "local", the durable
    // id arrives and remounts the cloud, and only then do the watches.
    let releaseHealth: () => void = () => undefined;
    const healthRead = new Promise<void>((resolve) => { releaseHealth = resolve; });
    const manageThreadPrWatches = vi.fn(async (request: { action: string }) => {
      await healthRead;
      return request.action === "active" ? { ok: true, active: [ciWatch] } : { ok: true };
    });
    const manageThreadDependencies = vi.fn(async (request: { action: string }) => request.action === "active"
      ? { dependencies: [mergeBuildWait], mergeHolds: [] }
      : { dependencies: [], mergeHolds: [] });
    const desktopApi = buildMutatingDesktopApi({
      readFederationHealth: vi.fn(async () => {
        await healthRead;
        return { health: LOCAL_HEALTH };
      }),
      manageThreadPrWatches,
      manageThreadDependencies,
    } as unknown as Partial<DesktopApi>);
    renderMap(1, { desktopApi, prs: [ATTACHED_PR] });
    await ready();
    await waitFor(() => expect(document.querySelector(`[data-pr-url="${ATTACHED_PR.url}"]`)).not.toBeNull());
    releaseHealth();

    const chip = await attachedPrChip();
    // The card lists both waits, and says the chip's menu stops them.
    await waitFor(() => expect(chip.querySelector(".pr-chip__watch")).not.toBeNull());
    fireEvent.focus(chip);
    const card = await waitFor(() => {
      const element = document.querySelector<HTMLElement>(".pr-status-card");
      if (!element?.textContent?.includes("Merge build")) throw new Error("no merge build row");
      return element;
    });
    expect(card.textContent).toContain("Waiting for CI");
    expect(card.textContent).toContain("Right-click the chip to stop a watch.");
    fireEvent.blur(chip);

    const chooseFromChipMenu = async (name: string) => {
      fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitem", { name: new RegExp(`^${name}`) }));
    };
    await chooseFromChipMenu("Stop Waiting for CI");
    await waitFor(() => expect(manageThreadPrWatches).toHaveBeenCalledWith(expect.objectContaining({
      action: "cancel", backend: "codex", threadId: "t0", watchId: "watch-ci",
    })));
    await chooseFromChipMenu("Stop Watching Merge Build");
    await waitFor(() => expect(manageThreadDependencies).toHaveBeenCalledWith(expect.objectContaining({
      action: "cancel", dependencyId: "wait-merge-build",
    })));
  });

  it("claims Auto-fix on a thread card's PR only where Git settings let it run", async () => {
    // The main window's cards read Auto-fix availability from Git settings;
    // the map's must too, or an opted-in thread reads "Auto-fix on" while
    // main will never dispatch a repair.
    const autoFixRow = async (prAutoFixAvailable: boolean) => {
      const view = renderMap(1, {
        prs: [ATTACHED_PR],
        firstThread: { prAutoDispatchEnabled: true, primaryGitRepository: "github.com/acme/orbit" },
        prAutoFixAvailable,
      });
      await ready();
      const chip = await attachedPrChip();
      fireEvent.focus(chip);
      const card = await waitFor(() => {
        const element = document.querySelector<HTMLElement>(".pr-status-card");
        if (!element) throw new Error("no PR card");
        return element;
      });
      const shown = card.textContent?.includes("Auto-fix") ?? false;
      view.unmount();
      return shown;
    };
    expect(await autoFixRow(true)).toBe(true);
    expect(await autoFixRow(false)).toBe(false);
  });

  // Shrunk from a local model of presses and Escape around a card's PR chip:
  // closing the chip's own menu returns focus to the chip, which opens its
  // card, so the next Escape lands on the chip with its card open.
  it("keeps the selection when Escape closes a card the chip menu's focus return opened", async () => {
    renderMap(4, { prs: [ATTACHED_PR] });
    await ready();
    await sweepEverything();
    await waitFor(() => expect(selectedShells().length).toBeGreaterThan(1));
    const before = selectedShells().length;
    const chip = await attachedPrChip();

    fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".pr-status-card")).not.toBeNull());
    fireEvent.keyDown(chip, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".pr-status-card")).toBeNull());
    expect(selectedShells()).toHaveLength(before);
  });
});
