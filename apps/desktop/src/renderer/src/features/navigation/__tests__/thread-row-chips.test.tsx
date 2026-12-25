import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MessagingThreadBindingSummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { ThreadMetaChips } from "../ThreadMetaChips";
import { ThreadRow } from "../ThreadRow";
import { createThreadRowPointerDragPreview } from "../thread-row-drag-preview";
import {
  beginNativeDragInteraction,
  endNativeDragInteraction,
} from "../../../lib/native-drag-interaction";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { checkLabelContentNameMatch } from "../../../test/ui-interaction-invariants";

// Regression coverage for the unified chip-flow refactor (#188 / plan
// 2026-05-05-001). The historical bug pattern was:
//
//   1. Per-chip-type containers stacked binding chips on their own line
//      and broke ordering/wrapping with the reaction picker.
//   2. Nested `<button>` elements (binding chip inside the row's
//      `<button>`) ate inner clicks — making the binding chip
//      effectively unclickable, or making the click select the thread
//      instead of opening the binding menu.
//
// These tests freeze the contract that motivated the refactor:
//   - Content chips are siblings inside a single `.thread-row__chips`
//     container — no per-type wrappers. The hover-only add-reaction
//     trigger stays outside that flow so it cannot reserve hidden wrap
//     space.
//   - Interactive chips are `<span role="button">` (NOT `<button>`),
//     and their click events do not propagate into the row's
//     onSelectThread handler.
//   - The add-reaction trigger is the SmileyIcon SVG (not a "+" or
//     the OS-rendered 🙂 emoji which read as bright yellow on dark).

const baseThread: NavigationThreadSummary = {
  id: "thread-chips",
  title: "Chip flow thread",
  titleSource: "explicit",
  summary: "Test row for chip-flow regression",
  source: "codex",
  gitBranch: "feat/chips",
  executionMode: "default",
  updatedAt: Date.now(),
  inbox: { inInbox: false },
  linkedDirectories: [],
};

const telegramBinding: MessagingThreadBindingSummary = {
  bindingId: "binding-tg-1",
  platform: "telegram",
  conversationKind: "topic",
  conversationTitle: "Wood chuck joke",
  parentTitle: "PwrDrvr",
};

afterEach(() => {
  cleanup();
  endNativeDragInteraction();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Chip scale
//
// Chips in the row's flow run one step smaller than the shared `.chip` pill
// primitive (20px against 24px), because 24px pills under the 13px titles read
// as the bulkiest thing on the card. That step is applied by a selector list
// in app.css, so a chip that reaches the flow through a class the list does
// not name keeps the full-size primitive and stands taller than every
// neighbour. `.pr-chip` needed its own line for exactly that reason; the
// federation instance chip (`.chip.chip--instance`, shared with the ⌘K
// palette and the Star Map) is the same shape of miss.
//
// jsdom applies no stylesheet to a rendered tree, so the height is resolved
// here out of app.css against each chip's REAL class list — which is what
// makes this a test of the row rather than a restatement of the CSS. It stays
// true if a component switches primitives, and it covers chips added later
// without naming them.
// ---------------------------------------------------------------------------
const appCss = readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../styles/app.css",
  ),
  "utf8",
);

type ChipHeightRule = { classes: string[]; height: string; scoped: boolean };

/**
 * Top-level rules that set a `height` and whose selector is a plain class
 * chain, optionally scoped under `.thread-row__chips`. That is the whole
 * shape of the chip-size cascade; anything more exotic (`:hover`, attribute
 * scopes, at-rules) is deliberately out of scope rather than half-modelled.
 */
function parseChipHeightRules(css: string): ChipHeightRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: ChipHeightRule[] = [];

  for (const match of source.matchAll(/(?:^|\n)(\.[^{}]*?)\{([^{}]*)\}/g)) {
    const height = match[2]!.match(/(?:^|[\s;])height:\s*([^;]+);/)?.[1]?.trim();
    if (!height) {
      continue;
    }

    for (const selector of match[1]!.split(",")) {
      const trimmed = selector.trim();
      const scoped = trimmed.startsWith(".thread-row__chips ");
      const target = scoped
        ? trimmed.slice(".thread-row__chips ".length).trim()
        : trimmed;
      if (!/^(?:\.[A-Za-z0-9_-]+)+$/.test(target)) {
        continue;
      }
      rules.push({ classes: target.split(".").filter(Boolean), height, scoped });
    }
  }

  return rules;
}

const CHIP_HEIGHT_RULES = parseChipHeightRules(appCss);

/** Height app.css lands on for a chip inside `.thread-row__chips`. */
function resolvedChipHeight(element: Element): string | undefined {
  const classes = new Set(element.classList);
  let winner: { height: string; rank: number } | undefined;

  for (const rule of CHIP_HEIGHT_RULES) {
    if (!rule.classes.every((name) => classes.has(name))) {
      continue;
    }
    // Specificity is a class count; `>=` lets a later rule win a tie, which
    // is the cascade order app.css relies on.
    const rank = rule.classes.length + (rule.scoped ? 1 : 0);
    if (!winner || rank >= winner.rank) {
      winner = { height: rule.height, rank };
    }
  }

  return winner?.height;
}

describe("ThreadRow chip flow", () => {
  /**
   * Mission Control draws the lead PR's chip and a `+N PRs` chip; the list
   * that chip opens holds every PR, each row with its own card.
   */
  function openPrList(): HTMLElement {
    fireEvent.click(screen.getByRole("button", { name: /more pull request/ }));
    return screen.getByRole("group", { name: /^Pull requests for/ });
  }

  /** The list rows' chip labels, prefix span included. */
  function listChipLabels(list: HTMLElement): string[] {
    return [...list.querySelectorAll(".pr-rollup-popover__chip .pr-chip__label")]
      .map((label) => label.textContent ?? "");
  }

  function renderRow(
    overrides: Partial<React.ComponentProps<typeof ThreadRow>> = {},
  ) {
    const onSelectThread = vi.fn();
    const onUnbindMessagingBinding = vi.fn(async () => undefined);
    const onSetReaction = vi.fn(async () => undefined);
    const onOpenContextMenu = vi.fn();
    const props: React.ComponentProps<typeof ThreadRow> = {
      thread: {
        ...baseThread,
        messagingBindings: [telegramBinding],
        reactions: ["🙂"],
      },
      onSelectThread,
      onOpenContextMenu,
      onUnbindMessagingBinding,
      onSetReaction,
      ...overrides,
    };
    const utils = render(<ThreadRow {...props} />);
    return { ...utils, onSelectThread, onUnbindMessagingBinding, onSetReaction };
  }

  it("finishes an existing row reveal after its layout scroll and cancels a superseded reveal", () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    const completed = vi.fn(() => expect(scroll).toHaveBeenCalledTimes(2));
    const props = { thread: baseThread, selectedThreadKey: "codex:thread-chips", onSelectThread: vi.fn(),
      onOpenContextMenu: vi.fn(), onRevealSelectedThreadComplete: completed };
    const view = render(<ThreadRow {...props} />);
    try {
      scroll.mockClear();
      view.rerender(<ThreadRow {...props} revealSelectedThreadRequest={1} />);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(completed).not.toHaveBeenCalled();
      act(() => frames[0]!(0));
      expect(completed).toHaveBeenCalledWith(1);
      view.rerender(<ThreadRow {...props} revealSelectedThreadRequest={2} />);
      view.unmount();
      expect(cancel).toHaveBeenCalledWith(2);
      expect(completed).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("renders content chips as siblings inside a single .thread-row__chips container", () => {
    const { container } = renderRow();
    const chipFlow = container.querySelectorAll(".thread-row__chips");
    expect(chipFlow.length).toBe(1);
    // Content chip types should live inside that single container,
    // not in any per-type wrapper.
    const flow = chipFlow[0]!;
    expect(flow.querySelector(".thread-row__chip--binding")).not.toBeNull();
    expect(flow.querySelector(".thread-row__chip--reaction")).not.toBeNull();
    expect(flow.querySelector(".thread-row__chip--add-reaction")).toBeNull();
  });

  // The invariant this row's structure exists to hold. The chips carry
  // real buttons (copy path, copy branch, unpin, unbind, reactions, PR
  // links); nesting them inside the row's own button is `nested-interactive`
  // — invalid and unoperable. Only the a11y E2E gate would otherwise catch
  // a re-nesting, and only against a fixture whose thread has a directory,
  // which is exactly how this shipped unnoticed the first time.
  it("keeps the chip flow OUTSIDE the open-thread button", () => {
    const { container } = renderRow();
    const openButton = container.querySelector(".thread-row__open");
    const flow = container.querySelector(".thread-row__chips");
    expect(openButton).not.toBeNull();
    expect(flow).not.toBeNull();
    expect(openButton!.tagName).toBe("BUTTON");
    expect(openButton!.contains(flow)).toBe(false);
    // …and no focusable descendant hides inside the button either.
    expect(
      openButton!.querySelector('button, a, [tabindex], [role="button"]'),
    ).toBeNull();
  });

  it("positions the add-reaction trigger outside the wrapping chip flow", () => {
    const { container } = renderRow();
    const actions = container.querySelector(".thread-row__actions");
    const flow = container.querySelector(".thread-row__chips");
    const addReaction = container.querySelector(".thread-row__chip--add-reaction");
    expect(actions).not.toBeNull();
    expect(flow).not.toBeNull();
    expect(addReaction).not.toBeNull();
    expect(addReaction?.parentElement).toBe(actions);
    expect(flow?.contains(addReaction)).toBe(false);
  });

  // The pin must not move when the row is hovered, so it sits in a fixed
  // slot at the end of the title line: reaction · pin · time-or-kebab.
  // Nothing right of the pin may change on hover, which is why the
  // timestamp and the kebab share one lane rather than the kebab
  // painting over the time from an absolutely positioned cluster.
  it.each([
    ["pinned", "1024", "thread-row__pin"],
    ["unpinned", undefined, "thread-row__pin-button"],
  ])("orders a %s row's title-line actions reaction, pin, time lane", (_label, pinnedRank, pinClass) => {
    const { container } = renderRow({
      thread: { ...baseThread, pinnedRank },
      onSetThreadPin: vi.fn(async () => undefined),
    });
    const header = container.querySelector(".thread-row__header");
    const actions = container.querySelector(".thread-row__actions");
    expect(actions?.parentElement).toBe(header);
    const actionChildren = Array.from(actions!.children) as HTMLElement[];
    expect(actionChildren.map((child) => child.className.split(" ")[0])).toEqual([
      "thread-row__chip",
      pinClass,
      "thread-row__time-lane",
    ]);
    expect(actionChildren[0]).toHaveClass("thread-row__chip--add-reaction");
    const lane = actionChildren[2]!;
    expect(Array.from(lane.children).map((child) => child.className)).toEqual([
      "thread-row__time",
      "thread-row__overflow-button",
    ]);
    // The title and its marks stay in the heading; no control rides there.
    expect(
      container.querySelector(".thread-row__heading")?.querySelector("button, [role='button']"),
    ).toBeNull();
  });

  it("hands a pointed-at binding chip to the row's card, not a tooltip of its own", () => {
    const { container } = renderRow();
    const chip = container.querySelector<HTMLElement>(".thread-row__chip--binding")!;
    // The card marks the matching binding row (`messaging:<bindingId>`).
    expect(chip).toHaveAttribute("data-card-fact", `messaging:${telegramBinding.bindingId}`);
    fireEvent.mouseEnter(chip);
    fireEvent.mouseOver(chip);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  // WCAG 2.5.3: a voice control user says the chip's visible label, elided or
  // not, so its name starts with it. It used to start "Open binding actions for
  // Telegram, …", which matched nothing on screen.
  it.each([
    ["with Unbind", true, "Wood chuck joke"],
    ["without Unbind", false, "Git worktree sharing — research and every follow-up"],
  ])("names the binding chip by its visible label (%s)", (_case, canUnbind, topic) => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [{ ...telegramBinding, conversationTitle: topic }],
      },
      ...(canUnbind ? {} : { onUnbindMessagingBinding: undefined }),
    });
    const chip = container.querySelector<HTMLElement>(".thread-row__chip--binding")!;
    expect(chip.getAttribute("aria-label")).toContain("SuperGroup: PwrDrvr");
    expect(checkLabelContentNameMatch(chip.parentElement!)).toEqual([]);
  });

  it("uses span[role=button] for the binding chip (not nested <button>)", () => {
    const { container } = renderRow();
    const bindingChip = container.querySelector(".thread-row__chip--binding");
    expect(bindingChip).not.toBeNull();
    // The historical bug was a nested <button>. Lock the role+tag shape.
    expect(bindingChip?.tagName).toBe("SPAN");
    expect(bindingChip?.getAttribute("role")).toBe("button");
  });

  it("offers Unbind on a local row's binding chip but not on a peer's that cannot take it", () => {
    const local = renderRow();
    const localChip = local.container.querySelector(".thread-row__chip--binding");
    expect(localChip?.getAttribute("aria-haspopup")).toBe("menu");
    expect(localChip?.getAttribute("aria-disabled")).toBeNull();
    local.unmount();

    // The peer holds this binding, so only the peer can revoke it.
    const remote = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [telegramBinding],
        federation: {
          ref: { target: { scope: "remote", instanceId: "peer" }, backend: "codex", threadId: baseThread.id },
          instanceLabel: "Peer",
        },
      } as NavigationThreadSummary,
    });
    const remoteChip = remote.container.querySelector(".thread-row__chip--binding");
    expect(remoteChip).not.toBeNull();
    expect(remoteChip?.getAttribute("aria-haspopup")).toBeNull();
    expect(remoteChip?.getAttribute("aria-disabled")).toBe("true");
  });

  it.each([
    ["a connected peer that takes Unbind", "connected", ["messaging_binding_revoke_v1", "turn_control"], true],
    ["an offline peer", "disconnected", ["messaging_binding_revoke_v1", "turn_control"], false],
    ["a peer that predates Unbind", "connected", ["turn_control"], false],
    ["a peer that withholds turn control", "connected", ["messaging_binding_revoke_v1"], false],
  ] as const)("offers Unbind on a peer's chip only for %s", (_case, peerStatus, capabilities, offered) => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [telegramBinding],
        federation: {
          ref: { target: { scope: "remote", instanceId: "peer" }, backend: "codex", threadId: baseThread.id },
          instanceLabel: "Peer",
          peerStatus,
          capabilities: [...capabilities],
        },
      } as NavigationThreadSummary,
    });
    const chip = container.querySelector(".thread-row__chip--binding");
    expect(chip?.getAttribute("aria-haspopup")).toBe(offered ? "menu" : null);
    expect(chip?.getAttribute("aria-disabled")).toBe(offered ? null : "true");
  });

  it.each([true, false])("in a peer's window, offers Unbind exactly when the window has a handler (%s)", (handler) => {
    const viewer = window as typeof window & { __pwragentFederationTarget?: unknown };
    viewer.__pwragentFederationTarget = { scope: "remote", instanceId: "peer" };
    try {
      // The window's owner decides; App passes no handler when it cannot take Unbind.
      const { container } = renderRow({
        thread: {
          ...baseThread,
          messagingBindings: [telegramBinding],
          federation: {
            ref: { target: { scope: "remote", instanceId: "peer" }, backend: "codex", threadId: baseThread.id },
            instanceLabel: "Peer",
          },
        } as NavigationThreadSummary,
        ...(handler ? {} : { onUnbindMessagingBinding: undefined }),
      });
      const chip = container.querySelector(".thread-row__chip--binding");
      expect(chip?.getAttribute("aria-haspopup")).toBe(handler ? "menu" : null);
    } finally {
      delete viewer.__pwragentFederationTarget;
    }
  });

  it("renders Slack binding chips with the Slack icon", () => {
    const slackBinding: MessagingThreadBindingSummary = {
      ...telegramBinding,
      bindingId: "binding-slack-1",
      platform: "slack",
    };
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [slackBinding],
        reactions: [],
      },
    });
    const bindingChip = container.querySelector(".thread-row__chip--binding");
    expect(bindingChip?.querySelector("img")).not.toBeNull();
    expect(bindingChip?.textContent).not.toContain("sl");
  });

  it("labels a Slack channel with its known channel name", () => {
    const slackBinding: MessagingThreadBindingSummary = {
      bindingId: "binding-slack-channel",
      platform: "slack",
      conversationKind: "channel",
      conversationTitle: "p-pwragent-testing",
    };
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [slackBinding],
        reactions: [],
      },
    });
    const bindingChip = container.querySelector(".thread-row__chip--binding");
    expect(bindingChip).toHaveTextContent("#p-pwragent-testing");
    expect(bindingChip).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Channel: #p-pwragent-testing"),
    );
  });

  it("labels a Slack group DM (mpim) as a Group DM, not a channel", () => {
    const groupDmBinding: MessagingThreadBindingSummary = {
      ...telegramBinding,
      bindingId: "binding-slack-gdm",
      platform: "slack",
      conversationKind: "channel",
      conversationTitle: "mpdm-hhunt--pankaj--pwragent_hhunt-1",
    };
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [groupDmBinding],
        reactions: [],
      },
    });
    const bindingChip = container.querySelector(".thread-row__chip--binding");
    expect(bindingChip?.textContent).toContain("Group DM");
    expect(bindingChip?.textContent).not.toContain("Channel");
    const ariaLabel = bindingChip?.getAttribute("aria-label") ?? "";
    expect(ariaLabel).toContain("Type: Group DM");
    expect(ariaLabel).toContain("hhunt, pankaj, pwragent_hhunt");
  });

  it("renders Feishu / Lark binding chips with the Lark icon", () => {
    const feishuBinding: MessagingThreadBindingSummary = {
      ...telegramBinding,
      bindingId: "binding-feishu-1",
      platform: "feishu",
      conversationKind: "dm",
      conversationTitle: "Lark DM",
      parentTitle: undefined,
    };
    const { container } = renderRow({
      thread: {
        ...baseThread,
        messagingBindings: [feishuBinding],
        reactions: [],
      },
    });
    const bindingChip = container.querySelector(".thread-row__chip--binding");
    expect(bindingChip?.querySelector("img")).not.toBeNull();
    expect(bindingChip?.textContent).not.toContain("fe");
  });

  it("does not invoke onSelectThread when a binding chip is clicked", () => {
    const { container, onSelectThread, onUnbindMessagingBinding } = renderRow();
    const bindingChip = container.querySelector(
      ".thread-row__chip--binding",
    ) as HTMLElement;
    fireEvent.click(bindingChip);
    // Click on the chip opens the unbind menu, but must not bubble up
    // and select the thread (the regression that motivated the
    // refactor).
    expect(onSelectThread).not.toHaveBeenCalled();
    // The handler is wired to the menu, not the unbind RPC — opening
    // the menu does not call onUnbindMessagingBinding directly.
    expect(onUnbindMessagingBinding).not.toHaveBeenCalled();
  });

  it("unpins from the always-visible title-line pin without selecting the row", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    const { onSelectThread } = renderRow({
      thread: {
        ...baseThread,
        pinnedRank: "1024",
        reactions: [],
      },
      onSetThreadPin,
    });

    // A pinned row shows exactly ONE pin affordance: the always-visible
    // title-line pin, which is the unpin control (the title line is a
    // sibling of the open-thread overlay, so a real button there is
    // valid). The hover pin button must NOT also render — it was a
    // double affordance.
    const pin = screen.getByRole("button", { name: "Unpin thread" });
    expect(pin.tagName).toBe("BUTTON");
    expect(pin).toHaveClass("thread-row__pin");
    expect(document.querySelector(".thread-row__pin-button")).toBeNull();
    expect(document.querySelector(".thread-row__chip--pin")).toBeNull();
    // The pinned STATE stays in the row's accessible name so screen
    // readers hear it wherever rows render.
    expect(
      screen.getByRole("button", { name: "Chip flow thread, pinned" }),
    ).toBeInTheDocument();

    fireEvent.click(pin);
    expect(onSetThreadPin).toHaveBeenCalledWith(
      expect.objectContaining({ id: "thread-chips" }),
      false,
    );
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it("pins an unpinned thread from the hover actions button", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderRow({
      thread: {
        ...baseThread,
        pinnedRank: undefined,
        reactions: [],
      },
      onSetThreadPin,
    });

    const pin = screen.getByRole("button", { name: "Pin thread" });
    expect(pin).toHaveClass("thread-row__pin-button");
    // No pinned-state mark on an unpinned row's title line.
    expect(document.querySelector(".thread-row__pin")).toBeNull();

    fireEvent.click(pin);
    expect(onSetThreadPin).toHaveBeenCalledWith(
      expect.objectContaining({ id: "thread-chips" }),
      true,
    );
  });

  it("pins a remote child rendered as a top-level row", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderRow({
      thread: {
        ...baseThread,
        parentThreadId: "parent-on-another-instance",
        parentThreadInstanceId: "parent-instance",
        federation: {
          instanceLabel: "Remote Mac",
          ref: {
            backend: "codex",
            target: {
              scope: "remote",
              instanceId: "child-instance",
            },
            threadId: baseThread.id,
          },
        },
      },
      onSetThreadPin,
    });

    fireEvent.click(screen.getByRole("button", { name: "Pin thread" }));
    expect(onSetThreadPin).toHaveBeenCalledWith(
      expect.objectContaining({ id: "thread-chips" }),
      true,
    );
  });

  it("keeps a visibly nested sub-thread out of the pinned section", () => {
    const onSetThreadPin = vi.fn(async () => undefined);
    renderRow({
      nested: true,
      thread: {
        ...baseThread,
        parentThreadId: "visible-parent",
      },
      onSetThreadPin,
    });

    expect(screen.queryByRole("button", { name: "Pin thread" })).toBeNull();
  });

  it("does not invoke onSelectThread when the add-reaction smiley is clicked", () => {
    const { container, onSelectThread } = renderRow();
    const addReaction = container.querySelector(
      ".thread-row__chip--add-reaction",
    ) as HTMLElement;
    expect(addReaction).not.toBeNull();
    fireEvent.click(addReaction);
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it("opens the searchable reaction picker with thumbs up and quick presets", () => {
    const { container } = renderRow();
    const addReaction = container.querySelector(
      ".thread-row__chip--add-reaction",
    ) as HTMLElement;

    fireEvent.click(addReaction);

    const quickGroup = screen.getByRole("group", { name: "Quick" });
    const options = within(quickGroup).getAllByRole("button");
    expect(options.map((option) => option.textContent)).toEqual([
      "👍",
      "👎",
      "👀",
      "✅",
      "❌",
      "🚀",
      "🎉",
      "🔥",
      "❤️",
      "🤔",
      "⚠️",
      "🐛",
      "💡",
      "🙏",
      "😱",
      "💩",
    ]);
  });

  it("keeps the reaction picker open on ThreadRow after clicking an emoji so multiple reactions can be added", () => {
    const { container, onSetReaction } = renderRow();
    const addReaction = container.querySelector(
      ".thread-row__chip--add-reaction",
    ) as HTMLElement;

    fireEvent.click(addReaction);

    const dialog = screen.getByRole("dialog", { name: "Add reaction" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Thumbs up" }));
    expect(onSetReaction).toHaveBeenCalledWith(expect.anything(), "👍", true);
    expect(screen.getByRole("dialog", { name: "Add reaction" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Rocket" }));
    expect(onSetReaction).toHaveBeenCalledWith(expect.anything(), "🚀", true);
  });

  it("does not invoke onSelectThread when an existing reaction chip is clicked", () => {
    const { container, onSelectThread, onSetReaction } = renderRow();
    const reaction = container.querySelector(
      ".thread-row__chip--reaction",
    ) as HTMLElement;
    fireEvent.click(reaction);
    expect(onSelectThread).not.toHaveBeenCalled();
    // But onSetReaction IS invoked — the reaction toggle still works.
    expect(onSetReaction).toHaveBeenCalledOnce();
  });

  it("renders SmileyIcon SVG as the add-reaction trigger (regression: not '+' or OS emoji)", () => {
    const { container } = renderRow();
    const addReaction = container.querySelector(
      ".thread-row__chip--add-reaction",
    );
    // Stroke-based SVG icon, not the OS-rendered 🙂 emoji (which
    // ignored the chip's foreground color and looked yellow), and
    // not the literal "+" plus sign that we used pre-refactor.
    expect(addReaction?.querySelector("svg")).not.toBeNull();
    expect(addReaction?.textContent ?? "").not.toContain("🙂");
    expect(addReaction?.textContent ?? "").not.toContain("+");
  });

  it("prefetches terminal-only PR chip sets after hover dwell", () => {
    vi.useFakeTimers();
    try {
      const onPrefetchPullRequests = vi.fn();
      const thread: NavigationThreadSummary = {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 542,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "unknown",
            lifecycleState: "merged",
            checkState: "unknown",
            reviewState: "ready_for_review",
            mergeState: "unknown",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/542",
          },
        ],
      };
      const { container } = renderRow({
        thread,
        onPrefetchPullRequests,
      });

      // Hover the CHIP, not its container. `.thread-row__chips` is
      // `pointer-events: none` so the gaps between chips fall through to
      // the open-thread overlay (see app.css), which means a real pointer
      // never enters the container directly — only a chip. jsdom has no
      // layout and ignores `pointer-events`, so firing on the container
      // would pass while modelling something a user cannot do. `mouseOver`
      // is what React's enter/leave plugin synthesizes `onMouseEnter` from,
      // and it dispatches along the ancestor path to the container.
      fireEvent.mouseOver(container.querySelector(".pr-chip")!);
      act(() => {
        vi.advanceTimersByTime(749);
      });
      expect(onPrefetchPullRequests).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(onPrefetchPullRequests).toHaveBeenCalledWith(thread);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not complete an armed hover prefetch during a native drag", () => {
    vi.useFakeTimers();
    try {
      const onPrefetchPullRequests = vi.fn();
      const thread: NavigationThreadSummary = {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 542,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "passing",
            lifecycleState: "open",
            checkState: "passing",
            reviewState: "ready_for_review",
            mergeState: "mergeable",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/542",
          },
        ],
      };
      const { container } = renderRow({ thread, onPrefetchPullRequests });

      fireEvent.mouseOver(container.querySelector(".pr-chip")!);
      act(() => beginNativeDragInteraction());
      vi.advanceTimersByTime(750);

      expect(onPrefetchPullRequests).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefetches Git working state after hover dwell without a PR", () => {
    vi.useFakeTimers();
    try {
      const onPrefetchGitWorkingState = vi.fn();
      const onPrefetchPullRequests = vi.fn();
      const { container } = renderRow({
        onPrefetchGitWorkingState,
        onPrefetchPullRequests,
      });

      fireEvent.mouseEnter(container.querySelector(".thread-row__chips")!);
      vi.advanceTimersByTime(749);
      expect(onPrefetchGitWorkingState).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(onPrefetchGitWorkingState).toHaveBeenCalledWith(
        expect.objectContaining({ id: baseThread.id }),
      );
      expect(onPrefetchPullRequests).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a full card without action controls for the drag preview", () => {
    const { container } = renderRow({ compact: true, pointerDraggable: true });
    const shell = container.querySelector(".thread-row-shell") as HTMLElement;

    const preview = createThreadRowPointerDragPreview(shell, { x: 12, y: 18 });
    try {
      const dragImage = document.body.querySelector(".thread-row--drag-image");
      expect(dragImage).not.toBeNull();
      expect(dragImage).not.toHaveClass("thread-row--compact");
      expect(
        dragImage?.querySelector(".thread-row__chip--add-reaction"),
      ).toBeNull();
      expect(dragImage?.querySelector(".thread-row__pin-button")).toBeNull();
      expect(dragImage?.querySelector(".thread-row__overflow-button")).toBeNull();
      // The timestamp shares the actions with those controls and stays.
      expect(dragImage?.querySelector(".thread-row__time")).not.toBeNull();
    } finally {
      preview?.remove();
    }
  });

  it("keeps a project header's compact geometry on its held card", () => {
    const { container } = renderRow({ compact: true });
    const shell = container.querySelector(".thread-row-shell") as HTMLElement;

    const preview = createThreadRowPointerDragPreview(shell, { x: 12, y: 18 }, { compact: true });
    try {
      expect(document.body.querySelector(".thread-row--drag-image")).toHaveClass("thread-row--compact");
    } finally {
      preview?.remove();
    }
  });

  it("still selects the thread when the row body (outside chips) is clicked", () => {
    const { onSelectThread } = renderRow();
    // The row's accessible name is the thread title; click that to
    // hit the row button, not a chip.
    const rowButton = screen.getByRole("button", { name: /Chip flow thread/i });
    fireEvent.click(rowButton);
    expect(onSelectThread).toHaveBeenCalledOnce();
  });

  it("renders an observed branch chip without treating it as expected branch drift", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitBranch: undefined,
        observedGitBranch: "fix/current",
      },
    });

    expect(screen.getByText("fix/current")).toBeInTheDocument();
    expect(screen.queryByText("now fix/current")).not.toBeInTheDocument();
  });

  describe("unsent draft chip", () => {
    it("renders only when the thread's scope holds unsent text", () => {
      const { container: without } = renderRow();
      expect(without.querySelector('[data-thread-draft="unsent"]')).toBeNull();

      cleanup();

      const { container: with_ } = renderRow({ hasUnsentDraft: true });
      const chip = with_.querySelector('[data-thread-draft="unsent"]');
      expect(chip).not.toBeNull();
      expect(chip).toHaveTextContent("Draft");
    });

    it("names itself for assistive tech without shadowing the composer", () => {
      // role="img" is load-bearing: on a generic element `aria-label` is
      // prohibited and dropped, so the chip would announce only as "Draft".
      // The label deliberately omits the word "reply" — `getByLabel` is a
      // substring match and 31 E2E call sites drive the composer with
      // `getByLabel("Reply")`.
      const { container } = renderRow({ hasUnsentDraft: true });
      const chip = container.querySelector('[data-thread-draft="unsent"]')!;
      expect(chip).toHaveAttribute("role", "img");
      expect(chip).toHaveAttribute("aria-label", "Unsent draft");
      expect(chip.getAttribute("aria-label")).not.toMatch(/reply/i);
    });

    it("sits inside the shared chip flow, before bindings and PR chips", () => {
      const { container } = renderRow({
        hasUnsentDraft: true,
        thread: {
          ...baseThread,
          messagingBindings: [telegramBinding],
          reactions: ["🙂"],
          prs: [
            {
              provider: "github.com",
              number: 123,
              org: "pwrdrvr",
              repo: "PwrAgent",
              state: "passing",
              url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
            },
          ],
        },
      });
      const flow = container.querySelector(".thread-row__chips") as HTMLElement;
      expect(flow.querySelector('[data-thread-draft="unsent"]')).not.toBeNull();

      const chipNodes = Array.from(flow.children) as HTMLElement[];
      const indexOf = (selector: string): number =>
        chipNodes.findIndex(
          (el) => el.matches(selector) || el.querySelector(selector) !== null,
        );
      const draftIdx = indexOf('[data-thread-draft="unsent"]');
      const bindingIdx = indexOf(
        ".thread-row__chip--binding, .thread-row__chip-wrap",
      );
      const prIdx = indexOf(".thread-row__chip--pr, [data-pr-chip]");
      // Draft is meta, so it packs with the fixed-width metadata ahead of
      // the variable-count binding / PR chips rather than trailing them.
      expect(draftIdx).toBeGreaterThanOrEqual(0);
      if (bindingIdx >= 0) expect(draftIdx).toBeLessThan(bindingIdx);
      if (prIdx >= 0) expect(draftIdx).toBeLessThan(prIdx);
    });
  });

  it("orders chips: meta → bindings → PR → reactions", () => {
    const threadWithEverything: NavigationThreadSummary = {
      ...baseThread,
      messagingBindings: [telegramBinding],
      reactions: ["🙂"],
      prs: [
        {
          provider: "github.com",
          number: 123,
          org: "pwrdrvr",
          repo: "PwrAgent",
          state: "passing",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
        },
      ],
    };
    const { container } = renderRow({ thread: threadWithEverything });
    const flow = container.querySelector(".thread-row__chips") as HTMLElement;
    const chipNodes = Array.from(flow.children) as HTMLElement[];
    // Find the index of each known chip class. Order check is by index;
    // we don't assert the count of meta chips since that depends on
    // ThreadMetaChips internals.
    const indexOf = (selector: string): number =>
      chipNodes.findIndex((el) => el.matches(selector) || el.querySelector(selector) !== null);
    const prIdx = indexOf(".pr-chip");
    const branchIdx = indexOf(".thread-row__chip--mono");
    const bindingIdx = indexOf(".thread-row__chip--binding, .thread-row__chip-wrap");
    const reactionIdx = indexOf(".thread-row__chip--reaction");
    // PR chips slot into the meta flow BEFORE the branch chip (2026-08
    // density pass — the branch is the longest, least-scanned string, so
    // the actionable PRs pack ahead of it); bindings and reactions still
    // trail the meta flow.
    if (prIdx >= 0 && branchIdx >= 0) expect(prIdx).toBeLessThan(branchIdx);
    if (branchIdx >= 0 && bindingIdx >= 0) expect(branchIdx).toBeLessThan(bindingIdx);
    if (bindingIdx >= 0 && reactionIdx >= 0) {
      expect(bindingIdx).toBeLessThan(reactionIdx);
    }
  });

  it("shows the PR title and status in the shared hover card", () => {
    renderRow({
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "Retain thread pull request history",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#123/,
    });
    expect(prChip).not.toHaveAttribute("title");

    fireEvent.focus(prChip);

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveClass("pr-status-card");
    expect(tooltip).toHaveTextContent("Retain thread pull request history");
    expect(tooltip).toHaveTextContent("pwrdrvr/PwrAgent#123");
    expect(tooltip).toHaveTextContent("ready for review · checks passing");
    // This row's PR predates the stats fields, so the card shows no sections at
    // all rather than zeros.
    expect(tooltip.querySelector(".pr-status-card__section")).toBeNull();
  });

  it("uses a fixed tooltip delay that does not require a stationary pointer", () => {
    vi.useFakeTimers();
    try {
      // The branch tooltip shows where no row card does (the Star Map).
      const chips = render(<ThreadMetaChips thread={baseThread} />);
      const starMapBranchChip = within(chips.container).getByRole("button", {
        name: "Copy branch feat/chips",
      });
      fireEvent.mouseEnter(starMapBranchChip);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS / 2));
      fireEvent.mouseMove(starMapBranchChip, { clientX: 40, clientY: 20 });
      act(() => vi.advanceTimersByTime((TOOLTIP_HOVER_DELAY_MS / 2) - 1));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("tooltip")).toHaveTextContent("feat/chips");
      fireEvent.mouseLeave(starMapBranchChip);
      chips.unmount();

      renderRow({
        thread: {
          ...baseThread,
          prs: [
            {
              provider: "github.com",
              number: 123,
              org: "pwrdrvr",
              repo: "PwrAgent",
              title: "Retain thread pull request history",
              state: "passing",
              url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
            },
          ],
        },
      });

      const prChip = screen.getByRole("button", {
        name: /Open pwrdrvr\/PwrAgent#123/,
      });
      fireEvent.mouseEnter(prChip);
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS / 2));
      fireEvent.mouseMove(prChip, { clientX: 70, clientY: 20 });
      act(() => vi.advanceTimersByTime((TOOLTIP_HOVER_DELAY_MS / 2) - 1));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("tooltip")).toHaveClass("pr-status-card");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an open branch tooltip in step with refreshed base drift", () => {
    vi.useFakeTimers();
    try {
      const gitWorkingState = {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 0,
        baseBranch: "main",
        baseCommit: "1db9ac256441aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseTipCommit: "bb3732d8930cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        baseBehindCommitCount: 3,
        baseAheadCommitCount: 0,
        isBehindBase: true,
      };
      // The Star Map's chips: no row card there, so the branch keeps its tooltip.
      const view = render(<ThreadMetaChips thread={{ ...baseThread, gitWorkingState }} />);

      const branchChip = screen.getByRole("button", {
        name: "Copy branch feat/chips",
      });
      fireEvent.mouseEnter(branchChip);
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      expect(screen.getByRole("tooltip")).toHaveTextContent("Behind base: 3 commits");

      // An unchanged refresh result arrives as a new object; the open tooltip
      // must neither close nor change.
      view.rerender(
        <ThreadMetaChips thread={{ ...baseThread, gitWorkingState: { ...gitWorkingState } }} />,
      );
      expect(screen.getByRole("tooltip")).toHaveTextContent("Behind base: 3 commits");

      view.rerender(
        <ThreadMetaChips
          thread={{
            ...baseThread,
            gitWorkingState: {
              ...gitWorkingState,
              baseTipCommit: "cc0ffee00000cccccccccccccccccccccccccccc",
              baseBehindCommitCount: 27,
            },
          }}
        />,
      );
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip).toHaveTextContent("Base tip: cc0ffee00000");
      expect(tooltip).toHaveTextContent("Behind base: 27 commits");
      expect(tooltip).not.toHaveTextContent("Behind base: 3 commits");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the branch's base drift on the card of the PR on that branch only", () => {
    const pr = (number: number, headRefName: string): PrSummary => ({
      provider: "github.com",
      number,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: `Change ${number}`,
      state: "pending",
      lifecycleState: "open",
      headRefName,
      url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    });
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        prs: [pr(201, "feat/chips"), pr(202, "feat/other")],
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseBranch: "main",
          baseBehindCommitCount: 4,
          baseAheadCommitCount: 2,
          isBehindBase: true,
        },
      },
    });

    const localBranch = (): Element | undefined =>
      [...screen.getByRole("tooltip").querySelectorAll(".pr-status-card__section")]
        .find((section) => section.textContent?.startsWith("Local branch"));

    const list = openPrList();
    const onBranch = within(list).getByRole("button", { name: /Open pwrdrvr\/PwrAgent#201/ });
    fireEvent.focus(onBranch);
    expect(localBranch()).toHaveTextContent("Behind main4 commitsAhead of main2 commits");
    fireEvent.blur(onBranch);

    fireEvent.focus(within(list).getByRole("button", { name: /Open pwrdrvr\/PwrAgent#202/ }));
    expect(localBranch()).toBeUndefined();
  });

  it("keeps base drift off a same-named branch's PR in another repository", () => {
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseBranch: "origin/main",
      baseBehindCommitCount: 4,
      baseAheadCommitCount: 2,
    };
    const pr = (org: string, number: number, extra: Partial<PrSummary> = {}): PrSummary => ({
      provider: "github.com",
      number,
      org,
      repo: "PwrAgent",
      state: "pending",
      lifecycleState: "open",
      headRefName: "feat/chips",
      baseRefName: "main",
      url: `https://github.com/${org}/PwrAgent/pull/${number}`,
      ...extra,
    });
    renderRow({
      thread: {
        ...baseThread,
        // The thread works in a fork.
        gitOriginUrl: "https://github.com/contributor/PwrAgent.git",
        gitWorkingState,
        prs: [
          pr("elsewhere", 301),
          pr("pwrdrvr", 302, {
            sourceRepository: { provider: "github.com", org: "contributor", repo: "PwrAgent" },
          }),
        ],
      },
    });
    const hasLocalBranch = (): boolean =>
      [...screen.getByRole("tooltip").querySelectorAll(".pr-status-card__section-title")]
        .some((title) => title.textContent === "Local branch");

    const list = openPrList();
    const otherRepo = within(list).getByRole("button", { name: /Open elsewhere\/PwrAgent#301/ });
    fireEvent.focus(otherRepo);
    expect(hasLocalBranch()).toBe(false);
    fireEvent.blur(otherRepo);

    // The upstream PR the fork's branch contributes to does get it.
    fireEvent.focus(within(list).getByRole("button", { name: /Open pwrdrvr\/PwrAgent#302/ }));
    expect(hasLocalBranch()).toBe(true);
  });

  it("shows upstream base drift on an upstream PR in a 3-remote checkout without leaking onto origin PRs", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitBranch: "ci/memory-budget-gate",
        observedGitBranch: "ci/memory-budget-gate",
        primaryGitRepository: "github.com/pwrdrvr/PwrDisk",
        gitOriginUrl: "git@github.com:pwrdrvr/PwrDisk.git",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseBranch: "upstream/main",
          baseRepository: "github.com/tobi/disktree",
          baseBehindCommitCount: 0,
          baseAheadCommitCount: 1,
          isBehindBase: false,
        },
        prs: [
          {
            provider: "github.com",
            number: 144,
            org: "tobi",
            repo: "disktree",
            sourceRepository: { provider: "github.com", org: "huntharo", repo: "disktree" },
            state: "passing",
            lifecycleState: "open",
            headRefName: "ci/memory-budget-gate",
            baseRefName: "main",
            url: "https://github.com/tobi/disktree/pull/144",
          },
          {
            provider: "github.com",
            number: 200,
            org: "pwrdrvr",
            repo: "PwrDisk",
            state: "passing",
            lifecycleState: "open",
            headRefName: "ci/memory-budget-gate",
            baseRefName: "main",
            url: "https://github.com/pwrdrvr/PwrDisk/pull/200",
          },
        ],
      },
    });
    const localBranch = (): Element | undefined =>
      [...screen.getByRole("tooltip").querySelectorAll(".pr-status-card__section")]
        .find((section) => section.textContent?.startsWith("Local branch"));

    const list = openPrList();
    const upstreamPr = within(list).getByRole("button", { name: /Open tobi\/disktree#144/ });
    fireEvent.focus(upstreamPr);
    expect(localBranch()).toHaveTextContent("Behind upstream/main0 commitsAhead of upstream/main1 commit");
    fireEvent.blur(upstreamPr);

    fireEvent.focus(within(list).getByRole("button", { name: /Open pwrdrvr\/PwrDisk#200/ }));
    expect(localBranch()).toBeUndefined();
  });

  it("does not leak baseRepository drift onto an unrelated PR when primaryRepositoryKey is undefined", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitBranch: "ci/memory-budget-gate",
        observedGitBranch: "ci/memory-budget-gate",
        primaryGitRepository: undefined,
        gitOriginUrl: undefined,
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseBranch: "upstream/main",
          baseRepository: "github.com/tobi/disktree",
          baseBehindCommitCount: 0,
          baseAheadCommitCount: 1,
          isBehindBase: false,
        },
        prs: [
          {
            provider: "github.com",
            number: 999,
            org: "elsewhere",
            repo: "other",
            state: "passing",
            lifecycleState: "open",
            headRefName: "ci/memory-budget-gate",
            baseRefName: "main",
            url: "https://github.com/elsewhere/other/pull/999",
          },
          {
            provider: "github.com",
            number: 144,
            org: "tobi",
            repo: "disktree",
            state: "passing",
            lifecycleState: "open",
            headRefName: "ci/memory-budget-gate",
            baseRefName: "main",
            url: "https://github.com/tobi/disktree/pull/144",
          },
        ],
      },
    });
    const localBranch = (): Element | undefined =>
      [...screen.getByRole("tooltip").querySelectorAll(".pr-status-card__section")]
        .find((section) => section.textContent?.startsWith("Local branch"));

    const list = openPrList();
    const unrelatedPr = within(list).getByRole("button", { name: /Open elsewhere\/other#999/ });
    fireEvent.focus(unrelatedPr);
    expect(localBranch()).toBeUndefined();
    fireEvent.blur(unrelatedPr);

    fireEvent.focus(within(list).getByRole("button", { name: /Open tobi\/disktree#144/ }));
    expect(localBranch()).toHaveTextContent("Behind upstream/main0 commitsAhead of upstream/main1 commit");
  });

  it("marks Agent threads and explains their messaging role", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        agent: {
          name: "Jeeves",
          instructions: "Help people decide what to do next.",
          instructionLineCount: 1,
          instructionsTooLong: false,
          updatedAt: 1_000,
        },
      },
    });

    const chip = container.querySelector<HTMLElement>(".thread-row__chip--agent");
    expect(chip).toHaveTextContent("Agent");
    expect(chip).toHaveAttribute("aria-label", "Agent thread");

    fireEvent.mouseEnter(chip!);

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveClass("viewport-tooltip");
    expect(tooltip).toHaveTextContent("default target");
    expect(tooltip).toHaveTextContent("personality");
  });

  it("qualifies a PR from outside the thread's primary repository", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "git@github.com:xai-org/grok-build.git",
        prs: [
          {
            provider: "github.com",
            number: 1024,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/1024",
          },
        ],
      },
    });

    // The `org/repo` prefix is its own span so it can ellipsize while the
    // number stays, so the label's text spans two nodes.
    const labels = [...document.querySelectorAll(".pr-chip__label")].map((label) => label.textContent);
    expect(labels).toEqual(["pwrdrvr/PwrAgent#1024"]);
  });

  it("keeps primary-repository PR chips unqualified", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "https://github.com/pwrdrvr/PwrAgent.git",
        prs: [
          {
            provider: "github.com",
            number: 1024,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/1024",
          },
        ],
      },
    });

    expect(screen.getByText("#1024")).toBeInTheDocument();
    expect(screen.queryByText("pwrdrvr/PwrAgent#1024")).not.toBeInTheDocument();
  });

  it("shows #115 for PwrDisk when the owning checkout corrects the stale disktree origin", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "git@github.com:pwrdrvr/disktree.git",
        primaryGitRepository: "github.com/pwrdrvr/pwrdisk",
        prs: [{
          provider: "github.com",
          org: "pwrdrvr",
          repo: "PwrDisk",
          number: 115,
          state: "passing",
          lifecycleState: "merged",
          url: "https://github.com/pwrdrvr/PwrDisk/pull/115",
        }],
      },
    });

    expect(screen.getByText("#115")).toBeInTheDocument();
    expect(screen.queryByText("pwrdrvr/PwrDisk#115")).not.toBeInTheDocument();
  });

  it("follows the owner's primary repository after a move to another project", () => {
    const pr = (org: string, repo: string, number: number): PrSummary => ({
      provider: "github.com",
      number,
      org,
      repo,
      state: "pending",
      lifecycleState: "open",
      headRefName: "fix/desktop-mcp-lifecycle",
      url: `https://github.com/${org}/${repo}/pull/${number}`,
    });
    renderRow({
      thread: {
        ...baseThread,
        // The provider's origin still names the project the session started in.
        gitOriginUrl: "git@github.com:pwrdrvr/PwrDisk.git",
        primaryGitRepository: "github.com/pwrdrvr/pwragent",
        gitBranch: "fix/desktop-mcp-lifecycle",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseBranch: "main",
          baseBehindCommitCount: 3,
          baseAheadCommitCount: 1,
          isBehindBase: true,
        },
        prs: [pr("pwrdrvr", "PwrDisk", 39), pr("pwrdrvr", "PwrAgent", 3160)],
      },
    });

    const list = openPrList();
    // Each row's chip draws the `org/repo` prefix as its own span, as the
    // sidebar chip does, so read the whole label.
    expect(listChipLabels(list)).toEqual(expect.arrayContaining(["#3160", "pwrdrvr/PwrDisk#39"]));
    const hasLocalBranch = (): boolean =>
      [...screen.getByRole("tooltip").querySelectorAll(".pr-status-card__section-title")]
        .some((title) => title.textContent === "Local branch");
    const moved = within(list).getByRole("button", { name: /Open pwrdrvr\/PwrAgent#3160/ });
    fireEvent.focus(moved);
    expect(hasLocalBranch()).toBe(true);
    fireEvent.blur(moved);
    fireEvent.focus(within(list).getByRole("button", { name: /Open pwrdrvr\/PwrDisk#39/ }));
    expect(hasLocalBranch()).toBe(false);
  });

  it("keeps PR chips with missing repository metadata unqualified", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "",
            repo: "",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    expect(screen.getByText("#123")).toBeInTheDocument();
    expect(screen.queryByText("/#123")).not.toBeInTheDocument();
  });

  it("matches GitHub's alternate SSH hostname to github.com PRs", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "ssh://git@ssh.github.com:443/pwrdrvr/PwrAgent.git",
        prs: [
          {
            provider: "github.com",
            number: 1024,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/1024",
          },
        ],
      },
    });

    expect(screen.getByText("#1024")).toBeInTheDocument();
    expect(screen.queryByText("pwrdrvr/PwrAgent#1024")).not.toBeInTheDocument();
  });

  it("qualifies only the cross-repository PR in a mixed PR row", () => {
    renderRow({
      thread: {
        ...baseThread,
        gitOriginUrl: "ssh://git@github.com/xai-org/grok-build.git",
        prs: [
          {
            provider: "github.com",
            number: 42,
            org: "xai-org",
            repo: "grok-build",
            state: "passing",
            url: "https://github.com/xai-org/grok-build/pull/42",
          },
          {
            provider: "github.com",
            number: 1024,
            org: "pwrdrvr",
            repo: "PwrAgent",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/1024",
          },
        ],
      },
    });

    const list = openPrList();
    expect(listChipLabels(list)).toEqual(expect.arrayContaining(["#42", "pwrdrvr/PwrAgent#1024"]));
  });

  it("dismisses the PR tooltip on window blur (cmd-tab away leaves no mouseleave)", () => {
    renderRow({
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "Retain thread pull request history",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#123/,
    });
    fireEvent.focus(prChip);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    // Switching apps never fires mouseleave on the chip, so the tooltip
    // would otherwise linger. Window blur must tear it down.
    fireEvent.blur(window);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("dismisses the PR tooltip before opening the PR in the browser", () => {
    const onOpenPullRequest = vi.fn();
    renderRow({
      onOpenPullRequest,
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "Retain thread pull request history",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#123/,
    });
    fireEvent.focus(prChip);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.click(prChip);

    expect(onOpenPullRequest).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/pull/123",
    );
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("removes PR chip focus before opening the browser so refocus cannot restore its tooltip", () => {
    const onOpenPullRequest = vi.fn();
    renderRow({
      onOpenPullRequest,
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "Retain thread pull request history",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#123/,
    });
    act(() => {
      prChip.focus();
    });
    fireEvent.focus(prChip);
    expect(prChip).toHaveFocus();
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    fireEvent.click(prChip);

    expect(onOpenPullRequest).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/pull/123",
    );
    expect(prChip).not.toHaveFocus();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("dismisses the PR tooltip when the thread list scrolls", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 123,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "Retain thread pull request history",
            state: "passing",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: /Open pwrdrvr\/PwrAgent#123/,
    });
    fireEvent.focus(prChip);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    // The portal is position:fixed, so it detaches from its target on scroll.
    // A capture-phase scroll listener must dismiss it.
    fireEvent.scroll(container);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("renders merged PRs as terminal purple chips without unknown check status", () => {
    renderRow({
      thread: {
        ...baseThread,
        prs: [
          {
            provider: "github.com",
            number: 542,
            org: "pwrdrvr",
            repo: "PwrAgent",
            lifecycleState: "merged",
            checkState: "unknown",
            state: "unknown",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/542",
          },
        ],
      },
    });

    const prChip = screen.getByRole("button", {
      name: "Open pwrdrvr/PwrAgent#542 (merged) in browser",
    });
    expect(prChip).toHaveClass("pr-chip--merged");
    expect(prChip).not.toHaveClass("pr-chip--unknown");

    fireEvent.focus(prChip);

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("pwrdrvr/PwrAgent#542");
    expect(tooltip.querySelector(".pr-status-card__phase")).toHaveTextContent("merged");
    expect(tooltip.querySelector(".pr-status-card__dot--merged")).not.toBeNull();
    expect(tooltip).not.toHaveTextContent("status unknown");
  });

  it("renders dirty-tree line counts and unpushed-commit chips from gitWorkingState", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitWorkingState: {
          dirtyFiles: 3,
          dirtyAdditions: 112,
          dirtyDeletions: 3,
          untrackedFiles: 1,
          unpushedCommits: 4,
        },
      },
    });

    const dirtyChip = container.querySelector(".thread-row__chip--dirty");
    expect(dirtyChip).not.toBeNull();
    expect(dirtyChip).toHaveTextContent("+112");
    expect(dirtyChip).toHaveTextContent("-3");
    expect(dirtyChip).toHaveAttribute(
      "aria-label",
      "Uncommitted changes: 3 files, +112, -3; 1 untracked file",
    );

    const unpushedChip = container.querySelector(".thread-row__chip--unpushed");
    expect(unpushedChip).not.toBeNull();
    expect(unpushedChip).toHaveTextContent("↑4");
    expect(unpushedChip).toHaveAttribute(
      "aria-label",
      "4 commits not pushed to a remote",
    );
  });

  it("makes unpublished detached-HEAD work explicit", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitBranch: "HEAD",
        observedGitBranch: "HEAD",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          baseBranch: "main",
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 3,
          isBehindBase: true,
        },
      },
    });

    const unpublishedChip = container.querySelector(
      ".thread-row__chip--unpublished",
    );
    expect(unpublishedChip).toHaveTextContent("1 unpublished · 1 ahead");
    expect(unpublishedChip).toHaveAttribute(
      "aria-label",
      "Unpublished detached work: 1 commit not on a remote; HEAD is 1 commit ahead of main and 3 commits behind. Create a branch and push it to keep this work.",
    );
    expect(container.querySelector(".thread-row__chip--unpushed")).toBeNull();
  });

  it("labels unpublished and base-ahead commits as separate counts", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitBranch: "HEAD",
        observedGitBranch: "HEAD",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          baseBranch: "main",
          baseAheadCommitCount: 11,
          baseBehindCommitCount: 0,
          isBehindBase: false,
        },
      },
    });

    const unpublishedChip = container.querySelector(
      ".thread-row__chip--unpublished",
    );
    expect(unpublishedChip).toHaveTextContent("1 unpublished · 11 ahead");
    expect(unpublishedChip).toHaveAttribute(
      "aria-label",
      "Unpublished detached work: 1 commit not on a remote; HEAD is 11 commits ahead of main. Create a branch and push it to keep this work.",
    );
  });

  it("keeps the ordinary unpushed count for work on an attached branch", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitBranch: "feature/published-next",
        observedGitBranch: "feature/published-next",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          baseBranch: "main",
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 0,
          isBehindBase: false,
        },
      },
    });

    expect(container.querySelector(".thread-row__chip--unpublished")).toBeNull();
    expect(container.querySelector(".thread-row__chip--unpushed")).toHaveTextContent("↑1");
  });

  it("does not call detached work unpublished when its commits are on a remote", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitBranch: "HEAD",
        observedGitBranch: "HEAD",
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          baseBranch: "main",
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 0,
          isBehindBase: false,
        },
      },
    });

    expect(container.querySelector(".thread-row__chip--unpublished")).toBeNull();
    expect(container.querySelector(".thread-row__chip--unpushed")).toBeNull();
  });

  it("renders an untracked-only dirty chip with +/- stats when available", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitWorkingState: {
          dirtyFiles: 3,
          dirtyAdditions: 17,
          dirtyDeletions: 0,
          untrackedFiles: 3,
          unpushedCommits: 0,
        },
      },
    });

    const dirtyChip = container.querySelector(".thread-row__chip--dirty");
    expect(dirtyChip).toHaveTextContent("+17");
    expect(dirtyChip).toHaveTextContent("-0");
    expect(dirtyChip).toHaveAttribute(
      "aria-label",
      "Uncommitted changes: 3 files, +17, -0; 3 untracked files",
    );
    expect(container.querySelector(".thread-row__chip--unpushed")).toBeNull();
  });

  it("renders a legacy untracked-only dirty chip without +/- stats", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 3,
          unpushedCommits: 0,
        },
      },
    });

    const dirtyChip = container.querySelector(".thread-row__chip--dirty");
    expect(dirtyChip).toHaveTextContent("3 new");
    expect(container.querySelector(".thread-row__chip-stat--added")).toBeNull();
    expect(container.querySelector(".thread-row__chip--unpushed")).toBeNull();
  });

  it("does not render degenerate +0/-0 dirty stats", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitWorkingState: {
          dirtyFiles: 1,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 1,
          unpushedCommits: 0,
        },
      },
    });

    const dirtyChip = container.querySelector(".thread-row__chip--dirty");
    expect(dirtyChip).toHaveTextContent("1 new");
    expect(dirtyChip).not.toHaveTextContent("+0");
    expect(dirtyChip).not.toHaveTextContent("-0");
  });

  it("renders a solid-accent Scheduled chip when the thread has a scheduled message", () => {
    const { container } = renderRow({
      queuedMessageThreadKeys: { "codex:thread-chips": "scheduled" },
    });
    const chip = container.querySelector(".thread-row__chip--scheduled");
    expect(chip).not.toBeNull();
    expect(chip).toHaveTextContent("Scheduled");
    expect(chip).toHaveAttribute(
      "aria-label",
      "A message is scheduled to send",
    );
    // The lower-priority variant must not also render.
    expect(container.querySelector(".thread-row__chip--queued")).toBeNull();
  });

  it("renders a softer Queued chip when the thread has a queued (non-scheduled) message", () => {
    const { container } = renderRow({
      queuedMessageThreadKeys: { "codex:thread-chips": "queued" },
    });
    const chip = container.querySelector(".thread-row__chip--queued");
    expect(chip).not.toBeNull();
    expect(chip).toHaveTextContent("Queued");
    expect(chip).toHaveAttribute("aria-label", "A message is queued to send");
    expect(container.querySelector(".thread-row__chip--scheduled")).toBeNull();
  });

  it("renders a danger-outlined Held chip when a queued message waits on the operator", () => {
    const { container } = renderRow({
      queuedMessageThreadKeys: { "codex:thread-chips": "held" },
    });
    const chip = container.querySelector(".thread-row__chip--held");
    expect(chip).not.toBeNull();
    expect(chip).toHaveTextContent("Held");
    expect(chip).toHaveClass("thread-row__chip--persistent");
    expect(chip).toHaveAttribute("aria-label", "A message is held");
    expect(chip?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector(".thread-row__chip--queued")).toBeNull();
    expect(container.querySelector(".thread-row__chip--scheduled")).toBeNull();
  });

  it("renders no pending-send chip when the thread has no queued message", () => {
    const { container } = renderRow({ queuedMessageThreadKeys: {} });
    expect(container.querySelector(".thread-row__chip--held")).toBeNull();
    expect(container.querySelector(".thread-row__chip--scheduled")).toBeNull();
    expect(container.querySelector(".thread-row__chip--queued")).toBeNull();
  });

  it("only keys the pending-send chip to the matching thread identity key", () => {
    const { container } = renderRow({
      queuedMessageThreadKeys: { "codex:some-other-thread": "scheduled" },
    });
    expect(container.querySelector(".thread-row__chip--scheduled")).toBeNull();
    expect(container.querySelector(".thread-row__chip--queued")).toBeNull();
  });

  it("renders no git working-state chips when the tree is clean and pushed", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
        },
      },
    });

    expect(container.querySelector(".thread-row__chip--dirty")).toBeNull();
    expect(container.querySelector(".thread-row__chip--unpushed")).toBeNull();
  });

  function remoteFederation(
    peerStatus: "connected" | "disconnected",
  ): NonNullable<NavigationThreadSummary["federation"]> {
    return {
      ref: {
        backend: "codex",
        target: { scope: "remote", instanceId: "peer-laptop" },
        threadId: baseThread.id,
      },
      instanceLabel: "Laptop",
      peerStatus,
      capabilities: [],
    };
  }

  it("shows an instance chip on remote-pinned rows in the main window", () => {
    const { container } = renderRow({
      thread: { ...baseThread, federation: remoteFederation("connected") },
    });

    expect(screen.getByLabelText("Runs on Laptop")).toBeInTheDocument();
    expect(container.querySelector(".thread-row.is-remote-offline")).toBeNull();
  });

  it("sizes the instance chip like the rest of the row's chips", () => {
    const { container } = renderRow({
      thread: { ...baseThread, federation: remoteFederation("connected") },
    });

    const instanceChip = screen.getByLabelText("Runs on Laptop");
    const backendChip = container.querySelector(".thread-row__chip--backend");
    expect(backendChip).not.toBeNull();

    // Pinned to a value, not just to each other: the resolver returns
    // `undefined` for a chip it can find no rule for, and two `undefined`s
    // compare equal — so a change that put the sizing somewhere this narrow
    // parser cannot see (an `@layer`/`@media` wrapper, a custom property)
    // would leave the comparison green with the bug back.
    expect(resolvedChipHeight(backendChip!)).toBe("20px");

    // The instance chip is the row's only piece of remote identity. Rendered
    // a size up from its neighbours it reads as a different KIND of chip —
    // and pushes the row taller than every local row beside it.
    expect(resolvedChipHeight(instanceChip)).toBe(
      resolvedChipHeight(backendChip!),
    );
  });

  it("gives every chip in the flow one height", () => {
    const { container } = renderRow({
      thread: {
        ...baseThread,
        federation: remoteFederation("connected"),
        messagingBindings: [telegramBinding],
        reactions: ["🙂"],
      },
    });

    const flow = container.querySelector(".thread-row__chips");
    expect(flow).not.toBeNull();

    const chips = Array.from(
      flow!.querySelectorAll(".chip, .thread-row__chip, .pr-chip"),
    );
    expect(chips.length).toBeGreaterThan(1);
    // The chip this test was written for has to be in the measured set —
    // otherwise the remaining chips agree at 20px on their own and the test
    // passes while measuring nothing about the instance chip.
    expect(chips.some((chip) => chip.classList.contains("chip--instance"))).toBe(
      true,
    );

    // Reported as class → height so a failure names the offending chip
    // instead of just proving the set has two members.
    const heights = Object.fromEntries(
      chips.map((chip) => [chip.className, resolvedChipHeight(chip)]),
    );
    expect(new Set(Object.values(heights))).toEqual(new Set(["20px"]));
  });

  it("dims a remote-pinned row while its owner is unreachable", () => {
    const { container } = renderRow({
      thread: { ...baseThread, federation: remoteFederation("disconnected") },
    });

    expect(
      container.querySelector(".thread-row.is-remote-offline"),
    ).not.toBeNull();
    // Dimmed, not dead: the row still selects (graceful disconnected state).
    expect(screen.getByLabelText("Runs on Laptop")).toBeInTheDocument();
  });
});
