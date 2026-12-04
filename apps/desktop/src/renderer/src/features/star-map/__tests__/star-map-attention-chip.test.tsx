import "./foreground-fixture";
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { NavigationQueryPage, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { countNavigationStarMapFacets } from "@pwragent/shared/navigation-star-map-filters";
import type { DesktopApi } from "../../../lib/desktop-api";
import { StarMapFilterChip } from "../StarMapFilterChip";
import { StarMapScreen } from "../StarMapScreen";
import {
  countAttentionSignals,
  readStoredFilterSelection,
  STAR_MAP_FILTERS,
  threadPassesFilters,
} from "../star-map-filters";

/**
 * The Attention chip: one filter over "unread or working", drawn with the
 * sidebar's own three readouts — the same elements, not a copy.
 *
 * These were two chips ("Unread", "Working"), and the Working half had no
 * coverage at all — which is how a filter nobody could see a non-zero
 * number on went unnoticed. The copy of the readouts that followed then
 * drifted from the tab in two ways nothing here caught: its turns sat in a
 * row where the tab stacks them, and its signal row had lost its layout
 * rule to a stray comment between two CSS selectors. The tests below pin
 * the chip to the tab's own elements and column.
 */

function thread(
  id: string,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "generated",
    linkedDirectories: [{ id: "d", label: "a", path: "/repo/a", kind: "local" }],
    source: "codex",
    inbox: { inInbox: false },
    updatedAt: 100,
    ...overrides,
  } as unknown as NavigationThreadSummary;
}

const working = thread("working", { threadStatus: "active" } as never);
const unread = thread("unread", {
  inbox: { inInbox: true, reason: "updated-since-seen" },
} as never);
const idle = thread("idle");

function buildDesktopApi(): DesktopApi {
  return {
    readFederationHealth: vi.fn(async () => ({
      health: {
        enabled: false,
        role: "client" as const,
        status: "disabled" as const,
        instanceId: "pwr_local",
        localCelestialIcon: "sun" as const,
        localLabel: "Harold-MBP",
        localProfileName: "default",
        peers: [],
      },
    })),
    onAgentEvent: vi.fn(() => () => undefined),
  } as unknown as DesktopApi;
}

function renderMap(threads: NavigationThreadSummary[]) {
  return render(
    <StarMapScreen
      desktopApi={buildDesktopApi()}
      localThreads={threads}
      sessionKeys={{}}
      localInstanceLabel="Harold-MBP"
      onOpenLocalThread={() => undefined}
      onFocusLocalInstance={() => undefined}
    />,
  );
}

function chip(): HTMLElement {
  return screen.getByRole("button", { name: /^Attention:/ });
}

describe("star map attention filter", () => {
  it("shows unknown owner counts without replacing a known local count or describing an empty fleet", async () => {
    const definition = STAR_MAP_FILTERS.find((item) => item.key === "attention")!;
    const { container } = render(<StarMapFilterChip definition={definition} selection={{}} count={3}
      countsKnown={false} attention={{ activeLocal: 3, activeRemote: 0, unread: 0 }}
      attentionKnown={{ local: true, remote: false, unread: false }} showRemoteTurns onCycle={() => {}} />);
    const button = chip();
    expect(button).toHaveAccessibleName(/3 active threads/);
    expect(button).toHaveAccessibleName(/Active thread count on other instances unavailable/);
    expect(button).toHaveAccessibleName(/Unread count unavailable/);
    expect(container.querySelector("[data-attention-active-count]")).toHaveAttribute("data-attention-active-count", "3");
    expect(container.querySelector("[data-attention-remote-active-count]")).toBeNull();
    expect(container.querySelectorAll('[data-unknown="true"]')).toHaveLength(2);
    fireEvent.mouseEnter(button);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Unavailable");
  });

  it("keeps filter counts unknown until the owner directory is known, then displays real zeroes", async () => {
    const api = buildDesktopApi();
    const baseline = await api.readFederationHealth!();
    let finish!: (value: typeof baseline) => void;
    const pending = new Promise<typeof baseline>((resolve) => { finish = resolve; });
    api.readFederationHealth = vi.fn(() => pending);
    render(<StarMapScreen desktopApi={api} localThreads={[]} sessionKeys={{}} localInstanceLabel="Local"
      onOpenLocalThread={() => {}} onFocusLocalInstance={() => {}} />);
    const pinned = screen.getByRole("button", { name: /^Pinned:/ });
    expect(pinned).toHaveTextContent("—");
    expect(pinned.getAttribute("aria-label")).toContain("Count unavailable");
    await act(async () => finish(baseline));
    await waitFor(() => expect(pinned).toHaveTextContent("0"));
    expect(pinned).toHaveAccessibleName(/^Pinned: 0,/);
    expect(pinned.getAttribute("aria-label")).not.toContain("unavailable");
  });

  it("matches a thread that is unread OR working", () => {
    const selection = { attention: "include" } as const;
    expect(threadPassesFilters({ selection, thread: working })).toBe(true);
    expect(threadPassesFilters({ selection, thread: unread })).toBe(true);
    expect(threadPassesFilters({ selection, thread: idle })).toBe(false);
  });

  /**
   * The half of `isThreadActive` the map used to drop for peers: the
   * renderer-observed thinking state arrives as a session key, and the
   * remote counting path was called without one.
   */
  it("counts a live turn observed only through a session key", () => {
    expect(
      countAttentionSignals({
        selection: {},
        sessionKeys: { thinkingThreadKeys: { "codex:idle": true } },
        threads: [idle],
      }),
    ).toEqual({ activeLocal: 1, activeRemote: 0, unread: 0 });
  });

  it("splits live turns by where they are running", () => {
    const remote = thread("remote", {
      threadStatus: "active",
      federation: { ref: { target: { scope: "remote", instanceId: "peer" } } },
    } as never);
    expect(
      countAttentionSignals({ selection: {}, threads: [working, remote, unread] }),
    ).toEqual({ activeLocal: 1, activeRemote: 1, unread: 1 });
  });

  it("draws a count for each signal, greyed at zero", async () => {
    const { container } = renderMap([working, idle]);
    await waitFor(() => expect(chip()).toBeTruthy());

    const active = container.querySelector(".signal-count--active");
    const review = container.querySelector(".signal-count--idle");
    expect(active?.textContent).toBe("1");
    expect(active?.getAttribute("data-zero")).toBeNull();
    // Zero is drawn, not hidden: a missing indicator makes an idle chip
    // look broken rather than idle.
    expect(review?.textContent).toBe("0");
    expect(review?.getAttribute("data-zero")).toBe("true");
    // No peers on this map, so the remote readout is absent entirely.
    expect(
      container.querySelector(".signal-count--remote-active"),
    ).toBeNull();
  });

  it("is its readouts, with no word beside them", async () => {
    // Like the lens tab: the name lives in the accessible name and the hover
    // card, not on the chip. The label was width the band needs for the
    // chips beside it.
    renderMap([working]);
    await waitFor(() => expect(chip()).toBeTruthy());
    expect(chip().textContent).not.toContain("Attention");
    expect(chip()).toHaveAccessibleName(/^Attention:/);
    expect(chip().querySelector(".star-map__filter-signals")).not.toBeNull();
    expect(chip().querySelector(".star-map__filter-count")).toBeNull();
  });

  /**
   * The zero state must be a DIFFERENT element, not a stopped scanner:
   * every `ThinkingScanner` is pinned to one document-timeline epoch by a
   * mount-time ref, and an animation CSS stops and restarts under a live
   * element is never re-pinned. See ThinkingScanner.tsx and PR #1187.
   */
  it("swaps the scanner element at zero rather than freezing it", async () => {
    const { container } = renderMap([idle]);
    await waitFor(() => expect(chip()).toBeTruthy());
    const active = container.querySelector(".signal-count--active");
    expect(active?.querySelector(".signal-count__dormant-scanner")).not.toBeNull();
    expect(active?.querySelector(".thinking-scanner")).toBeNull();
  });

  it("says both numbers out loud", async () => {
    renderMap([working, unread]);
    await waitFor(() => expect(chip()).toBeTruthy());
    expect(chip()).toHaveAccessibleName(/1 active thread/);
    expect(chip()).toHaveAccessibleName(/1 unread/);
  });

  /**
   * The remote readout needs a peer the map fronts, which is a federation
   * health round-trip away from `StarMapScreen`; the chip itself is the
   * unit under test here, so render it directly with the counts the screen
   * would hand it.
   */
  const attentionDefinition = STAR_MAP_FILTERS.find(
    (definition) => definition.key === "attention",
  )!;

  function renderChip(
    attention: { activeLocal: number; activeRemote: number; unread: number },
    options: { showRemoteTurns?: boolean; selection?: { attention?: "include" | "exclude" } } = {},
  ) {
    return render(
      <StarMapFilterChip
        definition={attentionDefinition}
        selection={options.selection ?? {}}
        count={0}
        attention={attention}
        showRemoteTurns={options.showRemoteTurns}
        onCycle={() => undefined}
      />,
    );
  }

  it("stacks peer turns under local ones, in the tab's own column", () => {
    // The sidebar tab's layout, element for element: both turn readouts in
    // one `.signal-count-stack` column, the cookie beside the column rather
    // than in it. A row of three was the drift this replaces.
    const { container } = renderChip(
      { activeLocal: 1, activeRemote: 2, unread: 3 },
      { showRemoteTurns: true },
    );
    const signals = container.querySelector(".star-map__filter-signals")!;
    const turns = signals.querySelector(".signal-count-stack")!;
    expect(turns).not.toBeNull();
    expect(
      turns.querySelector("[data-attention-active-count]"),
    ).toHaveAttribute("data-attention-active-count", "1");
    expect(
      turns.querySelector("[data-attention-remote-active-count]"),
    ).toHaveAttribute("data-attention-remote-active-count", "2");
    const review = signals.querySelector("[data-attention-review-count]")!;
    expect(review).toHaveAttribute("data-attention-review-count", "3");
    expect(turns.contains(review)).toBe(false);
    // Both live, both sweeping — the remote one is neutral by token, not
    // by being switched off.
    expect(turns.querySelectorAll(".thinking-scanner")).toHaveLength(2);
  });

  it("explains itself in the tab's hover card", async () => {
    renderChip(
      { activeLocal: 1, activeRemote: 2, unread: 3 },
      { showRemoteTurns: true },
    );
    const button = screen.getByRole("button", { name: /^Attention:/ });
    fireEvent.mouseEnter(button);
    const card = await screen.findByRole("tooltip");
    // The same card the sidebar tab opens, lifted above the map's stacking
    // context.
    expect(card).toHaveClass("attention-card");
    expect(card).toHaveClass("star-map-card__tooltip");
    expect(card).toHaveTextContent(
      /AttentionThreads in progress or unreadIn progress hereQuitting interrupts these1In progress elsewhereQuitting leaves these running2Unread3/,
    );
    // With no word on the chip, the card has to say what a click does.
    expect(card).toHaveTextContent("Click to show only these");
    // The consequence lines exist nowhere else, so the card is reachable to
    // a screen reader rather than sighted-only.
    expect(button).toHaveAttribute("aria-describedby", card.id);
  });

  it("names no machine in the card until the map fronts a peer", async () => {
    renderChip({ activeLocal: 1, activeRemote: 0, unread: 0 });
    fireEvent.mouseEnter(screen.getByRole("button", { name: /^Attention:/ }));
    const card = await screen.findByRole("tooltip");
    expect(card).toHaveTextContent(/In progress1/);
    expect(card.textContent).not.toContain("Quitting");
    expect(card.textContent).not.toContain("elsewhere");
  });

  /**
   * An operator who left either old chip on has a stored blob naming a key
   * that no longer exists. Dropping it silently would turn a narrowed map
   * back into an unfiltered one at the next launch.
   */
  it("carries a pre-merge Unread or Working selection forward", () => {
    for (const stored of [
      { unread: "include" },
      { active: "include" },
      { unread: "exclude", active: "include" },
    ]) {
      window.localStorage.setItem(
        "pwragent.starMap.filterSelection",
        JSON.stringify(stored),
      );
      expect(readStoredFilterSelection().attention).toBe("include");
    }

    window.localStorage.setItem(
      "pwragent.starMap.filterSelection",
      JSON.stringify({ active: "exclude" }),
    );
    expect(readStoredFilterSelection().attention).toBe("exclude");
    window.localStorage.removeItem("pwragent.starMap.filterSelection");
  });

  it("shows enterable emoji chips in the Attention hover card and narrows the map", async () => {
    const fireWorking = thread("fire-working", {
      title: "Fire Working",
      threadStatus: "active",
      reactions: ["🔥"],
    } as never);
    const eyesUnread = thread("eyes-unread", {
      title: "Eyes Unread",
      inbox: { inInbox: true, reason: "updated-since-seen" },
      reactions: ["👀"],
    } as never);
    const idleFire = thread("idle-fire", {
      title: "Idle Fire",
      reactions: ["🔥"],
    } as never);
    renderMap([fireWorking, eyesUnread, idleFire]);
    await waitFor(() => expect(screen.getByText("Fire Working")).toBeInTheDocument());
    expect(screen.getByText("Eyes Unread")).toBeInTheDocument();
    expect(screen.getByText("Idle Fire")).toBeInTheDocument();

    const button = chip();
    fireEvent.mouseEnter(button);
    const card = await screen.findByRole("tooltip");
    // Leaving the chip and entering the card keeps it open (enterable card).
    fireEvent.mouseLeave(button);
    fireEvent.mouseEnter(card);
    expect(screen.getByRole("tooltip")).toBe(card);

    // Emoji counts cover the map's Attention population (fireWorking + eyesUnread,
    // NOT idleFire), so both 🔥 and 👀 count 1.
    const fireChip = screen.getByRole("button", { name: /^🔥: 1 thread, not filtered/ });
    const eyesChip = screen.getByRole("button", { name: /^👀: 1 thread, not filtered/ });
    expect(fireChip).toBeInTheDocument();
    expect(eyesChip).toBeInTheDocument();

    // First click includes 🔥: card stays open, map keeps 🔥 threads and hides 👀-only thread.
    fireEvent.click(fireChip);
    expect(screen.getByRole("tooltip")).toBe(card);
    expect(screen.getByText("Fire Working")).toBeInTheDocument();
    expect(screen.getByText("Idle Fire")).toBeInTheDocument();
    expect(screen.queryByText("Eyes Unread")).not.toBeInTheDocument();
    expect(chip()).toHaveAccessibleName(/filtered by emoji/);
    // Emoji counts themselves stay stable across clicks.
    expect(screen.getByRole("button", { name: /^🔥: 1 thread, showing only these/ })).toBeInTheDocument();

    // Second click excludes 🔥: hides 🔥 threads, reveals Eyes Unread.
    fireEvent.click(screen.getByRole("button", { name: /^🔥: 1 thread, showing only these/ }));
    expect(screen.queryByText("Fire Working")).not.toBeInTheDocument();
    expect(screen.queryByText("Idle Fire")).not.toBeInTheDocument();
    expect(screen.getByText("Eyes Unread")).toBeInTheDocument();

    // Clear inside the card drops the emoji filter and restores all threads.
    const cardClear = card.querySelector<HTMLButtonElement>(".emoji-filter__clear")!;
    expect(cardClear).not.toBeNull();
    fireEvent.click(cardClear);
    expect(screen.getByText("Fire Working")).toBeInTheDocument();
    expect(screen.getByText("Eyes Unread")).toBeInTheDocument();
    expect(screen.getByText("Idle Fire")).toBeInTheDocument();
  });

  it("sends reactions to peers, sums attentionReactions across instances, and re-filters older peer rows", async () => {
    const peerQueries: unknown[] = [];
    const peerHeart = thread("peer-heart", {
      title: "Peer Heart",
      inbox: { inInbox: true, reason: "updated-since-seen" },
      reactions: ["❤"],
      federation: { ref: { target: { scope: "remote", instanceId: "peer-a" }, backend: "codex", threadId: "peer-heart" }, instanceLabel: "Peer A" },
    } as never);
    const peerIce = thread("peer-ice", {
      title: "Peer Ice",
      inbox: { inInbox: true, reason: "updated-since-seen" },
      reactions: ["🧊"],
      federation: { ref: { target: { scope: "remote", instanceId: "peer-a" }, backend: "codex", threadId: "peer-ice" }, instanceLabel: "Peer A" },
    } as never);
    const localHeart = thread("local-heart", {
      title: "Local Heart",
      threadStatus: "active",
      reactions: ["❤️"],
    } as never);

    const makePage = (params: {
      queryKey: string;
      rows: NavigationThreadSummary[];
      facets: NavigationQueryPage["facets"];
    }): NavigationQueryPage => ({
      protocol: 2,
      queryKey: params.queryKey,
      generation: "g1",
      ownerEpoch: "e1",
      countsRevision: "r1",
      coverage: { state: "complete" },
      counts: { total: params.rows.length, active: 1, review: 1, unread: 1 },
      facets: params.facets,
      entries: params.rows.map((row, index) => ({
        row: { ...row, ref: { backend: row.source, threadId: row.id } } as never,
        orderKey: String(index),
        placement: { kind: "root" as const },
      })),
      directories: [],
      complete: true,
    });

    const api: DesktopApi = {
      readFederationHealth: vi.fn(async () => ({
        health: {
          enabled: true,
          role: "hub" as const,
          status: "connected" as const,
          instanceId: "pwr_local",
          localCelestialIcon: "sun" as const,
          localLabel: "Harold-MBP",
          localProfileName: "default",
          peers: [{
            id: "peer-a",
            label: "Peer A",
            status: "connected" as const,
            capabilities: ["thread_navigation"],
            navigationQueryProtocol: 2,
          }],
        },
      })),
      getNavigationQueryPage: vi.fn(async (request) => {
        if (request.query.kind === "star-map-geometry") {
          return makePage({ queryKey: "geo", rows: [], facets: undefined });
        }
        if (request.federationTarget?.scope === "remote") {
          peerQueries.push(request.query);
          // Simulate an older peer that ignores `reactions` when returning rows,
          // while another peer reports `attentionReactions` (using U+FE0F-less "❤").
          return makePage({
            queryKey: JSON.stringify(request.query),
            rows: [peerHeart, peerIce],
            facets: {
              ...countNavigationStarMapFacets([], {}),
              attentionReactions: [{ emoji: "❤", count: 1 }, { emoji: "🧊", count: 1 }],
            },
          });
        }
        // Local owner filters rows normally and reports "❤️" (with U+FE0F).
        const reactions = request.query.kind === "star-map" ? request.query.reactions : undefined;
        const rows = reactions?.include?.some((emoji: string) => emoji.replace(/️/g, "") === "❤") || !reactions
          ? [localHeart]
          : [];
        return makePage({
          queryKey: JSON.stringify(request.query),
          rows,
          facets: {
            ...countNavigationStarMapFacets([], {}),
            active: 1,
            attentionReactions: [{ emoji: "❤️", count: 1 }],
          },
        });
      }),
      onAgentEvent: vi.fn(() => () => undefined),
    } as unknown as DesktopApi;

    render(
      <StarMapScreen
        desktopApi={api}
        sessionKeys={{}}
        localInstanceLabel="Harold-MBP"
        onOpenLocalThread={() => undefined}
        onFocusLocalInstance={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByText("Peer Ice")).toBeInTheDocument());
    expect(screen.getByText("Peer Heart")).toBeInTheDocument();
    expect(screen.getByText("Local Heart")).toBeInTheDocument();

    fireEvent.mouseEnter(chip());
    await screen.findByRole("tooltip");
    // Local "❤️" (1) + peer "❤" (1) sum to 2 threads under one chip.
    const heartChip = screen.getByRole("button", { name: /2 threads, not filtered/ });
    expect(heartChip).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^🧊: 1 thread, not filtered/ })).toBeInTheDocument();

    fireEvent.click(heartChip);
    // Peer receives the `reactions` filter in its `star-map` query.
    await waitFor(() => expect(peerQueries).toContainEqual({
      kind: "star-map",
      filters: {},
      reactions: { include: ["❤️"] },
    }));
    // Even though the older peer returned both rows unfiltered, the viewer
    // re-applies `reactions` and hides Peer Ice while keeping Peer Heart and Local Heart.
    await waitFor(() => expect(screen.queryByText("Peer Ice")).not.toBeInTheDocument());
    expect(screen.getByText("Peer Heart")).toBeInTheDocument();
    expect(screen.getByText("Local Heart")).toBeInTheDocument();
  });

  it("keeps local attentionReactions and known counts steady in the open hover card while reactionFilter reloads", async () => {
    const fireWorking = thread("fire-working", {
      title: "Fire Working",
      threadStatus: "active",
      reactions: ["🔥"],
    } as never);
    const eyesUnread = thread("eyes-unread", {
      title: "Eyes Unread",
      inbox: { inInbox: true, reason: "updated-since-seen" },
      reactions: ["👀"],
    } as never);

    let starMapReads = 0;
    let resolveReload!: (page: NavigationQueryPage) => void;
    const baseFacets = {
      ...countNavigationStarMapFacets([], {}),
      active: 1,
      unread: 1,
      attentionReactions: [{ emoji: "👀", count: 1 }, { emoji: "🔥", count: 1 }],
    };
    const makePage = (
      queryKey: string,
      rows: NavigationThreadSummary[],
      facets: NavigationQueryPage["facets"],
    ): NavigationQueryPage => ({
      protocol: 2,
      queryKey,
      generation: "g1",
      ownerEpoch: "e1",
      countsRevision: `r${starMapReads}`,
      coverage: { state: "complete" },
      counts: { total: rows.length, active: 1, review: 1, unread: 1 },
      facets,
      entries: rows.map((row, index) => ({
        row: { ...row, ref: { backend: row.source, threadId: row.id } } as never,
        orderKey: String(index),
        placement: { kind: "root" as const },
      })),
      directories: [],
      complete: true,
    });

    const api: DesktopApi = {
      readFederationHealth: vi.fn(async () => ({
        health: {
          enabled: false,
          role: "client" as const,
          status: "disabled" as const,
          instanceId: "pwr_local",
          localCelestialIcon: "sun" as const,
          localLabel: "Atlas-Dev",
          localProfileName: "default",
          peers: [],
        },
      })),
      getNavigationQueryPage: vi.fn(async (request) => {
        if (request.query.kind !== "star-map") {
          return makePage("geo", [], undefined);
        }
        starMapReads += 1;
        if (starMapReads === 1) {
          return makePage("initial", [fireWorking, eyesUnread], baseFacets);
        }
        return await new Promise<NavigationQueryPage>((resolve) => {
          resolveReload = resolve;
        });
      }),
      onAgentEvent: vi.fn(() => () => undefined),
    } as unknown as DesktopApi;

    render(
      <StarMapScreen
        desktopApi={api}
        sessionKeys={{}}
        localInstanceLabel="Atlas-Dev"
        onOpenLocalThread={() => undefined}
        onFocusLocalInstance={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByText("Fire Working")).toBeInTheDocument());
    fireEvent.mouseEnter(chip());
    const card = await screen.findByRole("tooltip");
    expect(screen.getByRole("button", { name: /^🔥: 1 thread, not filtered/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^👀: 1 thread, not filtered/ })).toBeInTheDocument();

    // Click 🔥 while the replacement IPC read stays pending: card must keep
    // all emoji chips and counts steady without flashing "Unavailable".
    fireEvent.click(screen.getByRole("button", { name: /^🔥: 1 thread, not filtered/ }));
    await waitFor(() => expect(starMapReads).toBe(2));
    expect(screen.getByRole("tooltip")).toBe(card);
    expect(card.textContent).not.toContain("Unavailable");
    expect(screen.getByRole("button", { name: /^🔥: 1 thread, showing only these/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^👀: 1 thread, not filtered/ })).toBeInTheDocument();

    await act(async () => {
      resolveReload(makePage("fire", [fireWorking], { ...baseFacets, unread: 0 }));
    });
    await waitFor(() => expect(screen.queryByText("Eyes Unread")).not.toBeInTheDocument());

    // Clicking Clear while the next IPC read is pending must not collapse the Emoji section.
    const cardClear = card.querySelector<HTMLButtonElement>(".emoji-filter__clear")!;
    fireEvent.click(cardClear);
    await waitFor(() => expect(starMapReads).toBe(3));
    expect(card.textContent).not.toContain("Unavailable");
    expect(screen.getByRole("button", { name: /^🔥: 1 thread, not filtered/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^👀: 1 thread, not filtered/ })).toBeInTheDocument();

    await act(async () => {
      resolveReload(makePage("cleared", [fireWorking, eyesUnread], baseFacets));
    });
    await waitFor(() => expect(screen.getByText("Eyes Unread")).toBeInTheDocument());
  });

  it("marks the Attention chip visually active with inline emoji badges when filtering by emoji alone", () => {
    const { rerender } = render(
      <StarMapFilterChip
        definition={attentionDefinition}
        selection={{}}
        count={2}
        attention={{ activeLocal: 1, activeRemote: 0, unread: 1 }}
        reactions={{
          facets: [{ emoji: "🔥", count: 1 }, { emoji: "👀", count: 1 }, { emoji: "🧊", count: 1 }],
          filter: { include: ["🔥"] },
          onChange: () => undefined,
        }}
        onCycle={() => undefined}
      />,
    );
    const button = chip();
    expect(button).toHaveClass("star-map__filter-chip--neutral");
    expect(button).toHaveClass("is-reaction-filtered");
    expect(button).toHaveAccessibleName(/filtered by emoji \(showing 🔥\)/);
    expect(button.querySelector(".star-map__filter-reactions")).toHaveTextContent("🔥");
    expect(button.querySelector('[data-emoji-badge-state="include"]')).not.toBeNull();

    rerender(
      <StarMapFilterChip
        definition={attentionDefinition}
        selection={{}}
        count={2}
        attention={{ activeLocal: 1, activeRemote: 0, unread: 1 }}
        reactions={{
          facets: [{ emoji: "🔥", count: 1 }, { emoji: "👀", count: 1 }, { emoji: "🧊", count: 1 }],
          filter: { include: ["🔥", "👀"], exclude: ["🧊"] },
          onChange: () => undefined,
        }}
        onCycle={() => undefined}
      />,
    );
    expect(button).toHaveAccessibleName(/filtered by emoji \(showing 🔥 👀, hiding 🧊\)/);
    expect(button.querySelector(".star-map__filter-reactions")).toHaveTextContent("🔥👀+1");
  });
});
