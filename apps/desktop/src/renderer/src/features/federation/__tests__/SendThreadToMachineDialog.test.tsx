import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  SendThreadToMachineDialog,
  type FindThreadHandoffRepository,
  type LoadThreadHandoffTargetBackends,
  type SendThreadToMachineSource,
} from "../SendThreadToMachineDialog";
import type { ThreadHandoffTarget } from "../thread-handoff-targets";
import type { ThreadHandoffProgress } from "@pwragent/shared/contracts/thread-instance-handoff";
import {
  reduceThreadHandoffTransfers,
  type ThreadHandoffChoice,
  type ThreadHandoffTransfer,
} from "../thread-handoff-transfer";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import { threadHandoffEyebrow } from "../thread-handoff-copy";

afterEach(() => {
  cleanup();
});

const TARGETS: ThreadHandoffTarget[] = [
  { instanceId: "pwr_linux", label: "build-linux", availability: "available" },
  { instanceId: "pwr_old", label: "old-mbp", availability: "offline" },
  { instanceId: "pwr_studio", label: "studio-mac", availability: "available" },
  { instanceId: "pwr_win", label: "win-test", availability: "incoming-off" },
];

const GIT_SOURCE: SendThreadToMachineSource = {
  title: "Fix CRLF drift in Windows installer",
  backend: "codex",
  backendLabel: "Codex",
  executionMode: "default",
  model: "gpt-5.5",
  reasoningEffort: "high",
  project: {
    kind: "directory",
    label: "PwrAgent",
    path: "C:/src/PwrAgent",
    repositoryKey: "github.com/pwrdrvr/pwragent",
  },
  gitBranch: "fix/crlf-installer",
  gitWorkingState: {
    dirtyFiles: 5,
    dirtyAdditions: 40,
    dirtyDeletions: 12,
    untrackedFiles: 1,
    unpushedCommits: 2,
  },
};

/** A Workspaces thread: no Git project, so it travels as an archive. */
const PLAIN_SOURCE: SendThreadToMachineSource = {
  title: "Sketch the release checklist",
  backend: "codex",
  executionMode: "default",
};

/** A Codex thread with no Git project, so no repository lookup gates Send. */
const CODEX_SOURCE: SendThreadToMachineSource = {
  title: "Fix CRLF drift in Windows installer",
  backend: "codex",
  backendLabel: "Codex",
  executionMode: "default",
  model: "gpt-5.5",
  reasoningEffort: "high",
};

function backend(overrides: Partial<BackendSummary> & Pick<BackendSummary, "kind" | "label">): BackendSummary {
  return {
    available: true,
    methods: [],
    capabilities: {},
    executionModes: [
      { mode: "default", label: "Default", available: true, isDefault: true },
      { mode: "auto", label: "Auto", available: true },
      { mode: "full-access", label: "Full Access", available: true },
    ],
    ...overrides,
  } as BackendSummary;
}

/** What studio-mac offers: Codex with this thread's model, and Claude. */
const STUDIO_BACKENDS: BackendSummary[] = [
  backend({
    kind: "codex",
    label: "Codex",
    launchpadOptions: {
      models: [
        { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: ["low", "medium"], defaultReasoningEffort: "medium" },
        { id: "gpt-5.5", label: "GPT-5.5", reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
      ],
    },
  }),
  backend({
    kind: "claude",
    label: "Claude",
    launchpadOptions: {
      models: [
        { id: "opus-5.5", label: "Opus 5.5", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high", current: true },
      ],
    },
  }),
  backend({ kind: "acp:kimi", label: "Kimi", available: false }),
];

const loadStudioBackends: LoadThreadHandoffTargetBackends = async () => STUDIO_BACKENDS;

const STUDIO_ONLY: FindThreadHandoffRepository = async (instanceId) =>
  instanceId === "pwr_studio"
    ? { path: "/Users/operator/src/PwrAgent", matchedBy: "origin" }
    : undefined;

const HANDOFF = "0f0e0d0c-0b0a-4908-8706-050403020100";

function progress(overrides: Partial<ThreadHandoffProgress>): ThreadHandoffProgress {
  return {
    handoffId: HANDOFF,
    sourceThreadId: "thread-1",
    phase: "package",
    link: "connected",
    cancelable: true,
    transport: "single_shot",
    ...overrides,
  };
}

/** A transfer as the window's reducer builds it from main's reports. */
function transfer(
  reports: ThreadHandoffProgress[],
  options: { choice?: ThreadHandoffChoice; failed?: string; agentLabel?: string } = {},
): ThreadHandoffTransfer {
  let state = reduceThreadHandoffTransfers({}, {
    type: "started",
    at: 0,
    handoffId: HANDOFF,
    sourceThreadId: "thread-1",
    threadKey: "codex:thread-1",
    title: "Sketch the release checklist",
    targetLabel: "build-linux",
    ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
    choice: options.choice ?? { targetInstanceId: "pwr_linux", operation: "copy" },
  });
  reports.forEach((report, index) => {
    state = reduceThreadHandoffTransfers(state, { type: "progress", at: (index + 1) * 100, progress: report });
  });
  if (options.failed) {
    state = reduceThreadHandoffTransfers(state, { type: "failed", handoffId: HANDOFF, error: options.failed });
  }
  return state[HANDOFF]!;
}

function renderDialog(props: Partial<Parameters<typeof SendThreadToMachineDialog>[0]> = {}) {
  const onSend = props.onSend ?? vi.fn();
  const onClose = props.onClose ?? vi.fn();
  render(
    <SendThreadToMachineDialog
      source={GIT_SOURCE}
      targets={TARGETS}
      findRepository={STUDIO_ONLY}
      {...props}
      onSend={onSend}
      onClose={onClose}
    />,
  );
  return { dialog: screen.getByRole("dialog", { name: "Send to Another Machine" }), onSend, onClose };
}

function machine(label: string): HTMLElement {
  return screen.getByRole("radio", { name: new RegExp(`^${label}`) });
}

describe("SendThreadToMachineDialog", () => {
  it("says a repository with no remote sends its full history", async () => {
    renderDialog({
      source: { ...GIT_SOURCE, project: { kind: "directory", label: "PwrAgent", path: "C:/src/PwrAgent" } },
    });
    expect(await screen.findByText("This repository has no remote. Its full history travels with the thread."))
      .toBeInTheDocument();
    cleanup();
    renderDialog();
    // A project with an origin settles its lookup without the hint.
    await screen.findByText(/has no project with this origin|Matched by origin/);
    expect(screen.queryByText(/has no remote/)).toBeNull();
  });

  it("lists connected machines and disables the ones that cannot receive, with the reason", async () => {
    renderDialog();
    // An offline machine is not a choice, as in every other machine picker.
    expect(screen.queryByRole("radio", { name: /old-mbp/ })).toBeNull();
    expect(machine("win-test")).toBeDisabled();
    expect(machine("win-test")).toHaveTextContent("Incoming files off");
    expect(machine("win-test")).toHaveAttribute(
      "title",
      "Turn on Allow file push in Settings › Federation on win-test",
    );
    await waitFor(() => {
      expect(machine("studio-mac")).toHaveTextContent("PwrAgent");
    });
    expect(machine("build-linux")).toHaveTextContent("No matching project");
  });

  it("keeps the chosen machine listed after it disconnects, so the send still names it", async () => {
    renderDialog({ initialChoice: { targetInstanceId: "pwr_old", operation: "move" } });
    await waitFor(() => expect(machine("studio-mac")).toHaveTextContent("PwrAgent"));
    expect(machine("old-mbp")).toHaveAttribute("aria-checked", "true");
    expect(machine("old-mbp")).toHaveTextContent("Offline");
    expect(screen.getByRole("button", { name: "Move to old-mbp" })).toBeDisabled();
  });

  it("defaults to Copy on the first available machine", async () => {
    renderDialog();
    await waitFor(() => expect(machine("studio-mac")).toHaveTextContent("PwrAgent"));
    expect(machine("build-linux")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /^Copy/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /^Move/ })).toHaveAttribute("aria-checked", "false");
  });

  it("prefills the receiver's repository from its project index and names the match", async () => {
    renderDialog();
    act(() => machine("studio-mac").click());
    // The hint describes the field; it is not part of the field's name.
    const input = screen.getByRole("textbox", { name: "Repository on studio-mac" });
    await waitFor(() => expect(input).toHaveValue("/Users/operator/src/PwrAgent"));
    expect(input).toHaveAccessibleDescription(
      "Matched by origin github.com/pwrdrvr/pwragent. A new worktree uses the source branch when available, or starts detached at the source commit.",
    );
    expect(screen.getByRole("button", { name: "Copy to studio-mac" })).toBeEnabled();
  });

  it("passes configured remotes to the lookup and describes a shared remote match", async () => {
    const project = { ...GIT_SOURCE.project!, repositoryKeys: ["github.com/pwrdrvr/pwragent", "github.com/upstream/pwragent"] };
    const findRepository = vi.fn<FindThreadHandoffRepository>(async () => ({
      path: "/home/fixture/PwrAgent", matchedBy: "remote",
    }));
    renderDialog({ source: { ...GIT_SOURCE, project }, findRepository });
    const input = screen.getByRole("textbox", { name: "Repository on build-linux" });
    await waitFor(() => expect(input).toHaveValue("/home/fixture/PwrAgent"));
    expect(findRepository).toHaveBeenCalledWith("pwr_linux", project);
    expect(input).toHaveAccessibleDescription(
      "Matched by a configured Git remote. A new worktree uses the source branch when available, or starts detached at the source commit.",
    );
  });

  it("holds Send until a machine with no matching project has a typed path", async () => {
    renderDialog();
    await waitFor(() => expect(machine("build-linux")).toHaveTextContent("No matching project"));
    const send = screen.getByRole("button", { name: "Copy to build-linux" });
    expect(send).toBeDisabled();
    expect(screen.getByText(/build-linux has no project with this origin/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: /Repository on build-linux/ }), {
      target: { value: "/srv/src/PwrAgent" },
    });
    expect(send).toBeEnabled();
  });

  it("keeps a typed path when the lookup answers after it", async () => {
    let answer: (value: Awaited<ReturnType<FindThreadHandoffRepository>>) => void = () => {};
    renderDialog({
      findRepository: () => new Promise((resolve) => {
        answer = resolve;
      }),
    });
    const input = screen.getByRole("textbox", { name: /Repository on build-linux/ });
    fireEvent.change(input, { target: { value: "/srv/src/PwrAgent" } });
    await act(async () => {
      answer({ path: "/home/ops/PwrAgent", matchedBy: "name" });
    });
    expect(input).toHaveValue("/srv/src/PwrAgent");
  });

  it("sends the machine, operation and receiver path the operator chose", async () => {
    const { onSend } = renderDialog();
    act(() => machine("studio-mac").click());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /Repository on studio-mac/ }))
        .toHaveValue("/Users/operator/src/PwrAgent"));
    act(() => screen.getByRole("radio", { name: /^Move/ }).click());
    await act(async () => {
      screen.getByRole("button", { name: "Move to studio-mac" }).click();
    });
    expect(onSend).toHaveBeenCalledWith({
      targetInstanceId: "pwr_studio",
      operation: "move",
      targetRepositoryPath: "/Users/operator/src/PwrAgent",
      continuation: {
        backend: "codex",
        model: "gpt-5.5",
        reasoningEffort: "high",
        executionMode: "default",
        summaryMode: "agent",
      },
    });
  });

  it("summarizes what is sent from the row's last Git probe", async () => {
    renderDialog();
    await waitFor(() => expect(machine("studio-mac")).toHaveTextContent("PwrAgent"));
    expect(screen.getByText(
      "History summary, 2 unpushed commits, 5 changed files and 1 untracked file on fix/crlf-installer",
    )).toBeInTheDocument();
    expect(screen.getByText("Pull request link, schedules, messaging bindings, ignored files"))
      .toBeInTheDocument();
  });

  it("discloses non-Git workspace copying before sending, with no repository field", async () => {
    const { onSend } = renderDialog({
      source: PLAIN_SOURCE,
    });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText(/This thread has no Git project/)).toBeInTheDocument();
    expect(screen.getByText(/including hidden files/)).toBeInTheDocument();
    expect(screen.getByText(/Remove sensitive files before sending/)).toBeInTheDocument();
    expect(screen.getByText(/Symlinks pointing outside the workspace/)).toBeInTheDocument();
    expect(screen.queryByText(/Files in this workspace are not copied/)).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {
      screen.getByRole("button", { name: "Copy to build-linux" }).click();
    });
    expect(onSend).toHaveBeenCalledWith({
      targetInstanceId: "pwr_linux",
      operation: "copy",
      continuation: { backend: "codex", executionMode: "default", summaryMode: "agent" },
    });
  });

  it("lists the steps while sending, and Escape minimises instead of closing", () => {
    const onMinimise = vi.fn();
    const { onClose } = renderDialog({
      source: PLAIN_SOURCE,
      transfer: transfer([progress({ phase: "send", bytesCommitted: 610, bytesTotal: 1000 })]),
      onMinimise,
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("heading", { name: "Copying to build-linux" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Send to build-linux" })).toHaveAttribute("aria-valuenow", "61");
    expect(screen.getByRole("button", { name: "Cancel Copy" })).toBeEnabled();
    pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(onMinimise).toHaveBeenCalledTimes(1);
    act(() => screen.getByRole("button", { name: "Run in Background" }).click());
    expect(onMinimise).toHaveBeenCalledTimes(2);
  });

  it("lists a continuation Move's steps, from the summary to the lock here", () => {
    const choice: ThreadHandoffChoice = {
      targetInstanceId: "pwr_linux",
      operation: "move",
      continuation: { backend: "claude", summaryMode: "agent" },
    };
    const { rerender } = render(
      <SendThreadToMachineDialog
        source={PLAIN_SOURCE}
        targets={TARGETS}
        transfer={transfer([progress({ phase: "summarize", summarize: "agent" })], { choice, agentLabel: "Claude" })}
        onSend={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const steps = screen.getByRole("list", { name: "Moving steps" });
    expect(within(steps).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "Write the handoff summary",
      "Package history and changes",
      "Send to build-linux",
      "Open the thread on build-linux",
      "Lock and settle here",
    ]);
    expect(screen.getByText("Claude is writing the handoff summary")).toBeInTheDocument();
    const locking = transfer([
      progress({ phase: "summarize", summarize: "wait" }),
      progress({ phase: "lock", cancelable: false }),
    ], { choice, agentLabel: "Claude" });
    rerender(
      <SendThreadToMachineDialog
        source={PLAIN_SOURCE}
        targets={TARGETS}
        transfer={locking}
        onSend={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText("Checking this thread before locking it")).toBeInTheDocument();
    expect(threadHandoffEyebrow(locking)).toBe("Locking here");
    expect(threadHandoffEyebrow(transfer([progress({ phase: "summarize" })], { choice }))).toBe("Summarizing");
  });

  it("withholds Cancel once the receiver may be creating the thread", () => {
    const onCancelTransfer = vi.fn();
    renderDialog({
      source: PLAIN_SOURCE,
      transfer: transfer([
        progress({ phase: "send", bytesCommitted: 1000, bytesTotal: 1000 }),
        progress({ phase: "import", cancelable: false }),
      ]),
      onCancelTransfer,
    });
    const cancel = screen.getByRole("button", { name: "Cancel Copy" });
    expect(cancel).toBeDisabled();
    expect(cancel).toHaveAttribute("data-tooltip", expect.stringContaining("build-linux is creating the thread"));
  });

  it("offers Retry Now while a dropped link holds the send", () => {
    const onRetryNow = vi.fn();
    renderDialog({
      source: PLAIN_SOURCE,
      transfer: transfer([progress({ phase: "send", bytesCommitted: 400, bytesTotal: 1000, link: "waiting", transport: "resumable" })]),
      onRetryNow,
    });
    expect(screen.getByText(/The connection to build-linux dropped/)).toBeInTheDocument();
    act(() => screen.getByRole("button", { name: "Retry Now" }).click());
    expect(onRetryNow).toHaveBeenCalledTimes(1);
  });

  it("shows the backend's error and keeps the choices for a retry", () => {
    renderDialog({
      source: PLAIN_SOURCE,
      transfer: transfer([], {
        choice: { targetInstanceId: "pwr_linux", operation: "move" },
        failed: "Cancel the source thread's scheduled actions before Move, or use Copy.",
      }),
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Cancel the source thread's scheduled actions before Move, or use Copy.",
    );
    expect(screen.getByRole("radio", { name: /^Move/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Move to build-linux" })).toBeEnabled();
  });

  it("asks what to do with a running turn instead of holding Send", async () => {
    const { onSend } = renderDialog({ source: { ...PLAIN_SOURCE, busy: true } });
    const group = screen.getByRole("radiogroup", { name: "Current turn" });
    expect(within(group).getByRole("radio", { name: /^Wrap up/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText(/Sending becomes available/)).toBeNull();
    act(() => screen.getByRole("radio", { name: /^Move/ }).click());
    const send = screen.getByRole("button", { name: "Wrap Up and Move to build-linux" });
    expect(send).toBeEnabled();
    act(() => within(group).getByRole("radio", { name: /^Stop now/ }).click());
    await act(async () => {
      screen.getByRole("button", { name: "Move to build-linux" }).click();
    });
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      continuation: expect.objectContaining({ runningPolicy: "stop" }),
    }));
  });

  it("offers no wrap-up to an agent that takes no message mid-turn, and waits instead", async () => {
    const { onSend } = renderDialog({
      source: { ...PLAIN_SOURCE, backend: "acp:kimi", backendLabel: "Kimi", busy: true },
    });
    const group = screen.getByRole("radiogroup", { name: "Current turn" });
    const wrapUp = within(group).getByRole("radio", { name: /^Wrap up/ });
    expect(wrapUp).toHaveAttribute("aria-disabled", "true");
    expect(wrapUp).toHaveAttribute(
      "data-tooltip",
      "This agent can't take a message mid-turn. Choose Wait or Stop now.",
    );
    expect(within(group).getByRole("radio", { name: /^Wait/ })).toHaveAttribute("aria-checked", "true");
    act(() => wrapUp.click());
    expect(wrapUp).toHaveAttribute("aria-checked", "false");
    await act(async () => {
      screen.getByRole("button", { name: "Copy to build-linux" }).click();
    });
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      continuation: expect.objectContaining({ backend: "acp:kimi", runningPolicy: "wait" }),
    }));
  });

  it("continues on this thread's agent, model, effort and access when the receiver offers them", async () => {
    const { onSend } = renderDialog({
      source: CODEX_SOURCE,
      targets: [TARGETS[2]!],
      loadTargetBackends: loadStudioBackends,
    });
    const agent = await screen.findByRole("combobox", { name: "Agent" });
    expect(agent).toHaveAttribute("data-value", "codex");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveAttribute("data-value", "gpt-5.5");
    expect(screen.getByRole("combobox", { name: "Effort" })).toHaveAttribute("data-value", "high");
    expect(screen.getByRole("combobox", { name: "Access" })).toHaveAttribute("data-value", "default");
    expect(screen.getByText("Same as this thread unless you change it.")).toBeInTheDocument();
    // An agent the receiver has not set up is listed, not offered.
    expect(selectOptionLabels(agent)).toEqual(["Codex", "Claude", "Kimi"]);
    await act(async () => {
      screen.getByRole("button", { name: "Copy to studio-mac" }).click();
    });
    expect(onSend).toHaveBeenCalledWith({
      targetInstanceId: "pwr_studio",
      operation: "copy",
      continuation: {
        backend: "codex",
        model: "gpt-5.5",
        reasoningEffort: "high",
        executionMode: "default",
        summaryMode: "agent",
      },
    });
  });

  it("switches to the receiver's defaults for another agent and says what changes", async () => {
    const { onSend } = renderDialog({
      source: CODEX_SOURCE,
      targets: [TARGETS[2]!],
      loadTargetBackends: loadStudioBackends,
    });
    const agent = await screen.findByRole("combobox", { name: "Agent" });
    chooseSelectOption(agent, "Claude");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveAttribute("data-value", "opus-5.5");
    // Opus offers this thread's effort, so it carries over.
    expect(screen.getByRole("combobox", { name: "Effort" })).toHaveAttribute("data-value", "high");
    expect(screen.getByText("Switching from Codex · GPT-5.5 to Claude · Opus 5.5.")).toBeInTheDocument();
    act(() => screen.getByRole("button", { name: "Add instructions for the next agent" }).click());
    const note = screen.getByRole("textbox", { name: "Instructions for the next agent" });
    expect(note).toHaveAttribute("maxLength", "2000");
    fireEvent.change(note, { target: { value: "  Run the installer tests first.  " } });
    act(() => screen.getByRole("radio", { name: "Transcript digest" }).click());
    await act(async () => {
      screen.getByRole("button", { name: "Copy to studio-mac" }).click();
    });
    expect(onSend).toHaveBeenCalledWith({
      targetInstanceId: "pwr_studio",
      operation: "copy",
      continuation: {
        backend: "claude",
        model: "opus-5.5",
        reasoningEffort: "high",
        executionMode: "default",
        summaryMode: "digest",
        instructions: "Run the installer tests first.",
      },
    });
  });

  it("raises the continuation to Full Access only through the Full Access warning", async () => {
    renderDialog({
      source: CODEX_SOURCE,
      targets: [TARGETS[2]!],
      loadTargetBackends: loadStudioBackends,
      fullAccessWarningDismissed: false,
    });
    const access = await screen.findByRole("combobox", { name: "Access" });
    chooseSelectOption(access, "Full Access");
    const warning = screen.getByRole("dialog", { name: "Enable Full Access?" });
    expect(access).toHaveAttribute("data-value", "default");
    act(() => within(warning).getByRole("button", { name: "I Understand and Accept the Risks" }).click());
    await waitFor(() => expect(access).toHaveAttribute("data-value", "full-access"));
  });

  it("lists a receiver that cannot continue threads as needing an update", () => {
    const needsUpdate: ThreadHandoffTarget = { instanceId: "pwr_mini", label: "mac-mini", availability: "needs-update" };
    renderDialog({
      source: PLAIN_SOURCE,
      targets: [needsUpdate],
      initialChoice: { targetInstanceId: "pwr_mini", operation: "copy" },
    });
    expect(machine("mac-mini")).toBeDisabled();
    expect(machine("mac-mini")).toHaveTextContent("Needs update");
    const send = screen.getByRole("button", { name: "Copy to mac-mini" });
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleDescription("Update PwrAgent on mac-mini to continue threads there.");
  });

  it("builds a transcript digest when this thread's agent cannot run here", () => {
    renderDialog({ source: { ...PLAIN_SOURCE, backendLabel: "Codex", backendAvailable: false } });
    const agent = screen.getByRole("radio", { name: "Agent writes it" });
    expect(agent).toHaveAttribute("aria-disabled", "true");
    expect(agent).toHaveAttribute("data-tooltip", "Codex isn't available here, so PwrAgent builds a transcript digest.");
    expect(screen.getByRole("radio", { name: "Transcript digest" })).toHaveAttribute("aria-checked", "true");
  });

  it("closes on Escape when idle and keeps Tab inside", async () => {
    const { dialog, onClose } = renderDialog();
    await waitFor(() => expect(machine("studio-mac")).toHaveTextContent("PwrAgent"));
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
