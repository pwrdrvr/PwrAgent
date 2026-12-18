import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadActivityDetail } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { TranscriptDisclosures } from "../transcript-disclosure-state";
import { TranscriptActivity } from "../TranscriptActivity";
import { buildLiveActivityEntry, buildLiveToolDetails } from "../live-transcript-activity";

describe("TranscriptActivity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders a live tool script's original lines in the expanded invocation", () => {
    const command = "if true; then\n  echo ok\nfi";
    const entry = buildLiveActivityEntry({
      id: "script",
      details: buildLiveToolDetails({
        id: "script",
        type: "commandExecution",
        status: "completed",
        command,
        commandSource: "tool",
      }),
    });

    render(<TranscriptActivity entry={entry} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));

    expect(screen.getByLabelText("Invocation").textContent).toBe(command);
    expect(screen.getByText("3 lines")).toBeInTheDocument();
  });

  it.each(["read_thread", "send_message_to_thread", "watch_thread_pull_request"])(
    "keeps a script starting with ./%s in a collapsed command row",
    (tool) => {
      const command = `./${tool}\necho done`;
      const entry = buildLiveActivityEntry({
        id: "script",
        details: buildLiveToolDetails({
          id: "script", type: "commandExecution", status: "completed", command,
          commandSource: "tool", data: { output: '{"error":{"message":"sample"}}' },
        }),
      });

      render(<TranscriptActivity entry={entry} />);

      expect(screen.queryByLabelText("Invocation")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.getByLabelText("Invocation").textContent).toBe(command);
    },
  );

  it("recognizes a live ACP thread tool from its explicit identity", () => {
    const entry = buildLiveActivityEntry({
      id: "read-thread",
      details: buildLiveToolDetails({
        id: "read-thread",
        type: "commandExecution",
        status: "completed",
        command: 'pwragent/read_thread\n{\n  "threadId": "sample-thread"\n}',
        commandToolName: "pwragent/read_thread",
        commandActions: [{ type: "unknown", name: "pwragent/read_thread" }],
        commandSource: "tool",
      }),
    });

    render(<TranscriptActivity entry={entry} />);

    expect(screen.getByRole("button", { name: "Read thread" })).toBeInTheDocument();
    expect(screen.getByText("#sample-thread")).toBeInTheDocument();
  });

  it("shows unavailable tool images as text without loading them", () => {
    render(
      <TranscriptActivity
        entry={{
          type: "activity",
          id: "tool-images",
          summary: "Screenshot",
          details: [{
            id: "tool-images:detail",
            kind: "read",
            label: "Screenshot",
            images: [
              { type: "image", url: "pwrsnap://capture/cap_1/composite", unavailableReason: "Session ended." },
              { type: "image", url: "http://127.0.0.1:51729/media?grant=old&signature=old" },
              { type: "image", url: "data:image/png;base64,AQID", alt: "Shown" },
            ],
          }],
        }}
      />,
    );

    expect(screen.getByText("Session ended.")).toBeInTheDocument();
    expect(screen.getByText("PwrSnap image unavailable.")).toBeInTheDocument();
    expect(document.querySelectorAll("img")).toHaveLength(1);
    expect(screen.getByAltText("Shown")).toBeInTheDocument();
  });

  it.each([false, true])("renders a title-only tool once without an empty expansion (command: %s)", (withCommand) => {
    render(
      <TranscriptActivity
        expanded
        entry={{
          type: "activity",
          id: "tool-1",
          summary: "use_tool",
          details: [{
            id: "tool-1:detail",
            kind: "command",
            label: "use_tool",
            ...(withCommand ? { command: { displayCommand: "use_tool", source: "tool" as const } } : {}),
          }],
        }}
      />,
    );

    expect(screen.getAllByText("use_tool")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "use_tool" })).not.toBeInTheDocument();
  });

  it.each<Partial<AppServerThreadActivityDetail>>([
    { command: { displayCommand: 'use_tool\n{"query":"Fixture"}', source: "tool" } },
    { command: { displayCommand: "use_tool", source: "tool", output: "Done" } },
    { command: { displayCommand: "use_tool", source: "shell" } },
    { path: "/repo/fixture.ts" },
    { markdown: "Additional tool information" },
    { url: "https://example.com/fixture" },
    { status: "failed" },
  ])("keeps expansion when a repeated label has additional data: %j", (detail) => {
    render(
      <TranscriptActivity
        entry={{
          type: "activity",
          id: "tool-1",
          summary: "use_tool",
          details: [{ id: "tool-1:detail", kind: "command", label: "use_tool", ...detail }],
        }}
      />,
    );

    expect(screen.getByRole("button", { name: "use_tool" })).toHaveAttribute("aria-expanded", "false");
  });

  it.each(([
    ["failed", "Failed"],
    ["cancelled", "Cancelled"],
    ["in_progress", "Running"],
    ["completed", "Done"],
  ] as const).flatMap(([status, label]) =>
    [false, true].map((withCommand) => ({ status, label, withCommand })),
  ))("keeps a title-only live tool's $status status accessible (command: $withCommand)", ({ status, label, withCommand }) => {
    const entry = buildLiveActivityEntry({
      id: "tool-1",
      details: [{
        id: "tool-1:detail",
        kind: "command",
        label: "use_tool",
        status,
        ...(withCommand ? { command: { displayCommand: "use_tool", source: "tool" as const } } : {}),
      }],
    });
    expect(entry.status).toBe(status);
    render(<TranscriptActivity entry={entry} />);

    const toggle = screen.getByRole("button", { name: "use_tool" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(withCommand && status === "completed" ? "Success" : label)).toBeInTheDocument();
  });

  it("shows a direct activity path relative to the longest thread directory", async () => {
    const copyText = vi.fn(async () => undefined);
    const absolutePath =
      "/Users/fixture-user/.pwragent/worktrees/ms2ai7od/PwrAgnt/apps/desktop/src/main/acp/acp-runtime-capabilities.ts";
    const label = `Read \`${absolutePath}\``;

    render(
      <TranscriptActivity
        desktopApi={{ copyText }}
        directoryPaths={[
          "/Users/fixture-user/pwrdrvr/PwrAgnt",
          "/Users/fixture-user/.pwragent/worktrees/ms2ai7od/PwrAgnt",
        ]}
        entry={{
          type: "activity",
          id: "read-1",
          summary: label,
          details: [
            {
              id: "read-1:detail",
              kind: "read",
              label,
              path: absolutePath,
              command: {
                displayCommand: label,
                source: "tool",
                output: "Read 80 lines",
              },
            },
          ],
        }}
      />,
    );

    const displayLabel =
      "Read `apps/desktop/src/main/acp/acp-runtime-capabilities.ts`";
    const toggle = screen.getByRole("button", { name: displayLabel });
    expect(toggle).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy activity" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(`${label}\n${label}`);
    });

    fireEvent.click(toggle);

    expect(screen.getByTitle(absolutePath)).toHaveTextContent(
      "apps/desktop/src/main/acp/acp-runtime-capabilities.ts",
    );
    expect(screen.getByText("Read 80 lines")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
    expect(screen.queryByText("Shell")).not.toBeInTheDocument();
  });

  it("relativizes a slash-stripped worktree path in both the header and expanded detail", () => {
    const worktreeRoot = "/Users/fixture-user/.pwragent/worktrees/ms2ai7od/PwrAgnt";
    const absolutePath = `${worktreeRoot}/docs/local-cpu-checkout.md`;
    const slashlessLabel = `File ${absolutePath.slice(1)}`;

    const { container } = render(
      <TranscriptActivity
        directoryPaths={[
          "/Users/fixture-user/pwrdrvr/PwrAgnt",
          worktreeRoot,
        ]}
        entry={{
          type: "activity",
          id: "read-slashless",
          summary: slashlessLabel,
          details: [
            {
              id: "read-slashless:detail",
              kind: "read",
              label: slashlessLabel,
              path: absolutePath,
            },
          ],
        }}
      />,
    );

    const toggle = screen.getByRole("button", { name: "File docs/local-cpu-checkout.md" });
    expect(toggle).toBeInTheDocument();

    fireEvent.click(toggle);

    const labels = [
      ...container.querySelectorAll(
        ".transcript-activity__label, .transcript-activity__detail-label",
      ),
    ].map((element) => element.textContent);
    expect(labels).toEqual([
      "File docs/local-cpu-checkout.md",
      "File docs/local-cpu-checkout.md",
    ]);
  });

  it("formats nested detail labels while keeping outside paths absolute", () => {
    const projectPath = "/repo/PwrAgnt/apps/desktop/src/main.ts";
    const outsidePath = "/repo/PwrAgnt-other/scripts/release.ts";

    render(
      <TranscriptActivity
        directoryPaths={["/repo/PwrAgnt"]}
        entry={{
          type: "activity",
          id: "reads-1",
          summary: "Read 2 files",
          details: [
            {
              id: "read-project",
              kind: "read",
              label: `Read \`${projectPath}\``,
              path: projectPath,
            },
            {
              id: "read-outside",
              kind: "read",
              label: `Read \`${outsidePath}\``,
              path: outsidePath,
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Read 2 files" }));

    expect(screen.getByText("Read `apps/desktop/src/main.ts`")).toBeInTheDocument();
    expect(screen.getByText(`Read \`${outsidePath}\``)).toBeInTheDocument();
  });

  it("does not replace a matching path prefix inside an outside path", () => {
    const projectPath = "/repo/PwrAgnt";
    const outsidePath = "/repo/PwrAgnt-old/file.ts";

    render(
      <TranscriptActivity
        directoryPaths={[projectPath]}
        entry={{
          type: "activity",
          id: "shared-prefix-paths",
          summary: `Compared \`${projectPath}\` with \`${outsidePath}\``,
          details: [
            {
              id: "project-path",
              kind: "read",
              label: `Read \`${projectPath}\``,
              path: projectPath,
            },
            {
              id: "outside-path",
              kind: "read",
              label: `Read \`${outsidePath}\``,
              path: outsidePath,
            },
          ],
        }}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: `Compared \`.\` with \`${outsidePath}\``,
      }),
    ).toBeInTheDocument();
  });

  describe("coordination receipts", () => {
    const renderReceipt = (params: {
      tool: string;
      status: "in_progress" | "completed" | "failed";
      output?: Record<string, unknown>;
    }) => render(<TranscriptActivity entry={{
      type: "activity", id: "receipt", summary: params.tool, status: params.status,
      details: [{
        id: "result", kind: "command", label: params.tool, status: params.status,
        command: {
          rawCommand: `pwragent/${params.tool}`,
          displayCommand: JSON.stringify({ backend: "codex", threadId: "worker", prompt: "Check timing" }),
          ...(params.output ? { output: JSON.stringify(params.output) } : {}),
          source: "tool",
        },
      }],
    }} />);
    const claims = /^(?:Message sent to|Message queued for|Sending to)$/;
    const claim = () => screen.queryAllByText(claims).map(node => node.textContent);

    it.each([
      { withText: false, ok: true },
      { withText: true, ok: true },
      { withText: true, ok: false },
    ])("uses the structured send receipt (text copy $withText, ok $ok)", ({ withText, ok }) => {
      const receipt = { backend: "codex", threadId: "worker", turnId: "turn" };
      const entry = buildLiveActivityEntry({
        id: "send",
        details: buildLiveToolDetails({
          id: "send",
          type: "mcpToolCall",
          server: "apps",
          tool: "send_message_to_thread",
          status: "completed",
          arguments: { backend: "codex", threadId: "worker", prompt: 'Manifest: [{"slug":"example"}]' },
          result: {
            structuredContent: { ...receipt, ok },
            content: withText ? [{ type: "text", text: JSON.stringify(receipt) }] : [],
          },
        }),
      });

      render(<TranscriptActivity entry={entry} />);

      expect(claim()).toEqual(ok ? ["Message sent to"] : []);
      expect(screen.queryByLabelText("Invocation") === null).toBe(ok);
    });

    it.each(["send_message_to_thread", "steer_thread", "read_thread"])(
      "shows the router failure for a completed %s call",
      (tool) => {
        const failure = { code: "not_found", message: "No such worker" };
        const entry = buildLiveActivityEntry({
          id: "refusal",
          details: buildLiveToolDetails({
            id: "refusal", type: "mcpToolCall", server: "apps", tool, status: "completed",
            arguments: { backend: "codex", threadId: "worker" },
            result: {
              isError: true,
              structuredContent: failure,
              content: [{ type: "text", text: JSON.stringify(failure) }],
            },
          }),
        });
        render(<TranscriptActivity entry={entry} />);
        expect(claim()).toEqual([]);
        expect(screen.getByText("Failed")).toBeInTheDocument();
        expect(screen.getByRole("group", { name: / output$/ })).toHaveTextContent(failure.message);
      },
    );

    it("does not reparse a receipt when thread membership changes", () => {
      const entry = buildLiveActivityEntry({
        id: "stable",
        details: buildLiveToolDetails({
          id: "stable", type: "mcpToolCall", server: "apps", tool: "send_message_to_thread",
          status: "completed", arguments: { threadId: "worker", prompt: "receipt-marker" },
          result: { structuredContent: { backend: "codex", threadId: "worker", turnId: "receipt-marker" } },
        }),
      });
      const view = (threads: NavigationThreadSummary[]) => (
        <ThreadLinkProvider threads={threads} onShowThread={vi.fn()}>
          <TranscriptActivity entry={entry} />
        </ThreadLinkProvider>
      );
      const parse = vi.spyOn(JSON, "parse");
      const { rerender } = render(view([]));
      expect(claim()).toEqual(["Message sent to"]);
      parse.mockClear();
      rerender(view([{
        id: "worker", title: "New worker", titleSource: "explicit", source: "codex",
        linkedDirectories: [], inbox: { inInbox: true, unread: false },
      } as NavigationThreadSummary]));
      expect(screen.getByText("#New worker")).toBeInTheDocument();
      expect(parse.mock.calls.filter(([text]) => text.includes("receipt-marker"))).toHaveLength(0);
    });

    // The header claims only what the tool result proves: delivery after a
    // start or steer, admission after a queue, nothing yet while it runs, and
    // nothing in the thread row for a refusal (the raw output shows instead).
    const dispositions = [undefined, "started", "steered", "queued"] as const;
    const cases = ["send_message_to_thread", "steer_thread"].flatMap(tool =>
      (["in_progress", "completed", "failed"] as const).flatMap(status =>
        dispositions.map(disposition => ({ tool, status, disposition }))));
    it.each(cases)("$tool $status $disposition claims what the result proves", ({ tool, status, disposition }) => {
      const queued = disposition === "queued";
      renderReceipt({
        tool, status,
        output: status === "in_progress" ? undefined : {
          backend: "codex", threadId: "worker", turnId: "turn",
          ...(disposition && tool === "steer_thread" ? { disposition } : {}),
          ...(queued && tool === "send_message_to_thread" ? { queueStatus: "queued", disposition } : {}),
          ...(queued ? { queueEntryId: "pending", position: 3, queueBlocker: "review_auto_fix" } : {}),
        },
      });
      const expected = status === "failed" ? []
        : status === "in_progress" ? ["Sending to"]
          : queued ? ["Message queued for"] : ["Message sent to"];
      expect(claim()).toEqual(expected);
      if (status === "completed") {
        expect(screen.queryByText("Success") !== null).toBe(!queued);
        expect(screen.queryByText("#3 in queue · Waiting for Auto-fix") !== null).toBe(queued);
      }
      if (status === "in_progress") {
        expect(screen.getByText("Running")).toBeInTheDocument();
      }
    });

    it.each([
      [{ position: 1 }, "Next in queue"],
      [{ position: 2, sendPosition: 1 }, "Next in queue"],
      [{ position: 3, queueBlocker: "review_auto_fix" }, "#3 in queue · Waiting for Auto-fix"],
      [{ position: 1, queueBlocker: "active_turn" }, "Next in queue · Waiting for the current turn"],
      [{ position: 2, queueBlocker: "earlier_turn" }, "#2 in queue · Behind an earlier message"],
      [{ position: 2, queueBlocker: "held" }, "#2 in queue · Held for retry"],
      [{ position: 4, queueBlocker: "paused" }, "Paused"],
      [{ position: 1, queueBlocker: "provider_capacity" }, "Next in queue · Waiting for Codex slot"],
      [{ position: 2, queueBlocker: "dispatch_in_flight" }, "#2 in queue · An earlier message is sending"],
      [{ position: 1, queueBlocker: "dispatch_suspended" }, "Next in queue · Delivery paused"],
      [{}, "Queued"],
      [{ queueBlocker: "some_future_gate" }, "Queued"],
    ])("words queue receipt %j as the composer's queue does", (receipt, note) => {
      renderReceipt({
        tool: "send_message_to_thread", status: "completed",
        output: { backend: "codex", threadId: "worker", turnId: "pending", queueStatus: "queued", ...receipt },
      });
      expect(screen.getByText(note)).toHaveClass("transcript-thread-tool__queue");
    });

    it("does not claim delivery when the accepted steer follow-up already failed", () => {
      renderReceipt({
        tool: "steer_thread", status: "completed",
        output: {
          backend: "codex", threadId: "worker", turnId: "turn", disposition: "started",
          turnError: { turnId: "turn", message: "Worker failed", category: "error" },
        },
      });
      expect(claim()).toEqual([]);
      expect(screen.queryByText("Success")).not.toBeInTheDocument();
      expect(screen.getByText("Failed")).toBeInTheDocument();
    });

    it("keeps the queued message one click away", () => {
      renderReceipt({
        tool: "steer_thread", status: "completed",
        output: { backend: "codex", threadId: "worker", turnId: "pending", disposition: "queued", position: 2 },
      });
      fireEvent.click(screen.getByRole("button", { name: "Message queued for" }));
      expect(screen.getByText("Queued message")).toBeInTheDocument();
      expect(screen.getByText("Check timing")).toBeInTheDocument();
      expect(screen.queryByText(/Sent message/)).not.toBeInTheDocument();
    });
  });

  it("renders send_message_to_thread as a linked, expandable message", () => {
    const onShowThread = vi.fn();
    render(
      <ThreadLinkProvider
        onShowThread={onShowThread}
        threads={[{
          id: "target-thread",
          title: "Runner preflight",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true, unread: false },
        } as NavigationThreadSummary]}
      >
        <TranscriptActivity
          entry={{
            type: "activity",
            id: "send-thread-message",
            summary: "send message to thread",
            status: "completed",
            details: [{
              id: "send-thread-message:detail",
              kind: "command",
              label: "send message to thread",
              status: "completed",
              command: {
                rawCommand: "pwragent/send_message_to_thread",
                displayCommand: [
                  "pwragent/send_message_to_thread",
                  JSON.stringify({
                    backend: "codex",
                    threadId: "target-thread",
                    prompt: "Please inspect **the failing check**.",
                  }, null, 2),
                ].join("\n"),
                output: JSON.stringify({
                  backend: "codex",
                  threadId: "target-thread",
                  messageId: "user:turn-9",
                  messageUrl:
                    "pwragent://thread/target-thread?backend=codex&messageId=user%3Aturn-9",
                  threadUrl: "pwragent://thread/target-thread?backend=codex",
                }),
                source: "tool",
              },
            }],
          }}
        />
      </ThreadLinkProvider>,
    );

    expect(screen.getByRole("button", {
      name: "Open thread Runner preflight",
    })).toBeInTheDocument();
    expect(screen.queryByText("the failing check")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Message sent to" }));
    expect(screen.getByText("the failing check")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", {
      name: "Open thread Runner preflight",
    }));
    expect(onShowThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      messageId: "user:turn-9",
      threadId: "target-thread",
    }));
  });

  it("renders read_thread messages instead of its JSON payload", () => {
    const onShowThread = vi.fn();
    render(
      <ThreadLinkProvider
        onShowThread={onShowThread}
        threads={[{
          id: "target-thread",
          title: "Runner preflight",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true, unread: false },
        } as NavigationThreadSummary]}
      >
        <TranscriptActivity
          entry={{
            type: "activity",
            id: "read-thread",
            summary: "read thread",
            status: "completed",
            details: [{
              id: "read-thread:detail",
              kind: "command",
              label: "read thread",
              status: "completed",
              command: {
                rawCommand: "pwragent/read_thread",
                displayCommand: "pwragent/read_thread\n{\"backend\":\"codex\",\"threadId\":\"target-thread\"}",
                output: JSON.stringify({
                  read: {
                    backend: "codex",
                    threadId: "target-thread",
                    threadUrl: "pwragent://thread/target-thread?backend=codex",
                    messages: [{
                      id: "assistant-message-4",
                      role: "assistant",
                      text: "The **preflight passed** on the mounted runner.",
                      messageUrl:
                        "pwragent://thread/target-thread?backend=codex&messageId=assistant-message-4",
                    }],
                  },
                }),
                source: "tool",
              },
            }],
          }}
        />
      </ThreadLinkProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Read thread" }));
    expect(screen.getByText("preflight passed")).toBeInTheDocument();
    expect(screen.queryByText(/"threadId"/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open message" }));
    expect(onShowThread).toHaveBeenCalledWith(expect.objectContaining({
      messageId: "assistant-message-4",
      threadId: "target-thread",
    }));
  });

  describe("watch_thread_pull_request", () => {
    function watchEntry(params: { args?: Record<string, unknown>; output?: unknown; rawCommand?: string }) {
      const rawCommand = params.rawCommand ?? "pwragent/watch_thread_pull_request";
      return {
        type: "activity" as const,
        id: "watch-pr",
        summary: "watch thread pull request",
        status: "completed" as const,
        details: [{
          id: "watch-pr:detail",
          kind: "command" as const,
          label: "watch thread pull request",
          status: "completed" as const,
          command: {
            rawCommand,
            displayCommand: [rawCommand, JSON.stringify(params.args ?? {})].join("\n"),
            ...(params.output !== undefined
              ? { output: typeof params.output === "string" ? params.output : JSON.stringify(params.output) }
              : {}),
            source: "tool" as const,
          },
        }],
      };
    }
    const ciWatch = {
      watchId: "watch-ci", backend: "codex", threadId: "thread-1", prKey: "github.com/pwrdrvr/pwragent#3174",
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/3174", prNumber: 3174, headSha: "a".repeat(40),
      notifyOn: ["success", "failure"], createdAt: 1, failureHandledByAutoFix: false, kind: "checks",
    };
    const terminalWatch = { ...ciWatch, watchId: "watch-merge", headSha: "", notifyOn: ["merged", "closed"], kind: "terminal" };
    const result = (extra: Record<string, unknown>) => ({
      pullRequestWatch: { coveredByAutoFix: [], prAutomation: {}, armed: true, reason: "armed", ...extra },
    });

    it.each([
      [
        "a CI watch after a re-run",
        result({ watch: { ...ciWatch, runAttempt: 2 }, message: "Watching PR #3174 at aaaaaaa for the next success or failure (attempt 2)." }),
        "Waiting for CI · #3174 · attempt 2",
      ],
      [
        "an already armed CI watch",
        result({ watch: ciWatch, reason: "already_armed", message: "Already watching PR #3174." }),
        "Already waiting for CI · #3174",
      ],
      [
        "a merge/close watch",
        result({ terminalWatch, message: "Watching PR #3174 until it merges or closes without merge." }),
        "Watching #3174 for merge or close",
      ],
      [
        "a CI result that already finished",
        result({ armed: false, reason: "outcome_already_final", currentOutcome: "success", message: "No watch was created: checks on aaaaaaa already finished with success 4s ago." }),
        "No CI watch: checks already finished",
      ],
      [
        "a merged PR",
        result({ armed: false, reason: "pr_terminal", currentOutcome: "merged", terminal: { outcome: "merged", prNumber: 3174 }, message: "No watch was created: PR #3174 is already merged." }),
        "No watch: #3174 is already merged",
      ],
      [
        "an agent's list",
        { pullRequestWatches: { action: "list", watches: [ciWatch, terminalWatch], message: "2 watches wait on this thread." } },
        "2 PR watches waiting",
      ],
      [
        "an agent's cancel",
        { pullRequestWatches: { action: "cancel", watches: [], cancelled: ciWatch, message: "Stopped waiting for CI on PR #3174. Nothing else waits on this thread." } },
        "Stopped waiting for CI · #3174",
      ],
    ])("labels %s from the tool's result", (_name, output, label) => {
      render(<TranscriptActivity entry={watchEntry({ output })} />);
      expect(screen.getByText(label)).toBeInTheDocument();
      // The result is read, not printed.
      expect(screen.queryByText(/"pullRequestWatch/)).not.toBeInTheDocument();
    });

    it("expands to the result's own sentence and reads the PR number from the url when no watch has it", () => {
      render(<TranscriptActivity entry={watchEntry({
        args: { url: "https://github.com/pwrdrvr/PwrAgent/pull/3174", notifyOn: ["success", "failure", "merged"] },
        output: result({
          armed: false,
          reason: "outcome_already_final",
          terminalWatch,
          message: "No CI watch was created: checks on aaaaaaa already finished with failure 2s ago.",
        }),
      })} />);
      const toggle = screen.getByRole("button", {
        name: "No CI watch: checks already finished · watching #3174 for merge or close",
      });
      expect(screen.queryByText(/already finished with failure/)).not.toBeInTheDocument();
      fireEvent.click(toggle);
      expect(screen.getByText(/already finished with failure 2s ago/)).toBeInTheDocument();
    });

    it("reads Claude's MCP tool name and an error result", () => {
      render(<TranscriptActivity entry={watchEntry({
        rawCommand: "mcp__pwragent__watch_thread_pull_request",
        output: { ok: false, error: { code: "not_found", message: "No waiting watch on this thread has that watchId." } },
      })} />);
      fireEvent.click(screen.getByRole("button", { name: "No PR watch" }));
      expect(screen.getByText("No waiting watch on this thread has that watchId.")).toBeInTheDocument();
    });

    it("leaves a call with no result to the generic row", () => {
      render(<TranscriptActivity entry={watchEntry({})} />);
      expect(screen.queryByText(/Waiting for CI|PR watch/)).not.toBeInTheDocument();
      expect(screen.getByText("watch thread pull request")).toBeInTheDocument();
    });
  });

  it("isolates RTL path segments, inserts slash wrap breaks, and inner-elides extreme filenames with full title", () => {
    const rtlPath = "/repo/مشاريع/تقرير/ملف_2026.md";
    const { container: rtlContainer } = render(
      <TranscriptActivity
        directoryPaths={["/repo"]}
        entry={{
          type: "activity",
          id: "rtl-read",
          summary: "Read ملف_2026.md (lines 1-14)",
          details: [{
            id: "rtl-read:detail",
            kind: "read",
            label: "Read ملف_2026.md (lines 1-14)",
            path: rtlPath,
          }],
        }}
      />,
    );

    const rtlPathEl = rtlContainer.querySelector(".transcript-activity__path");
    expect(rtlPathEl).toHaveAttribute("dir", "ltr");
    expect(rtlContainer.querySelector(".transcript-activity__suffix")).toHaveAttribute("dir", "ltr");
    expect(rtlContainer.querySelectorAll(".transcript-activity__path bdi").length).toBeGreaterThanOrEqual(3);
    // Arabic stem is isolated inside <bdi> while its ASCII `.md` extension stays LTR on the right.
    const rtlNameEl = rtlContainer.querySelector(".transcript-activity__path-name");
    expect(rtlNameEl?.querySelector("bdi")?.textContent).toBe("ملف_2026");
    expect(rtlNameEl?.querySelector("span[dir='ltr']")?.textContent).toBe(".md");
    expect(rtlContainer.querySelectorAll(".transcript-activity__path-dir wbr").length).toBeGreaterThanOrEqual(2);

    const longName =
      "super_long_enterprise_billing_reconciliation_service_handler_2026_11_28_final_v2.test.tsx";
    const extremePath =
      `/repo/packages/enterprise-platform/src/modules/billing/reconciliation/adapters/${longName}`;
    const { container: longContainer } = render(
      <TranscriptActivity
        directoryPaths={["/repo"]}
        entry={{
          type: "activity",
          id: "long-read",
          summary: `Read ${longName}`,
          details: [{
            id: "long-read:detail",
            kind: "read",
            label: `Read ${longName}`,
            path: extremePath,
          }],
        }}
      />,
    );

    const labelEl = longContainer.querySelector(".transcript-activity__label");
    expect(labelEl).toHaveAttribute("title", extremePath);
    const nameEl = longContainer.querySelector(".transcript-activity__path-name");
    expect(nameEl?.textContent).toContain("…");
    expect(nameEl?.textContent?.endsWith(".test.tsx")).toBe(true);
    const dirEl = longContainer.querySelector(".transcript-activity__path-dir");
    expect(dirEl?.textContent).toContain("…");
  });

  it("expands a single-file edit diff in one click without double-nesting or duplicating raw paths", () => {
    const worktreeRoot = "/Users/fixture/.pwragent/worktrees/mx19ycnv/PwrAgnt";
    const filePath = `${worktreeRoot}/apps/desktop/src/shared/ipc.ts`;
    const diffText = [
      "--- a/apps/desktop/src/shared/ipc.ts",
      "+++ b/apps/desktop/src/shared/ipc.ts",
      "@@ -202,2 +202,3 @@",
      " export const ANTIGRAVITY_SETUP_CHANNEL = \"antigravity:setup\";",
      "+export const GROK_SETUP_CHANNEL = \"grok:setup\";",
    ].join("\n");

    const { container } = render(
      <TranscriptActivity
        directoryPaths={[worktreeRoot]}
        entry={{
          type: "activity",
          id: "edit-success-1",
          summary: "Edited ipc.ts",
          status: "completed",
          details: [
            {
              id: "edit-success-1:detail",
              kind: "write",
              label: "Edited ipc.ts",
              path: filePath,
              status: "completed",
              fileDiff: {
                kind: "update",
                additions: 1,
                removals: 0,
                diff: diffText,
              },
            },
          ],
        }}
      />,
    );

    // Diff stats are visible on the outer header even before expanding.
    const header = container.querySelector(".transcript-activity__header");
    expect(header?.querySelector(".transcript-activity__detail-stats")).toHaveTextContent("-0+1");

    const toggle = screen.getByRole("button", { name: "Edited apps/desktop/src/shared/ipc.ts" });
    fireEvent.click(toggle);

    // One click opens the diff directly: no nested detail list or duplicate toggle.
    expect(container.querySelector(".transcript-activity__details")).toBeNull();
    expect(container.querySelector(".transcript-activity__detail-toggle")).toBeNull();
    expect(screen.getByRole("table", { name: "Edited ipc.ts diff" })).toBeInTheDocument();
    expect(screen.getByText(/GROK_SETUP_CHANNEL/)).toBeInTheDocument();
    // Main-transcript diff hides redundant header/stats without collapsing fixed line-number gutters.
    expect(container.querySelector(".transcript-diff")).not.toHaveClass("transcript-diff--compact");
    expect(container.querySelector(".transcript-diff__path")).toBeNull();
    expect(container.querySelector(".transcript-diff__toolbar")).toBeNull();
  });

  it("renders a failed single-file edit with the compact file card instead of a redundant basename invocation", () => {
    const worktreeRoot = "/Users/fixture/.pwragent/worktrees/mx19ycnv/PwrAgnt";
    const filePath = `${worktreeRoot}/apps/desktop/src/shared/ipc.ts`;

    const { container } = render(
      <TranscriptActivity
        directoryPaths={[worktreeRoot]}
        entry={{
          type: "activity",
          id: "edit-failed-1",
          summary: "Edited ipc.ts",
          status: "failed",
          details: [
            {
              id: "edit-failed-1:detail",
              kind: "write",
              label: "Edited ipc.ts",
              path: filePath,
              status: "failed",
              command: {
                displayCommand: "Edited ipc.ts",
                source: "tool",
                output: "target content not found in the file",
              },
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edited apps/desktop/src/shared/ipc.ts" }));

    expect(container.querySelector(".transcript-activity__details")).toBeNull();
    expect(container.querySelector(".transcript-command--file")).not.toBeNull();
    expect(container.querySelector(".transcript-command__file-path")).toHaveTextContent(
      "apps/desktop/src/shared/ipc.ts",
    );
    expect(screen.queryByLabelText("Invocation")).not.toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("target content not found in the file")).toBeInTheDocument();
  });

  it("keeps multi-file edit groups two-level while rendering compact diffs inside each file row", () => {
    const worktreeRoot = "/Users/fixture/.pwragent/worktrees/mx19ycnv/PwrAgnt";
    const { container } = render(
      <TranscriptActivity
        directoryPaths={[worktreeRoot]}
        entry={{
          type: "activity",
          id: "edit-group-2",
          summary: "Edited 2 files",
          status: "completed",
          details: [
            {
              id: "edit-a",
              kind: "write",
              label: "Edited ipc.ts",
              path: `${worktreeRoot}/apps/desktop/src/shared/ipc.ts`,
              status: "completed",
              fileDiff: {
                kind: "update",
                additions: 1,
                removals: 0,
                diff: "@@ -1,1 +1,2 @@\n a\n+b",
              },
            },
            {
              id: "edit-b",
              kind: "write",
              label: "Edited app.ts",
              path: `${worktreeRoot}/apps/desktop/src/main/app.ts`,
              status: "completed",
              fileDiff: {
                kind: "update",
                additions: 2,
                removals: 1,
                diff: "@@ -1,1 +1,2 @@\n-c\n+d\n+e",
              },
            },
          ],
        }}
      />,
      { wrapper: ({ children }) => <TranscriptDisclosures.Provider value={new Set()}>{children}</TranscriptDisclosures.Provider> },
    );

    fireEvent.click(screen.getByRole("button", { name: "Edited 2 files" }));
    const firstFileToggle = screen.getByRole("button", { name: "Edited apps/desktop/src/shared/ipc.ts" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    fireEvent.click(firstFileToggle);
    expect(screen.getByRole("table", { name: "Edited ipc.ts diff" })).toBeInTheDocument();
    expect(container.querySelector(".transcript-diff")).not.toHaveClass("transcript-diff--compact");
    expect(container.querySelector(".transcript-diff__path")).toBeNull();
    expect(container.querySelector(".transcript-diff__toolbar")).toBeNull();
    const parent = screen.getByRole("button", { name: "Edited 2 files" });
    fireEvent.click(parent);
    fireEvent.click(parent);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps trailing slashes outside <bdi> on RTL directory labels without extensions", () => {
    const { container } = render(
      <TranscriptActivity
        directoryPaths={["/repo"]}
        entry={{
          type: "activity",
          id: "rtl-dir",
          summary: "Listed /external/مشاريع/تقرير/",
          details: [{
            id: "rtl-dir:detail",
            kind: "read",
            label: "Listed /external/مشاريع/تقرير/",
            path: "/external/مشاريع/تقرير/",
          }],
        }}
      />,
    );

    const nameEl = container.querySelector(".transcript-activity__path-name");
    expect(nameEl?.querySelector("bdi")?.textContent).toBe("تقرير");
    expect(nameEl?.querySelector("span[dir='ltr']")?.textContent).toBe("/");
  });
});
