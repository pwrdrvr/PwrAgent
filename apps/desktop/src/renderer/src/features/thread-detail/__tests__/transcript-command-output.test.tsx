import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cssRuleBody } from "../../../styles/__tests__/css-rule-body";
import { TranscriptCommandOutput } from "../TranscriptCommandOutput";
import { buildLiveToolDetails } from "../live-transcript-activity";

describe("TranscriptCommandOutput", () => {
  afterEach(() => {
    delete (window as Window & { pwragent?: unknown }).pwragent;
    vi.restoreAllMocks();
  });

  it("renders command metadata and captured output", () => {
    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "npm view dive (373ms)",
          status: "completed",
          command: {
            displayCommand: "npm view dive",
            rawCommand: "/bin/zsh -lc 'npm view dive'",
            output: "dive@0.5.0 | Proprietary | deps: none",
            exitCode: 0,
            durationMs: 373,
          },
        }}
      />
    );

    expect(
      screen.getByText("$ /bin/zsh -lc 'npm view dive'"),
    ).toBeInTheDocument();
    expect(screen.getByText("dive@0.5.0 | Proprietary | deps: none")).toBeInTheDocument();
    expect(screen.getByText("Shell")).toBeInTheDocument();
    expect(screen.getByText("Success · ran for 373ms")).toBeInTheDocument();
  });

  it("labels collaboration agent output separately from shell output", () => {
    render(
      <TranscriptCommandOutput
        detail={{
          id: "agent-1",
          kind: "command",
          label: "Waited on agent 019e5630",
          status: "completed",
          command: {
            displayCommand: "wait 019e5630",
            rawCommand: "wait",
            output: "019e5630: completed\nOutput:\n  Review transcript",
          },
        }}
      />
    );

    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText("$ wait 019e5630")).toBeInTheDocument();
    expect(screen.getAllByText((_, element) =>
      element?.textContent?.includes("Review transcript") ?? false
    ).length).toBeGreaterThan(0);
  });

  it("renders structured native-agent waits as delegated work with transcript access", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      openSubAgentTranscriptWindow,
    };
    render(
      <TranscriptCommandOutput
        threadLinkSource={{
          backend: "codex",
          instanceId: "pwr_remote",
        }}
        detail={{
          id: "agent-wait-1",
          kind: "command",
          label: "Waited on agent 019fb3d1",
          status: "completed",
          command: {
            displayCommand: "wait 019fb3d1",
            rawCommand: "wait",
            output: "The agent is still working.",
            subAgent: {
              backend: "codex",
              origin: "codex-native",
              operation: "wait",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              fastMode: true,
              agents: [
                {
                  threadId: "019fb3d1-28e0-7a30-b964-e93d7a1f3435",
                  name: "Kieregaard",
                  status: "running",
                  message: "Implementing the replacement.",
                },
              ],
            },
          },
        }}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Waited on agent Codex sub-agent" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Kieregaard")).toHaveAttribute(
      "title",
      "019fb3d1-28e0-7a30-b964-e93d7a1f3435",
    );
    expect(screen.getByText("gpt-5.6-sol · high · Fast")).toBeInTheDocument();
    // A wait observes the worker, so its state is shown, in words.
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.queryByText("running")).not.toBeInTheDocument();
    expect(screen.getByText("Implementing the replacement.")).toBeInTheDocument();
    expect(screen.queryByText("$ wait 019fb3d1")).not.toBeInTheDocument();
    // The row above names the event and the activity header owns Copy.
    expect(screen.queryByText("Codex native agent")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy activity" })).not.toBeInTheDocument();
    expect(screen.queryByText("019fb3d1-28e0-7a30-b964-e93d7a1f3435")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show raw details" }));
    expect(screen.getByText("The agent is still working.")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Open transcript for Kieregaard" }),
    );

    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: {
        scope: "remote",
        instanceId: "pwr_remote",
      },
      threadId: "019fb3d1-28e0-7a30-b964-e93d7a1f3435",
      title: "Kieregaard",
    });
  });

  it.each([undefined, "pwr_remote"])(
    "keeps ephemeral Codex monitor activity without offering a transcript (owner %s)",
    (instanceId) => {
      const openSubAgentTranscriptWindow = vi.fn();
      (window as Window & { pwragent?: unknown }).pwragent = {
        openSubAgentTranscriptWindow,
      };
      render(
        <TranscriptCommandOutput
          threadLinkSource={instanceId ? { backend: "codex", instanceId } : undefined}
          detail={{
            id: "agent-monitor-1",
            kind: "command",
            label: "Created monitor",
            command: {
              displayCommand: "create_monitor",
              subAgent: {
                backend: "codex",
                origin: "pwragent",
                operation: "spawn",
                agents: [{ threadId: "monitor-thread-1", name: "Build monitor" }],
              },
              output: "Monitor started.",
            },
          }}
        />,
      );

      expect(screen.getByText("Build monitor")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open transcript for Build monitor" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show raw details" }));
      expect(screen.getByText("Monitor started.")).toBeInTheDocument();
      expect(openSubAgentTranscriptWindow).not.toHaveBeenCalled();
    },
  );

  it("opens a transcript for a PwrAgent-managed ACP sub-agent", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      openSubAgentTranscriptWindow,
    };
    render(
      <TranscriptCommandOutput
        detail={{
          id: "agent-monitor-1",
          kind: "command",
          label: "Created monitor",
          status: "completed",
          command: {
            displayCommand: "create_monitor",
            rawCommand: "create_monitor",
            subAgent: {
              backend: "acp:gemini",
              origin: "pwragent",
              operation: "spawn",
              agents: [
                {
                  threadId: "monitor-thread-1",
                  name: "Build monitor",
                  status: "running",
                },
              ],
            },
          },
        }}
      />,
    );

    // A spawn's agent state is a snapshot that goes stale; it is not shown.
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open transcript for Build monitor" }),
    );

    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "acp:gemini",
      threadId: "monitor-thread-1",
      title: "Build monitor",
    });
  });

  it("renders structured ACP tool invocations without pretending they are shell commands", () => {
    render(
      <TranscriptCommandOutput
        detail={{
          id: "grep-1",
          kind: "read",
          label: "grep",
          status: "completed",
          command: {
            displayCommand:
              'grep(pattern="grok", glob="*.{ts,tsx,md,json}", head_limit=20)',
            source: "tool",
            output: "found 9 matches",
          },
        }}
      />
    );

    expect(screen.getByText("Tool")).toBeInTheDocument();
    expect(
      screen.getByText(
        'grep(pattern="grok", glob="*.{ts,tsx,md,json}", head_limit=20)',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy invocation" })).toBeInTheDocument();
    expect(screen.queryByText("tool call update")).not.toBeInTheDocument();
  });

  it("copies the leading indentation and escaped final space of an ACP script", async () => {
    const copyText = vi.fn(async () => undefined);
    (window as Window & { pwragent?: unknown }).pwragent = { copyText };
    const command = "\techo start\necho end\\ ";
    const [detail] = buildLiveToolDetails({
      id: "script",
      type: "commandExecution",
      command,
      commandSource: "tool",
      status: "completed",
    });
    if (!detail) throw new Error("Expected one live command detail");

    render(<TranscriptCommandOutput detail={detail} />);
    const copyButton = screen.getByRole("button", { name: "Copy invocation" });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyButton).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenCalledWith(command);
  });

  it("shows short outputs up to 19 lines (even with a trailing newline) in full without truncating", () => {
    const output = `${Array.from({ length: 19 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-short",
          kind: "command",
          label: "npm view dive",
          status: "completed",
          command: {
            displayCommand: "npm view dive",
            output,
          },
        }}
      />
    );

    expect(screen.getByText("19 lines")).toBeInTheDocument();
    expect(screen.getAllByText((_, element) =>
      element?.textContent?.includes("line 19") ?? false
    ).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Show .* more line/ })).not.toBeInTheDocument();
  });

  it("keeps search tools with a directory path as Tool cards instead of misclassifying them as file reads", () => {
    render(
      <TranscriptCommandOutput
        directoryPaths={["/repo"]}
        detail={{
          id: "search-with-path",
          kind: "read",
          label: 'Searched "foo"',
          path: "/repo/src",
          status: "completed",
          command: {
            source: "tool",
            rawCommand: "grep",
            displayCommand: 'grep(pattern="foo", path="/repo/src")',
            output: "src/app.ts:12:foo",
          },
        }}
      />,
    );

    expect(screen.getByText("Tool")).toBeInTheDocument();
    expect(screen.getByText('grep(pattern="foo", path="/repo/src")')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy invocation" })).toBeInTheDocument();
  });

  it("truncates long output and expands on demand", () => {
    const output = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`).join("\n");

    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "npm view dive",
          status: "completed",
          command: {
            displayCommand: "npm view dive",
            output,
          },
        }}
      />
    );

    expect(screen.getAllByText((_, element) =>
      element?.textContent?.includes("line 16") ?? false
    ).length).toBeGreaterThan(0);
    expect(screen.queryByText("line 24")).not.toBeInTheDocument();
    expect(screen.getAllByText((_, element) =>
      element?.textContent?.includes("... 8 lines omitted") ?? false
    ).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Show 8 more lines" }));

    expect(screen.getAllByText((_, element) =>
      element?.textContent?.includes("line 24") ?? false
    ).length).toBeGreaterThan(0);
    expect(screen.queryByText("... 8 lines omitted")).not.toBeInTheDocument();

    // Opened output can be closed again: the toggle used to vanish with the
    // truncation it had just lifted.
    const showLess = screen.getByRole("button", { name: "Show less" });
    expect(showLess).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(showLess);
    expect(screen.queryByText("line 24")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show 8 more lines" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("renders file reads as compact file cards without Shell or Command chrome", async () => {
    const copyText = vi.fn(async () => undefined);
    (window as Window & { pwragent?: unknown }).pwragent = { copyText };

    render(
      <TranscriptCommandOutput
        directoryPaths={["/repo"]}
        detail={{
          id: "read-pkg",
          kind: "read",
          label: "Read package.json",
          path: "/repo/packages/shared/package.json",
          status: "completed",
          command: {
            source: "tool",
            rawCommand: "read_file",
            displayCommand: "/repo/packages/shared/package.json",
            output: '{\n  "name": "@pwragent/shared"\n}',
          },
        }}
      />,
    );

    expect(screen.queryByText("Shell")).not.toBeInTheDocument();
    expect(screen.queryByText("Command")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
    expect(screen.getByTitle("/repo/packages/shared/package.json")).toHaveTextContent(
      "packages/shared/package.json",
    );
    expect(screen.getByText(/"@pwragent\/shared"/)).toBeInTheDocument();

    const copyButton = screen.getByRole("button", { name: "Copy output" });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(copyButton).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenCalledWith('{\n  "name": "@pwragent/shared"\n}');
  });

  it("renders legacy ACP file-read replays without source as file cards instead of Shell", () => {
    render(
      <TranscriptCommandOutput
        directoryPaths={["/repo"]}
        detail={{
          id: "read-legacy",
          kind: "read",
          label: "Read package.json",
          path: "/repo/packages/owner-core/package.json",
          status: "completed",
          command: {
            displayCommand: "Read package.json",
            output: '{\n  "name": "@pwragent/owner-core"\n}',
          },
        }}
      />,
    );

    expect(screen.queryByText("Shell")).not.toBeInTheDocument();
    expect(screen.queryByText("$ Read package.json")).not.toBeInTheDocument();
    expect(screen.getByTitle("/repo/packages/owner-core/package.json")).toHaveTextContent(
      "packages/owner-core/package.json",
    );
  });

  it("renders ANSI SGR colors with theme tokens, displays non-zero exit codes, and copies plain text", async () => {
    const copyText = vi.fn(async () => undefined);
    (window as Window & { pwragent?: unknown }).pwragent = { copyText };

    const { container } = render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-ansi",
          kind: "command",
          label: "pnpm test",
          status: "failed",
          command: {
            displayCommand: "pnpm test",
            rawCommand: "pnpm test",
            exitCode: 1,
            durationMs: 420,
            output: "\u001b[1;31mFAIL\u001b[0m src/app.test.ts",
          },
        }}
      />,
    );

    expect(screen.getByText("Failed · exit 1 · ran for 420ms")).toBeInTheDocument();
    const styled = container.querySelector<HTMLElement>(".transcript-command__output code span");
    expect(styled?.textContent).toBe("FAIL");
    expect(styled?.style.color).toBe("var(--terminal-ansi-red)");
    expect(styled?.style.fontWeight).toBe("600");
    expect(container.textContent).not.toContain("\uFFFD");

    const copyButton = screen.getByRole("button", { name: "Copy output" });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(copyButton).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenCalledWith("FAIL src/app.test.ts");
  });

  it("heads each pane with its length and keeps both panes keyboard-scrollable", () => {
    const { container } = render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "python3 edit",
          status: "completed",
          command: {
            displayCommand: "python3 - <<'EOF'\nimport pathlib\nprint(1)\nEOF",
            output: Array.from({ length: 40 }, (_, index) => `row ${index}`).join("\n"),
          },
        }}
      />
    );

    const heads = [...container.querySelectorAll(".transcript-command__pane-head")]
      .map((head) => head.textContent);
    expect(heads[0]).toContain("Command");
    expect(heads[0]).toContain("4 lines");
    expect(heads[1]).toContain("Output");
    expect(heads[1]).toContain("40 lines");
  });

  it("does not count the newline that ends the output as a line", () => {
    const { container } = render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "printf",
          status: "completed",
          command: { displayCommand: "printf 'a\\nb\\n'", output: "a\nb\n" },
        }}
      />
    );

    const heads = [...container.querySelectorAll(".transcript-command__pane-head")]
      .map((head) => head.textContent);
    expect(heads[0]).not.toContain("lines");
    expect(heads[1]).toContain("2 lines");
  });

  it("gives each pane a floor of its own lines", () => {
    const { container } = render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "python3 edit",
          status: "completed",
          command: {
            displayCommand: "python3 - <<'EOF'\nimport pathlib\nprint(1)\nEOF",
            output: Array.from({ length: 40 }, (_, index) => `row ${index}`).join("\n"),
          },
        }}
      />
    );

    const command = container.querySelector<HTMLElement>(".transcript-command__block");
    const output = container.querySelector<HTMLElement>(".transcript-command__output");
    expect(command).toHaveAttribute("tabindex", "0");
    expect(output).toHaveAttribute("tabindex", "0");
    // The floor a pane keeps when the card is cut to the viewport: its own
    // line count, at most six.
    expect(command?.style.getPropertyValue("--transcript-pane-lines")).toBe("4");
    expect(output?.style.getPropertyValue("--transcript-pane-lines")).toBe("6");
  });

  it("renders an empty-output state for commands without captured output", () => {
    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "git status",
          status: "completed",
          command: {
            displayCommand: "git status",
          },
        }}
      />
    );

    expect(screen.getByText("$ git status")).toBeInTheDocument();
    expect(screen.getByText("No output captured.")).toBeInTheDocument();
  });

  it("identifies escape-only ANSI output and hides the Copy output button", () => {
    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-escape-only",
          kind: "command",
          label: "tput civis",
          status: "completed",
          command: {
            displayCommand: "tput civis",
            output: "\u001b[?25l\u001b[?25h\u001b[0m",
          },
        }}
      />,
    );

    expect(screen.getByText("Output contains only terminal control characters.")).toBeInTheDocument();
    expect(screen.queryByText("No output captured.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy output" })).not.toBeInTheDocument();
  });

  it("copies command text and full output", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-1",
          kind: "command",
          label: "npm view dive",
          status: "completed",
          command: {
            displayCommand: "npm view dive",
            output: "line 1\nline 2",
          },
        }}
      />
    );

    const copyCommand = screen.getByRole("button", { name: "Copy command" });
    const copyOutput = screen.getByRole("button", { name: "Copy output" });
    fireEvent.click(copyCommand);
    fireEvent.click(copyOutput);

    await waitFor(() => {
      expect(copyCommand).toHaveAttribute("data-copied", "true");
      expect(copyOutput).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenNthCalledWith(1, "npm view dive");
    expect(copyText).toHaveBeenNthCalledWith(2, "line 1\nline 2");
  });

  it("replaces disallowed control characters without removing tabs or newlines", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });

    render(
      <TranscriptCommandOutput
        detail={{
          id: "cmd-control-output",
          kind: "command",
          label: "print controls",
          status: "completed",
          command: {
            displayCommand: "print controls",
            output: "keep\tthis\nreplace\u0000\u000b\u007fthese",
          },
        }}
      />
    );

    const copyButton = screen.getByRole("button", { name: "Copy output" });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyButton).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenCalledWith("keep\tthis\nreplace\uFFFD\uFFFD\uFFFDthese");
  });

  it("shortens the displayed cwd without changing executable command text", async () => {
    const copyText = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: {
        copyText,
      },
    });
    const absolutePath = "/repo/worktree/apps/desktop/src/main.ts";
    const command = `sed -n '1,80p' ${absolutePath}`;

    render(
      <TranscriptCommandOutput
        directoryPaths={["/repo/worktree"]}
        detail={{
          id: "cmd-relative-cwd",
          kind: "command",
          label: command,
          command: {
            cwd: "/repo/worktree",
            displayCommand: command,
          },
        }}
      />,
    );

    expect(screen.getByTitle("/repo/worktree")).toHaveTextContent(".");
    expect(screen.getByText(`$ ${command}`)).toBeInTheDocument();

    const copyButton = screen.getByRole("button", { name: "Copy command" });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(copyButton).toHaveAttribute("data-copied", "true");
    });
    expect(copyText).toHaveBeenCalledWith(command);
  });

  it("uses compact hover-revealed TranscriptCopyButton icons with copied feedback across file and shell cards", async () => {
    const copyText = vi.fn(async () => undefined);
    render(
      <TranscriptCommandOutput
        desktopApi={{ copyText }}
        directoryPaths={["/repo"]}
        detail={{
          id: "cmd-compact-copy",
          kind: "command",
          label: "pnpm test",
          status: "completed",
          command: {
            cwd: "/repo/apps/desktop/src/renderer/src/features/thread-detail",
            displayCommand: "pnpm test",
            output: "\u001b[32mPASS\u001b[0m",
          },
        }}
      />,
    );

    const copyCommand = screen.getByRole("button", { name: "Copy command" });
    const copyOutput = screen.getByRole("button", { name: "Copy output" });
    expect(copyCommand).toHaveClass("transcript-copy-button", "transcript-copy-button--command");
    expect(copyOutput).toHaveClass("transcript-copy-button", "transcript-copy-button--command");
    // Icon-only affordances: no verbose text pills cluttering the pane headers.
    expect(copyCommand.textContent).toBe("");
    expect(copyOutput.textContent).toBe("");

    fireEvent.click(copyOutput);
    await waitFor(() => {
      expect(copyOutput).toHaveAttribute("data-copied", "true");
      expect(copyOutput).toHaveAttribute("aria-label", "Copied output");
    });
    expect(copyText).toHaveBeenCalledWith("PASS");
  });

  it("splits long file-read paths and cwds into lossless LTR flex middle-elision spans", () => {
    const longPath =
      "/repo/apps/desktop/src/renderer/src/features/thread-detail/顧客請求書照合処理の統合テストケース検証スクリプト_2026.test.tsx";
    const { container } = render(
      <TranscriptCommandOutput
        directoryPaths={["/repo"]}
        detail={{
          id: "read-long-cjk",
          kind: "read",
          label: "Read file",
          path: longPath,
          status: "completed",
          command: {
            source: "tool",
            rawCommand: "read_file",
            displayCommand: longPath,
            output: "export const ok = true;",
          },
        }}
      />,
    );

    const pathEl = container.querySelector<HTMLElement>(".transcript-command__file-path");
    expect(pathEl).toHaveClass("transcript-path-elide");
    expect(pathEl).toHaveAttribute("dir", "ltr");
    expect(pathEl).toHaveAttribute("title", longPath);
    expect(pathEl?.textContent).toBe(
      "apps/desktop/src/renderer/src/features/thread-detail/顧客請求書照合処理の統合テストケース検証スクリプト_2026.test.tsx",
    );
    expect(pathEl?.querySelector(".transcript-path-elide__head .transcript-path-elide__dir")?.textContent).toBe(
      "apps/desktop/src/renderer/src/features/thread-detail/",
    );
    expect(pathEl?.querySelector(".transcript-path-elide__head .transcript-path-elide__name")?.textContent).toBeTruthy();
    expect(pathEl?.querySelector(".transcript-path-elide__tail .transcript-path-elide__name")?.textContent?.endsWith(".test.tsx")).toBe(true);
  });

  it("isolates RTL directory segments and keeps extensions LTR inside FlexElidedPath headers", () => {
    const rtlPath = "/repo/مشاريع/تقرير/ملف_2026.md";
    const { container } = render(
      <TranscriptCommandOutput
        directoryPaths={["/repo"]}
        detail={{
          id: "read-rtl",
          kind: "read",
          label: "Read ملف_2026.md",
          path: rtlPath,
          status: "completed",
          command: {
            source: "tool",
            rawCommand: "read_file",
            displayCommand: rtlPath,
            output: "# تقرير",
          },
        }}
      />,
    );

    const pathEl = container.querySelector<HTMLElement>(".transcript-command__file-path");
    expect(pathEl).toHaveAttribute("dir", "ltr");
    const headDirBdis = Array.from(
      pathEl?.querySelectorAll(".transcript-path-elide__head .transcript-path-elide__dir bdi") ?? [],
    ).map((el) => el.textContent);
    expect(headDirBdis).toEqual(["مشاريع", "تقرير"]);
    const tailName = pathEl?.querySelector(".transcript-path-elide__tail .transcript-path-elide__name");
    expect(tailName?.querySelector("bdi")?.textContent).toBe("ملف_2026");
    expect(tailName?.querySelector("span[dir='ltr']")?.textContent).toBe(".md");
  });

  it("pins CSS contracts for hover-revealed copy buttons, flex path elision, non-wrapping counts, and bidi isolation", () => {
    expect(cssRuleBody(".transcript-copy-button")).toMatch(/opacity:\s*0;/);
    expect(cssRuleBody(".transcript-copy-button--command")).toMatch(/width:\s*24px;/);
    expect(cssRuleBody(".transcript-copy-button--command")).toMatch(/height:\s*24px;/);

    expect(cssRuleBody(".transcript-path-elide")).toMatch(/direction:\s*ltr;/);
    expect(cssRuleBody(".transcript-path-elide")).toMatch(/unicode-bidi:\s*isolate;/);
    expect(cssRuleBody(".transcript-path-elide__head")).toMatch(/flex:\s*0 1 auto;/);
    const tail = cssRuleBody(".transcript-path-elide__tail");
    expect(tail).toMatch(/flex:\s*0 0 auto;/);
    expect(tail).toMatch(/max-width:\s*100%;/);
    expect(tail).toMatch(/text-overflow:\s*ellipsis;/);

    expect(cssRuleBody(".transcript-command__pane-count")).toMatch(/white-space:\s*nowrap;/);
    expect(cssRuleBody(".transcript-command__pane-label")).toMatch(/white-space:\s*nowrap;/);
    expect(cssRuleBody(".transcript-command__status")).toMatch(/white-space:\s*nowrap;/);

    expect(cssRuleBody(".transcript-activity__path")).toMatch(/unicode-bidi:\s*isolate;/);
    expect(cssRuleBody(".transcript-activity__suffix")).toMatch(/unicode-bidi:\s*isolate;/);
  });
});
