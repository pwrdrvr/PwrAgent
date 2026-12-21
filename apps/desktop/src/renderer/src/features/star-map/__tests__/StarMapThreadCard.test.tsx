import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { StarMapThreadCard } from "../StarMapThreadCard";

const { renderChips } = vi.hoisted(() => ({ renderChips: vi.fn() }));
vi.mock("../../navigation/ThreadMetaChips", () => ({
  ThreadMetaChips: (props: unknown) => {
    renderChips(props);
    return null;
  },
}));

type CardProps = ComponentProps<typeof StarMapThreadCard>;

function cardProps(): CardProps {
  return {
    thread: {
      id: "fixture",
      source: "codex",
      title: "Fixture",
      titleSource: "derived",
      linkedDirectories: [],
      inbox: { inInbox: false },
    } as NavigationThreadSummary,
    cardKey: "local::codex:fixture",
    baseSlot: { dx: 10, dy: 20 },
    offset: { dx: 2, dy: 3 },
    width: 200,
    stackIndex: 1,
    cardFields: {
      provider: false,
      branch: false,
      primaryDirectory: false,
      secondaryDirectories: false,
      terminalPullRequests: false,
    },
    onOpen: vi.fn(),
    onToggleSelect: vi.fn(),
    menuActions: [{ key: "action", label: "Fixture action", onSelect: vi.fn() }],
    drag: {
      detentRadius: 10000,
      scale: 1,
      snap: vi.fn((offset) => ({ ...offset, guides: [] })),
      onGuidesChange: vi.fn(),
      onGroupDelta: vi.fn(),
      onGroupCommit: vi.fn(),
      onCommitOffset: vi.fn(),
    },
  };
}

describe("StarMapThreadCard render boundary", () => {
  beforeEach(() => renderChips.mockClear());

  it("skips unchanged content while open, selection, menu and drag use the latest closures", async () => {
    const initial = cardProps();
    const { container, rerender } = render(<StarMapThreadCard {...initial} />);
    const latest = { ...cardProps(), thread: initial.thread };
    rerender(<StarMapThreadCard {...latest} />);
    expect(renderChips).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Open thread: Fixture" }));
    expect(latest.onOpen).toHaveBeenCalledWith(initial.thread);
    expect(initial.onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Fixture" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fixture action" }));
    expect(latest.menuActions![0].onSelect).toHaveBeenCalledOnce();
    expect(initial.menuActions![0].onSelect).not.toHaveBeenCalled();

    const shell = container.querySelector<HTMLElement>("[data-card-key]")!;
    fireEvent.pointerDown(shell, { button: 0, shiftKey: true });
    expect(latest.onToggleSelect).toHaveBeenCalledOnce();
    expect(initial.onToggleSelect).not.toHaveBeenCalled();
    fireEvent.pointerDown(shell, { button: 0, clientX: 100, clientY: 100 });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 120, clientY: 110 });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 110 });
    expect(latest.drag!.snap).toHaveBeenCalled();
    expect(latest.drag!.onGuidesChange).toHaveBeenCalled();
    expect(latest.drag!.onGroupDelta).toHaveBeenCalledWith({ dx: 20, dy: 10 });
    expect(latest.drag!.onGroupCommit).toHaveBeenCalledWith({ dx: 20, dy: 10 });
    expect(latest.drag!.onCommitOffset).toHaveBeenCalledWith({ dx: 22, dy: 13 });
    expect(initial.drag!.snap).not.toHaveBeenCalled();
    expect(initial.drag!.onCommitOffset).not.toHaveBeenCalled();
  });

  it("updates geometry, selection, data, fields and menu capabilities", () => {
    const initial = cardProps();
    const { container, rerender } = render(<StarMapThreadCard {...initial} />);
    rerender(<StarMapThreadCard {...initial} baseSlot={{ dx: 30, dy: 40 }} selected />);
    const shell = container.querySelector<HTMLElement>("[data-card-key]")!;
    expect(shell.style.left).toBe("32px");
    expect(shell.style.top).toBe("43px");
    expect(shell.className).toContain("star-map-card-shell--selected");
    expect(renderChips).toHaveBeenCalledTimes(2);

    rerender(<StarMapThreadCard {...initial}
      thread={{ ...initial.thread, title: "Changed" }}
      cardFields={{ ...initial.cardFields, provider: true }}
      menuActions={[{ key: "action", label: "Changed action", disabled: true, onSelect: vi.fn() }]}
    />);
    expect(screen.getByRole("button", { name: "Open thread: Changed" })).toBeTruthy();
    expect(renderChips.mock.lastCall![0].chipVisibility.provider).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Changed" }));
    expect((screen.getByRole("menuitem", {
      name: "Changed action",
    }) as HTMLButtonElement).disabled).toBe(true);
    expect(renderChips).toHaveBeenCalledTimes(3);
  });

  it("does not hide scale or handler availability changes", async () => {
    const initial = cardProps();
    const { container, rerender } = render(<StarMapThreadCard {...initial} />);
    rerender(<StarMapThreadCard {...initial}
      onToggleSelect={undefined}
      drag={{ ...initial.drag!, scale: 2 }}
    />);
    expect(renderChips).toHaveBeenCalledTimes(2);
    const shell = container.querySelector<HTMLElement>("[data-card-key]")!;
    fireEvent.pointerDown(shell, { button: 0, shiftKey: true, clientX: 100, clientY: 100 });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 120, clientY: 110 });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 110 });
    expect(initial.onToggleSelect).not.toHaveBeenCalled();
    expect(initial.drag!.onCommitOffset).toHaveBeenCalledWith({ dx: 12, dy: 8 });
  });
});

describe("StarMapThreadCard stacked pull request visibility", () => {
  function stackedFixture(options: { includeUnheldOpen?: boolean; includeMerged?: boolean } = {}) {
    const heldOpen: PrSummary = {
      provider: "github.com",
      org: "example",
      repo: "greenhouse",
      number: 5691,
      url: "https://github.com/example/greenhouse/pull/5691",
      title: "feat(sensor): supervise gateway handoffs",
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "conflicting",
      baseRefName: "sensor/base",
      headRefName: "sensor/supervisor",
    };
    const unheldOpen: PrSummary = {
      provider: "github.com",
      org: "example",
      repo: "greenhouse",
      number: 5689,
      url: "https://github.com/example/greenhouse/pull/5689",
      title: "feat(sensor): base calibration",
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      baseRefName: "main",
      headRefName: "sensor/base",
    };
    const merged: PrSummary = {
      provider: "github.com",
      org: "example",
      repo: "greenhouse",
      number: 5688,
      url: "https://github.com/example/greenhouse/pull/5688",
      title: "feat(sensor): earlier merged change",
      state: "merged",
      lifecycleState: "merged",
    };
    const stack: StackSummary = {
      key: "greenhouse-stack",
      name: "sensor/base",
      repository: "github.com:example/greenhouse",
      trunk: "main",
      inferred: false,
      layers: [
        {
          branch: "sensor/base",
          parent: "main",
          health: "in_sync",
          role: "holder",
          pullRequest: { number: unheldOpen.number, lifecycleState: "open" },
          thread: { key: "codex:base", title: "Base" },
        },
        {
          branch: "sensor/supervisor",
          parent: "sensor/base",
          health: "held",
          heldBy: { branch: "sensor/base", number: unheldOpen.number, reason: "CI running" },
          role: "holder",
          pullRequest: { number: heldOpen.number, lifecycleState: "open" },
          thread: { key: "codex:fixture", title: "Fixture" },
        },
      ],
    };
    const prs: PrSummary[] = [
      ...(options.includeMerged ? [merged] : []),
      ...(options.includeUnheldOpen ? [unheldOpen] : []),
      heldOpen,
    ];
    const stackMemberships = [
      ...(options.includeUnheldOpen ? [compactStackMembership(stack, 1, true)!] : []),
      compactStackMembership(stack, 2, true)!,
    ];
    return { heldOpen, unheldOpen, merged, prs, stackMemberships };
  }

  it.each([false, true])(
    "keeps a held open stacked PR visible with its warning tag (terminalPullRequests: %s)",
    (terminalPullRequests) => {
      const { heldOpen, merged, prs, stackMemberships } = stackedFixture({ includeMerged: true });
      const base = cardProps();
      const { container } = render(
        <StarMapThreadCard
          {...base}
          cardFields={{ ...base.cardFields, terminalPullRequests }}
          thread={{ ...base.thread, prs, stackMemberships }}
        />,
      );
      const chipUrls = [...container.querySelectorAll("[data-pr-url]")]
        .map((node) => node.getAttribute("data-pr-url"));
      expect(chipUrls).toEqual(terminalPullRequests ? [merged.url, heldOpen.url] : [heldOpen.url]);
      const tag = screen.getByRole("button", { name: "Stack position 2 of 2 for #5691" });
      expect(tag.getAttribute("data-warning")).toBe("true");
    },
  );

  it("shows both unheld and held open stack layers on a multi-layer thread card", () => {
    const { heldOpen, unheldOpen, prs, stackMemberships } = stackedFixture({ includeUnheldOpen: true });
    const base = cardProps();
    const { container } = render(
      <StarMapThreadCard
        {...base}
        thread={{ ...base.thread, prs, stackMemberships }}
      />,
    );
    const chipUrls = [...container.querySelectorAll("[data-pr-url]")]
      .map((node) => node.getAttribute("data-pr-url"));
    expect(chipUrls).toEqual([unheldOpen.url, heldOpen.url]);
    expect(screen.getByRole("button", { name: "Stack position 1 of 2 for #5689" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stack position 2 of 2 for #5691" }).getAttribute("data-warning")).toBe("true");
  });

  it("keeps a reopened PR (lifecycleState open with stale state closed) visible and distinguishes same org/repo across providers", () => {
    const reopenedGithub: PrSummary = {
      provider: "github.com",
      org: "example",
      repo: "greenhouse",
      number: 42,
      url: "https://github.com/example/greenhouse/pull/42",
      state: "closed",
      lifecycleState: "open",
    };
    const sameNumberGitlab: PrSummary = {
      provider: "gitlab.com",
      org: "example",
      repo: "greenhouse",
      number: 42,
      url: "https://gitlab.com/example/greenhouse/-/merge_requests/42",
      state: "passing",
      lifecycleState: "open",
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const base = cardProps();
      const { container, rerender } = render(
        <StarMapThreadCard
          {...base}
          thread={{ ...base.thread, prs: [reopenedGithub, sameNumberGitlab] }}
        />,
      );
      const chipUrls = [...container.querySelectorAll("[data-pr-url]")]
        .map((node) => node.getAttribute("data-pr-url"));
      expect(chipUrls).toEqual([reopenedGithub.url, sameNumberGitlab.url]);
      const duplicateKeyLogged = errorSpy.mock.calls.some(
        ([first]) => typeof first === "string" && first.includes("Encountered two children with the same key"),
      );
      expect(duplicateKeyLogged).toBe(false);

      // Removing the first PR keeps the second PR's chip cleanly rendered.
      rerender(
        <StarMapThreadCard
          {...base}
          thread={{ ...base.thread, prs: [sameNumberGitlab] }}
        />,
      );
      expect([...container.querySelectorAll("[data-pr-url]")].map((node) => node.getAttribute("data-pr-url")))
        .toEqual([sameNumberGitlab.url]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
