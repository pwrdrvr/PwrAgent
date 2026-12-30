import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerPendingRequestNotification,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  type PendingRequestAction,
} from "@pwragent/shared/pending-request-response";
import * as pendingApprovalModel from "@pwragent/shared/pending-approval-model";
import { PendingApprovalCard } from "../PendingApprovalCard";
import { TranscriptList } from "../TranscriptList";

afterEach(() => {
  cleanup();
});

function renderApprovalCard(
  request: AppServerPendingRequestNotification,
  options: {
    directoryPaths?: string[];
    copyText?: (text: string) => Promise<void>;
    onRespond?: (action: PendingRequestAction) => void;
  } = {},
) {
  const actions = buildPendingRequestActions(request);
  const context = buildPendingRequestApprovalContext(request, {
    directoryPaths: options.directoryPaths,
  });
  const onRespond = options.onRespond ?? vi.fn<(action: PendingRequestAction) => void>();
  const rendered = render(
    <PendingApprovalCard
      actions={actions}
      context={context}
      desktopApi={options.copyText ? { copyText: options.copyText } : undefined}
      directoryPaths={options.directoryPaths}
      request={request}
      onRespond={onRespond}
    />,
  );
  return { ...rendered, actions, onRespond };
}

describe("PendingApprovalCard", () => {
  it("renders a compact deduplicated ACP command approval with cwd context and no raw RPC method", () => {
    const { container } = renderApprovalCard(
      {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-acp-1",
          prompt: "Antigravity wants to run execute: pnpm test apps/desktop/src/main/__tests__/acp-client.test.ts",
          reason: "Antigravity wants to run execute: pnpm test apps/desktop/src/main/__tests__/acp-client.test.ts",
          command: "pnpm test apps/desktop/src/main/__tests__/acp-client.test.ts",
          cwd: "/repo/pwragent/apps/desktop",
          acpPermissionOptions: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      },
      { directoryPaths: ["/repo/pwragent"] },
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(within(card).getByText("Antigravity wants to run a command")).toBeInTheDocument();
    expect(within(card).getByText("apps/desktop")).toHaveAttribute(
      "data-tooltip",
      "/repo/pwragent/apps/desktop",
    );
    expect(card.textContent).not.toContain("item/commandExecution/requestApproval");
    expect(card.textContent).not.toContain("execute:");
    expect(within(card).queryByText("Command:")).not.toBeInTheDocument();
    expect(container.querySelector(".transcript-codeblock__header")).toBeNull();

    const code = container.querySelector(".transcript-request pre code");
    expect(code).toHaveTextContent("pnpm test apps/desktop/src/main/__tests__/acp-client.test.ts");
    // The command appears exactly once in the entire card.
    const matches = card.textContent?.match(/pnpm test apps\/desktop\/src\/main\/__tests__\/acp-client\.test\.ts/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it("renders distinct Codex reason text, security warnings, and copies the command", async () => {
    const copyText = vi.fn(async () => undefined);
    renderApprovalCard(
      {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-warn-1",
          prompt: "Needs network access to query the npm registry.\n\nSecurity warning: Runs outside the sandbox.",
          command: "npm view pwragent version",
        },
      },
      { copyText },
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(card).toHaveClass("transcript-request--risk");
    expect(within(card).getByText("Run command")).toBeInTheDocument();
    expect(within(card).getByText("Needs network access to query the npm registry.")).toBeInTheDocument();
    expect(within(card).getByRole("alert")).toHaveTextContent("Runs outside the sandbox.");

    fireEvent.click(within(card).getByRole("button", { name: "Copy command" }));
    expect(copyText).toHaveBeenCalledWith("npm view pwragent version");
    expect(await within(card).findByRole("button", { name: "Copied command" })).toBeInTheDocument();
  });

  it("caps long multi-line commands with an expand/collapse toggle", () => {
    const longCommand = Array.from({ length: 8 }, (_, index) => `echo "line ${index + 1}"`).join("\n");
    const { container } = renderApprovalCard({
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-long-1",
        command: longCommand,
      },
    });

    const pre = container.querySelector(".transcript-request__command-pre");
    expect(pre).toHaveClass("transcript-request__command-pre--capped");

    const toggle = screen.getByRole("button", { name: "Show all 8 lines" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    expect(pre).not.toHaveClass("transcript-request__command-pre--capped");
    expect(screen.getByRole("button", { name: "Collapse" })).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps primary actions on one compact row and puts prefix grants in an accessible More menu", () => {
    const onRespond = vi.fn();
    renderApprovalCard(
      {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-prefix-1",
          command: "python -m unittest package.tests.test_first",
          availableDecisions: [
            "accept",
            {
              acceptWithExecpolicyAmendment: {
                execpolicy_amendment: ["python", "-m", "unittest", "package.tests.test_first"],
              },
            },
            "cancel",
          ],
        },
      },
      { onRespond },
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    const inlineButtons = within(card).getAllByRole("button");
    // Primary action leads the action row (after the copy button).
    const actionRow = card.querySelector(".transcript-request__actions")!;
    const rowButtons = within(actionRow as HTMLElement).getAllByRole("button");
    expect(rowButtons.map((button) => button.textContent)).toEqual([
      "Approve once",
      "Decline",
      "Cancel turn",
      "More",
    ]);
    expect(rowButtons[0]).toHaveClass("button--primary");
    expect(inlineButtons.length).toBeGreaterThanOrEqual(4);

    const moreTrigger = within(actionRow as HTMLElement).getByRole("button", { name: "More" });
    fireEvent.click(moreTrigger);

    const menu = screen.getByRole("menu", { name: "More approval choices" });
    const prefixItem = within(menu).getByRole("menuitem", {
      name: "Always allow prefix: python -m unittest package.tests.test_first",
    });
    expect(prefixItem.querySelector(".transcript-request__menu-item-label")).toHaveTextContent(
      "Always allow prefix",
    );
    expect(prefixItem.querySelector(".transcript-request__menu-item-detail")).toHaveTextContent(
      "python -m unittest package.tests.test_first",
    );

    fireEvent.click(prefixItem);
    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "accept_with_execpolicy_amendment" }),
    );
    expect(screen.queryByRole("menu", { name: "More approval choices" })).not.toBeInTheDocument();
  });

  it("renders structured facts and diff disclosures for file-change approvals", () => {
    renderApprovalCard(
      {
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-file-1",
          reason: "Write access is required.",
          grantRoot: "/repo/pwragent",
          changes: [
            {
              path: "/repo/pwragent/src/index.ts",
              kind: {
                type: "update",
                unified_diff: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
              },
            },
          ],
        },
      },
      { directoryPaths: ["/repo/pwragent"] },
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(within(card).getByText("Edit file")).toBeInTheDocument();
    expect(card.textContent).not.toContain("item/fileChange/requestApproval");
    expect(within(card).getByText("Write access is required.")).toBeInTheDocument();
    expect(within(card).getByText("src/index.ts")).toBeInTheDocument();
    expect(within(card).getByText("Write root")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Hide diff/ })).toBeInTheDocument();
  });

  it("closes the overflow menu on Escape and returns focus to the More trigger", () => {
    renderApprovalCard({
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-esc-1",
        command: "pnpm test",
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } },
          "cancel",
        ],
      },
    });

    const moreTrigger = screen.getByRole("button", { name: "More" });
    fireEvent.click(moreTrigger);
    const menu = screen.getByRole("menu", { name: "More approval choices" });
    expect(menu).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "More approval choices" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(moreTrigger);
  });

  it("deduplicates Claude Bash boilerplate and surfaces network targets cleanly", () => {
    renderApprovalCard({
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-claude-1",
        toolName: "Bash",
        reason: "Claude requests permission to use Bash.",
        command: "curl https://api.github.com/repos/pwrdrvr/PwrAgent",
        networkApprovalContext: {
          protocol: "https",
          host: "api.github.com",
        },
      },
    });

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(within(card).getByText("Claude wants to run a command")).toBeInTheDocument();
    expect(within(card).queryByText("Claude requests permission to use Bash.")).not.toBeInTheDocument();
    expect(within(card).getAllByText("https://api.github.com").length).toBeGreaterThanOrEqual(1);
  });

  it("resets expanded command and More menu state when switching threads whose ACP requestIds collide", () => {
    const longCommand = Array.from({ length: 8 }, (_, index) => `echo line-${index + 1}`).join("\n");
    const makeProps = (threadId: string) => {
      const request: AppServerPendingRequestNotification = {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId: `turn-${threadId}`,
          requestId: "0",
          command: longCommand,
          availableDecisions: [
            "accept",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["echo", "line-1"] } },
            "cancel",
          ],
        },
      };
      return {
        actions: buildPendingRequestActions(request),
        context: undefined,
        request,
      };
    };

    const { rerender } = render(<PendingApprovalCard {...makeProps("thread-a")} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 8 lines" }));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("button", { name: "Collapse" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menu", { name: "More approval choices" })).toBeInTheDocument();

    // Switching to thread-b with the same requestId "0" must reset both states.
    rerender(<PendingApprovalCard {...makeProps("thread-b")} />);
    expect(screen.getByRole("button", { name: "Show all 8 lines" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("menu", { name: "More approval choices" })).not.toBeInTheDocument();
  });

  it("does not resurrect an open More menu after busy transitions back to idle", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-busy-1",
        command: "pnpm test",
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["pnpm", "test"] } },
          "cancel",
        ],
      },
    };
    const actions = buildPendingRequestActions(request);
    const { rerender } = render(
      <PendingApprovalCard actions={actions} busy={false} context={undefined} request={request} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menu", { name: "More approval choices" })).toBeInTheDocument();

    rerender(
      <PendingApprovalCard actions={actions} busy={true} context={undefined} request={request} />,
    );
    expect(screen.queryByRole("menu", { name: "More approval choices" })).not.toBeInTheDocument();

    // Even if submission fails and busy clears, the menu must stay closed.
    rerender(
      <PendingApprovalCard actions={actions} busy={false} context={undefined} request={request} />,
    );
    expect(screen.queryByRole("menu", { name: "More approval choices" })).not.toBeInTheDocument();
  });

  it("keeps command approval projection O(1) across unrelated streaming activity updates and fresh directoryPaths arrays", () => {
    const spy = vi.spyOn(pendingApprovalModel, "buildPendingApprovalViewModel");
    try {
      const entries: AppServerThreadEntry[] = [
        { type: "message", id: "msg-1", role: "user", text: "Run checks" },
      ];
      const pendingRequest: AppServerPendingRequestNotification = {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-scale-1",
          command: "pnpm test",
          cwd: "/repo/app",
          additionalPermissions: {
            macos: { accessibility: true },
          },
        },
      };
      const { rerender } = render(
        <TranscriptList
          directoryPaths={["/repo/app"]}
          entries={entries}
          loading={false}
          loadingMore={false}
          pendingRequest={pendingRequest}
          threadId="thread-1"
          onLoadOlder={async () => undefined}
        />,
      );

      for (let delta = 1; delta <= 15; delta += 1) {
        rerender(
          <TranscriptList
            directoryPaths={["/repo/app"]}
            entries={entries}
            loading={false}
            loadingMore={false}
            pendingActivityEntry={{
              type: "activity",
              id: "act-live",
              summary: `Step ${delta}`,
              status: "in_progress",
              details: [],
            }}
            pendingRequest={pendingRequest}
            threadId="thread-1"
            onLoadOlder={async () => undefined}
          />,
        );
      }

      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("falls back to transcript activity inference when file-change request carries empty changes array", () => {
    const entries: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "act-file-1",
        summary: "Edit file",
        status: "in_progress",
        turn: { id: "turn-1" },
        details: [
          {
            id: "item-1",
            kind: "write",
            label: "Update src/index.ts",
            path: "/repo/app/src/index.ts",
            fileDiff: {
              kind: "update",
              additions: 1,
              removals: 1,
              diff: "@@ -1 +1 @@\n-old\n+new\n",
            },
          },
        ],
      },
    ];
    const pendingRequest: AppServerPendingRequestNotification = {
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        requestId: "req-empty-changes",
        changes: [],
      },
    };

    render(
      <TranscriptList
        directoryPaths={["/repo/app"]}
        entries={entries}
        loading={false}
        loadingMore={false}
        pendingRequest={pendingRequest}
        threadId="thread-1"
        onLoadOlder={async () => undefined}
      />,
    );

    expect(screen.getByText("src/index.ts")).toBeInTheDocument();
  });

  it("keeps embedded _pwragentApprovalContext file-change approvals O(1) across streaming deltas", () => {
    const spy = vi.spyOn(pendingApprovalModel, "buildPendingApprovalViewModel");
    try {
      const entries: AppServerThreadEntry[] = [
        { type: "message", id: "msg-1", role: "user", text: "Edit file" },
      ];
      const pendingRequest: AppServerPendingRequestNotification = {
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-embedded-files",
          _pwragentApprovalContext: {
            files: [
              {
                path: "/repo/app/src/config.ts",
                action: "update",
                diff: "@@ -1 +1 @@\n-a\n+b\n",
              },
            ],
          },
        },
      };

      const { rerender } = render(
        <TranscriptList
          directoryPaths={["/repo/app"]}
          entries={entries}
          loading={false}
          loadingMore={false}
          pendingRequest={pendingRequest}
          threadId="thread-1"
          onLoadOlder={async () => undefined}
        />,
      );

      for (let delta = 1; delta <= 10; delta += 1) {
        rerender(
          <TranscriptList
            directoryPaths={["/repo/app"]}
            entries={entries}
            loading={false}
            loadingMore={false}
            pendingActivityEntry={{
              type: "activity",
              id: "act-live",
              summary: `Streaming ${delta}`,
              status: "in_progress",
              details: [],
            }}
            pendingRequest={pendingRequest}
            threadId="thread-1"
            onLoadOlder={async () => undefined}
          />,
        );
      }

      expect(screen.getByText("src/config.ts")).toBeInTheDocument();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("visibly displays the command prefix when an execpolicy amendment is the inline primary action", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-prefix-primary",
        command: "pnpm --filter @pwragent/desktop test",
        availableDecisions: [
          {
            acceptWithExecpolicyAmendment: {
              execpolicy_amendment: ["pnpm", "--filter", "@pwragent/desktop"],
            },
          },
          "decline",
          "cancel",
        ],
      },
    };

    render(
      <PendingApprovalCard
        actions={buildPendingRequestActions(request)}
        context={undefined}
        request={request}
      />,
    );

    const primaryButton = screen.getByRole("button", {
      name: /Always allow prefix: pnpm --filter @pwragent\/desktop/i,
    });
    expect(primaryButton).toHaveTextContent("Always allow prefix");
    expect(primaryButton).toHaveTextContent("pnpm --filter @pwragent/desktop");
  });

  it("uses 'Show full command' instead of 'Show all 1 lines' for long single-line commands", () => {
    const longSingleLineCommand = `pnpm exec vitest run ${"apps/desktop/src/example.test.ts ".repeat(16).trim()}`;
    const singleLineRequest: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-long-single-line",
        command: longSingleLineCommand,
      },
    };

    const { rerender } = render(
      <PendingApprovalCard
        actions={buildPendingRequestActions(singleLineRequest)}
        context={undefined}
        request={singleLineRequest}
      />,
    );

    expect(screen.getByRole("button", { name: "Show full command" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show all 1 lines/i })).not.toBeInTheDocument();

    const multiLineRequest: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-multi-line",
        command: ["echo 1", "echo 2", "echo 3", "echo 4", "echo 5", "echo 6"].join("\n"),
      },
    };

    rerender(
      <PendingApprovalCard
        actions={buildPendingRequestActions(multiLineRequest)}
        context={undefined}
        request={multiLineRequest}
      />,
    );

    expect(screen.getByRole("button", { name: "Show all 6 lines" })).toBeInTheDocument();
  });

  it("highlights sandbox-bypass command approvals with risk styling, alert warning, blocked path, and additional permissions", () => {
    renderApprovalCard(
      {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-bypass-1",
          prompt: "Antigravity wants to run a command",
          reason: "Antigravity wants to run a command",
          command: ".local/bench/target/release/profile_tree /",
          bypassSandbox: true,
          blockedPath: "/",
          additionalPermissions: {
            fileSystem: {
              read: ["/repo/pwragent/docs"],
              write: ["/tmp/bench-out"],
            },
            network: { enabled: true },
          },
          acpPermissionOptions: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      },
      { directoryPaths: ["/repo/pwragent"] },
    );

    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(card).toHaveClass("transcript-request--risk");
    expect(within(card).getByText("Antigravity wants to run a command")).toBeInTheDocument();
    expect(within(card).getByRole("alert")).toHaveTextContent(
      "Requested to run outside the sandbox.",
    );
    const facts = card.querySelector(".transcript-request__facts") as HTMLElement;
    expect(within(facts).getByText("Path")).toBeInTheDocument();
    expect(within(facts).getByText("/")).toBeInTheDocument();
    expect(within(facts).getByText("Read access")).toBeInTheDocument();
    expect(within(facts).getByText("docs")).toBeInTheDocument();
    expect(within(facts).getByText("Write access")).toBeInTheDocument();
    expect(within(facts).getByText("/tmp/bench-out")).toBeInTheDocument();
    expect(within(facts).getByText("Network")).toBeInTheDocument();
    expect(within(facts).getByText("allowed")).toBeInTheDocument();
  });
});

describe("PendingApprovalCard sub-agent attribution", () => {
  function workerRequest(subAgent: unknown): AppServerPendingRequestNotification {
    return {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "parent-thread",
        requestId: "worker-req",
        command: "cargo test -p indexer",
        cwd: "/repo/indexer",
        // Arrives over IPC or Federation: the card must survive any shape.
        subAgent: subAgent as never,
      },
    };
  }

  it("names a Codex worker, opens its transcript, and answers on the parent's request", () => {
    const request = workerRequest({
      kind: "codex-native", threadId: "worker-thread-0042", label: "Ramanujan", role: "explorer",
    });
    const actions = buildPendingRequestActions(request);
    const onRespond = vi.fn<(action: PendingRequestAction) => void>();
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true as const }));
    render(
      <PendingApprovalCard
        actions={actions}
        context={buildPendingRequestApprovalContext(request, {})}
        desktopApi={{ openSubAgentTranscriptWindow }}
        request={request}
        onRespond={onRespond}
      />,
    );
    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(within(card).getByText("Asked by sub-agent")).toBeInTheDocument();
    expect(within(card).getByText("Ramanujan")).toBeInTheDocument();
    expect(within(card).getByText("explorer")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "Open sub-agent Ramanujan" }));
    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "codex", threadId: "worker-thread-0042", title: "Ramanujan",
    });
    expect(onRespond).not.toHaveBeenCalled();

    // Approve and Deny answer the request the card shows; routing back to the
    // worker happens in main by request id.
    for (const decision of ["accept", "decline"] as const) {
      const action = actions.find((entry) => entry.decision === decision)!;
      fireEvent.click(within(card).getByRole("button", { name: action.label }));
      expect(onRespond).toHaveBeenLastCalledWith(action);
    }
  });

  it("names a Claude sub-agent without a transcript button", () => {
    renderApprovalCard(workerRequest({ kind: "claude", label: "Survey the API surface", role: "Explore" }));
    const card = screen.getByRole("group", { name: "Pending approval" });
    expect(within(card).getByText("Survey the API surface")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Open sub-agent/u })).not.toBeInTheDocument();
  });

  it("says a sub-agent asked even when nothing names it, and ignores a malformed origin", () => {
    renderApprovalCard(workerRequest({ kind: "claude" }));
    expect(screen.getByText("Asked by a sub-agent")).toBeInTheDocument();
    cleanup();
    renderApprovalCard(workerRequest({ kind: "handoff", label: "Not a sub-agent" }));
    expect(screen.queryByText(/Asked by/u)).not.toBeInTheDocument();
    cleanup();
    renderApprovalCard(workerRequest(undefined));
    expect(screen.queryByText(/Asked by/u)).not.toBeInTheDocument();
  });
});
