import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  LaunchpadMachineControl,
  MachineChipValue,
} from "../../composer/LaunchpadMachineChip";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import {
  ThreadView as ThreadViewWithTerminals,
  type ThreadViewProps,
} from "../ThreadView";

function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadViewWithTerminals {...props} terminals={terminals} />;
}

afterEach(() => {
  cleanup();
});

const baseProps: Omit<ThreadViewProps, "terminals"> = {
  addOptimisticUserMessage: () => "optimistic-1",
  backends: [],
  clearPendingRequest: () => undefined,
  composerDisabled: false,
  loading: false,
  loadingMore: false,
  messageCount: 0,
  skills: [],
  transcriptEntries: [],
  onLoadOlder: async () => undefined,
  removeOptimisticMessage: () => undefined,
};

const machine: LaunchpadMachineControl = {
  local: { label: "Harbor Mac / default", shortLabel: "Harbor", instanceId: "harbor" },
  targets: [{ availability: "available", instanceId: "studio", label: "Studio Mac" }],
  project: { kind: "directory", label: "Example", path: "/repo" },
  localHasProject: true,
  planRetarget: async () => undefined,
};

describe("ThreadView machine chip", () => {
  it("puts the launchpad's machine picker in the title rail, not the composer Where panel", () => {
    render(
      <ThreadView
        {...baseProps}
        launchpadMachine={machine}
        selectedDirectory={{
          key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
        }}
        selectedLaunchpad={{
          backend: "codex", directoryKey: "directory:/repo", directoryKind: "directory",
          directoryLabel: "Example", directoryPath: "/repo", executionMode: "default",
          prompt: "", workMode: "worktree", createdAt: 1, updatedAt: 1,
        }}
      />,
    );

    const picker = screen.getByRole("button", { name: /^Machine(?::|$)/ });
    expect(picker).toHaveTextContent("Harbor");
    expect(picker.closest(".thread-header__machine")).not.toBeNull();
    const settings = screen.getByLabelText("New thread settings");
    expect(within(settings).queryByRole("button", { name: /^Machine(?::|$)/ })).toBeNull();
    fireEvent.click(within(settings).getByRole("button", { name: /^Where: Example/ }));
    const panel = screen.getByRole("dialog", { name: "Where this thread runs" });
    expect(within(panel).queryByRole("button", { name: /^Machine(?::|$)/ })).toBeNull();
  });

  it("keeps the machine chip in the title rail while a new thread is starting", () => {
    const launchpad = {
      backend: "codex" as const,
      directoryKey: "directory:/repo",
      directoryKind: "directory" as const,
      directoryLabel: "Example",
      directoryPath: "/repo",
      executionMode: "default" as const,
      prompt: "Hello",
      workMode: "worktree" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    render(
      <ThreadView
        {...baseProps}
        launchpadMachine={machine}
        pendingLaunchpadCreation={{
          operationId: "op-1",
          submittedAt: 1_700_000_000_000,
          selectionKey: "launchpad:directory:/repo",
          setupProgressKey: "launchpad:directory:/repo",
          directoryKey: "directory:/repo",
          directoryLabel: "Example",
          composerScopeKey: "launchpad:directory:/repo",
          title: "Hello",
          input: [{ type: "text", text: "Hello" }],
          launchpad,
        }}
        selectedDirectory={{
          key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
        }}
        selectedLaunchpad={launchpad}
      />,
    );

    const picker = screen.getByRole("button", { name: /^Machine(?::|$)/ });
    expect(picker).toHaveTextContent("Harbor");
    expect(picker).toBeDisabled();
    expect(picker.closest(".thread-header__machine")).not.toBeNull();
  });

  it("names the thread's machine in the same place", () => {
    const thread: NavigationThreadSummary = {
      id: "created", source: "codex", title: "Created", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false },
    };
    render(
      <ThreadView
        {...baseProps}
        selectedThread={thread}
        threadMachine={{ label: "Harbor Mac / default", shortLabel: "Harbor", instanceId: "harbor" }}
      />,
    );

    const chip = screen.getByLabelText("Runs on Harbor");
    expect(chip.closest(".thread-header__machine")).not.toBeNull();
    expect(
      within(screen.getByLabelText("Thread settings")).queryByLabelText("Runs on Harbor"),
    ).toBeNull();
  });
});

type MachineTarget = "local" | "studio";
type BackendChoice = "codex" | "acp:antigravity";

type ModelView =
  | { kind: "empty" }
  | {
      kind: "launchpad";
      dir: "repoA" | "repoB";
      backend: BackendChoice;
      subthread: boolean;
      starting: boolean;
      target: MachineTarget;
    }
  | {
      kind: "thread";
      id: string;
      backend: BackendChoice;
      target: MachineTarget;
    };

type ModelState = {
  view: ModelView;
  hasPeers: boolean;
  studioOffline: boolean;
};

type Command =
  | {
      kind: "selectLaunchpad";
      dir: "repoA" | "repoB";
      backend: BackendChoice;
      subthread: boolean;
      target: MachineTarget;
    }
  | { kind: "startLaunchpad" }
  | { kind: "finishCreation" }
  | { kind: "selectThread"; id: "t1" | "t2"; backend: BackendChoice; target: MachineTarget }
  | { kind: "selectEmpty" }
  | { kind: "togglePeers" }
  | { kind: "toggleOffline" }
  | { kind: "retargetMachine"; target: MachineTarget }
  | { kind: "toggleWherePanel" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("selectLaunchpad" as const),
    dir: fc.constantFrom("repoA" as const, "repoB" as const),
    backend: fc.constantFrom("codex" as const, "acp:antigravity" as const),
    subthread: fc.boolean(),
    target: fc.constantFrom("local" as const, "studio" as const),
  }),
  fc.constant({ kind: "startLaunchpad" as const }),
  fc.constant({ kind: "finishCreation" as const }),
  fc.record({
    kind: fc.constant("selectThread" as const),
    id: fc.constantFrom("t1" as const, "t2" as const),
    backend: fc.constantFrom("codex" as const, "acp:antigravity" as const),
    target: fc.constantFrom("local" as const, "studio" as const),
  }),
  fc.constant({ kind: "selectEmpty" as const }),
  fc.constant({ kind: "togglePeers" as const }),
  fc.constant({ kind: "toggleOffline" as const }),
  fc.record({
    kind: fc.constant("retargetMachine" as const),
    target: fc.constantFrom("local" as const, "studio" as const),
  }),
  fc.constant({ kind: "toggleWherePanel" as const }),
);

function buildThreadViewProps(state: ModelState): Omit<ThreadViewProps, "terminals"> {
  if (state.view.kind === "empty") {
    return baseProps;
  }
  const studioAvailability = state.studioOffline ? ("offline" as const) : ("available" as const);
  if (state.view.kind === "launchpad") {
    const dirLabel = state.view.dir === "repoA" ? "RepoA" : "RepoB";
    const dirPath = state.view.dir === "repoA" ? "/repo-a" : "/repo-b";
    const directoryKey = state.view.subthread
      ? `subthread:${dirPath}:parent-1`
      : `directory:${dirPath}`;
    const launchpad: NavigationLaunchpadDraft = {
      backend: state.view.backend,
      directoryKey,
      directoryKind: "directory",
      directoryLabel: dirLabel,
      directoryPath: dirPath,
      executionMode: "default",
      prompt: state.view.starting ? "Hello" : "",
      workMode: "worktree",
      ...(state.view.subthread ? { parentThreadId: "parent-1" } : {}),
      createdAt: 1,
      updatedAt: 1,
    };
    const launchpadMachine: LaunchpadMachineControl | undefined = state.hasPeers
      ? {
          ...(state.view.target === "studio" ? { currentInstanceId: "studio" } : {}),
          local: { label: "Harbor Mac / default", shortLabel: "Harbor", instanceId: "harbor" },
          targets: [{
            availability: studioAvailability,
            instanceId: "studio",
            label: "Studio Mac / work",
            shortLabel: "Studio",
          }],
          project: { kind: "directory", label: dirLabel, path: dirPath },
          localHasProject: true,
          ...(state.view.subthread ? {} : { planRetarget: async () => undefined }),
        }
      : undefined;
    return {
      ...baseProps,
      launchpadMachine,
      selectedDirectory: {
        key: `directory:${dirPath}`,
        kind: "directory",
        label: dirLabel,
        path: dirPath,
      },
      selectedLaunchpad: launchpad,
      ...(state.view.starting
        ? {
            pendingLaunchpadCreation: {
              operationId: `op-${state.view.dir}`,
              submittedAt: 1_700_000_000_000,
              selectionKey: `launchpad:${directoryKey}`,
              setupProgressKey: `launchpad:${directoryKey}`,
              directoryKey,
              directoryLabel: dirLabel,
              composerScopeKey: `launchpad:${directoryKey}`,
              title: "Hello",
              input: [{ type: "text" as const, text: "Hello" }],
              launchpad,
            },
          }
        : {}),
    };
  }
  const thread: NavigationThreadSummary = {
    id: state.view.id,
    source: state.view.backend,
    title: `Thread ${state.view.id}`,
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
  const threadMachine: MachineChipValue | undefined = state.hasPeers
    ? state.view.target === "studio"
      ? {
          label: "Studio Mac / work",
          shortLabel: "Studio",
          instanceId: "studio",
          remote: true,
          offline: state.studioOffline,
        }
      : { label: "Harbor Mac / default", shortLabel: "Harbor", instanceId: "harbor" }
    : undefined;
  return {
    ...baseProps,
    selectedThread: thread,
    threadMachine,
  };
}

function readActualMachineState() {
  const slots = Array.from(document.querySelectorAll<HTMLElement>(".thread-header__machine"));
  const slot = slots[0];
  const headerButton = slot?.querySelector<HTMLButtonElement>("button");
  const headerFixed = slot?.querySelector<HTMLElement>(".composer__fixed-value--machine");
  const headerChipKind = headerButton
    ? headerButton.disabled
      ? "disabled"
      : "interactive"
    : headerFixed
      ? "fixed"
      : "none";
  const headerChipLabel = headerButton?.textContent?.trim()
    ?? headerFixed?.textContent?.trim()
    ?? null;
  const headerChipOffline = headerButton
    ? Boolean(headerButton.closest(".composer-dropdown--offline"))
    : headerFixed
      ? headerFixed.getAttribute("data-offline") === "true"
      : false;
  const settings = screen.queryByLabelText("New thread settings")
    ?? screen.queryByLabelText("Thread settings");
  const composerHasMachineButton = settings
    ? Boolean(within(settings).queryByRole("button", { name: /^Machine(?::|$)/ }))
    : false;
  const whereDialog = screen.queryByRole("dialog", { name: "Where this thread runs" });
  const whereDialogHasMachineButton = whereDialog
    ? Boolean(within(whereDialog).queryByRole("button", { name: /^Machine(?::|$)/ }))
    : false;
  return {
    headerSlotCount: slots.length,
    headerChipKind,
    headerChipLabel,
    headerChipOffline,
    composerHasMachineButton,
    whereDialogHasMachineButton,
    composerMachineIdCount: document.querySelectorAll("#composer-machine").length,
  };
}

function expectedMachineState(state: ModelState) {
  if (state.view.kind === "empty" || !state.hasPeers) {
    return {
      headerSlotCount: 0,
      headerChipKind: "none",
      headerChipLabel: null,
      headerChipOffline: false,
      composerHasMachineButton: false,
      whereDialogHasMachineButton: false,
      composerMachineIdCount: 0,
    };
  }
  const label = state.view.target === "studio" ? "Studio" : "Harbor";
  const offline = state.view.target === "studio" && state.studioOffline;
  if (state.view.kind === "thread") {
    return {
      headerSlotCount: 1,
      headerChipKind: "fixed",
      headerChipLabel: label,
      headerChipOffline: offline,
      composerHasMachineButton: false,
      whereDialogHasMachineButton: false,
      composerMachineIdCount: 0,
    };
  }
  if (state.view.subthread) {
    return {
      headerSlotCount: 1,
      headerChipKind: "fixed",
      headerChipLabel: label,
      headerChipOffline: offline,
      composerHasMachineButton: false,
      whereDialogHasMachineButton: false,
      composerMachineIdCount: 0,
    };
  }
  return {
    headerSlotCount: 1,
    headerChipKind: state.view.starting ? "disabled" : "interactive",
    headerChipLabel: label,
    headerChipOffline: offline,
    composerHasMachineButton: false,
    whereDialogHasMachineButton: false,
    composerMachineIdCount: 1,
  };
}

function replayMachineChipScenario(initial: ModelState, commands: readonly Command[]) {
  let state: ModelState = initial;
  const rendered = render(<ThreadView {...buildThreadViewProps(state)} />);
  try {
    expect({ step: "initial", ...readActualMachineState() }).toEqual({
      step: "initial",
      ...expectedMachineState(state),
    });

    for (const [index, cmd] of commands.entries()) {
      if (cmd.kind === "selectLaunchpad") {
        state = {
          ...state,
          view: {
            kind: "launchpad",
            dir: cmd.dir,
            backend: cmd.backend,
            subthread: cmd.subthread,
            starting: false,
            target: cmd.target,
          },
        };
      } else if (cmd.kind === "startLaunchpad") {
        if (state.view.kind !== "launchpad" || state.view.starting) continue;
        state = { ...state, view: { ...state.view, starting: true } };
      } else if (cmd.kind === "finishCreation") {
        if (state.view.kind !== "launchpad" || !state.view.starting) continue;
        state = {
          ...state,
          view: {
            kind: "thread",
            id: `created-${index}`,
            backend: state.view.backend,
            target: state.view.target,
          },
        };
      } else if (cmd.kind === "selectThread") {
        state = {
          ...state,
          view: {
            kind: "thread",
            id: cmd.id,
            backend: cmd.backend,
            target: cmd.target,
          },
        };
      } else if (cmd.kind === "selectEmpty") {
        state = { ...state, view: { kind: "empty" } };
      } else if (cmd.kind === "togglePeers") {
        state = { ...state, hasPeers: !state.hasPeers };
      } else if (cmd.kind === "toggleOffline") {
        state = { ...state, studioOffline: !state.studioOffline };
      } else if (cmd.kind === "retargetMachine") {
        if (state.view.kind !== "launchpad" || state.view.subthread || state.view.starting) continue;
        state = { ...state, view: { ...state.view, target: cmd.target } };
      } else if (cmd.kind === "toggleWherePanel") {
        if (state.view.kind !== "launchpad" || state.view.starting) continue;
        const whereButton = screen.queryByRole("button", { name: /^Where:/ });
        if (whereButton) {
          fireEvent.click(whereButton);
        }
        expect({ step: `${index}:${cmd.kind}`, ...readActualMachineState() }).toEqual({
          step: `${index}:${cmd.kind}`,
          ...expectedMachineState(state),
        });
        continue;
      }

      rendered.rerender(<ThreadView {...buildThreadViewProps(state)} />);
      expect({ step: `${index}:${cmd.kind}`, ...readActualMachineState() }).toEqual({
        step: `${index}:${cmd.kind}`,
        ...expectedMachineState(state),
      });
    }
  } finally {
    rendered.unmount();
  }
}

describe("ThreadView machine chip model", () => {
  it("keeps the header chip in sync across launchpad, starting, thread, peer, and offline transitions", () => {
    const initialArb: fc.Arbitrary<ModelState> = fc.record({
      view: fc.oneof(
        fc.constant({ kind: "empty" as const }),
        fc.record({
          kind: fc.constant("launchpad" as const),
          dir: fc.constantFrom("repoA" as const, "repoB" as const),
          backend: fc.constantFrom("codex" as const, "acp:antigravity" as const),
          subthread: fc.boolean(),
          starting: fc.boolean(),
          target: fc.constantFrom("local" as const, "studio" as const),
        }),
        fc.record({
          kind: fc.constant("thread" as const),
          id: fc.constantFrom("t1" as const, "t2" as const),
          backend: fc.constantFrom("codex" as const, "acp:antigravity" as const),
          target: fc.constantFrom("local" as const, "studio" as const),
        }),
      ),
      hasPeers: fc.boolean(),
      studioOffline: fc.boolean(),
    });

    fc.assert(
      fc.property(
        initialArb,
        fc.array(commandArb, { minLength: 1, maxLength: 16, size: "max" }),
        replayMachineChipScenario,
      ),
      { numRuns: 5 },
    );
  });
});
