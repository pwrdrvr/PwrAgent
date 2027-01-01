import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import fc from "fast-check";
import { useMemo, type ComponentProps } from "react";
import { beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
  ThreadAgentChangeStatus,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import { summarizeThreadAgentChange } from "@pwragent/shared/navigation-state";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { Composer as ProductionComposer } from "../Composer";
import { useComposerDraftStore } from "../useComposerDraftStore";
import { setFollowUpBehaviorForTests } from "../../../test/follow-up-behavior";

// The operator chose Queue, so the accelerator steers.
beforeEach(() => setFollowUpBehaviorForTests("queue"));

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: async (request) => navigationQueryFixture(request, props),
  }), [props.desktopApi]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

beforeAll(() => {
  const rect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const text = Text.prototype as Text & { getClientRects?: () => DOMRect[]; getBoundingClientRect?: () => DOMRect };
  text.getClientRects ??= () => [];
  text.getBoundingClientRect ??= () => rect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => rect;
});

type ScopeId = "agy-1" | "agy-2" | "codex-1" | "launchpad-1" | "launchpad-2";
type ErrorKind = "action" | "open-app" | "agent-thread" | "job-monitor" | "goal" | "agent-change";

const ALERT_LABEL_BY_KIND: Record<ErrorKind, string> = {
  "action": "Action failed",
  "open-app": "Couldn't open application",
  "agent-thread": "Couldn't change agent",
  "job-monitor": "Couldn't change Job Monitors",
  "goal": "Goal not set",
  "agent-change": "Agent change failed",
};

type Command =
  | { kind: "switch"; scope: ScopeId }
  | { kind: "remount" }
  | { kind: "failSteer"; message: string; deferred: boolean }
  | { kind: "failLock"; message: string; deferred: boolean }
  | { kind: "failOpenApp"; message: string; deferred: boolean; missingBridge: boolean }
  | { kind: "failAgentThread"; message: string; deferred: boolean }
  | { kind: "failJobMonitor"; message: string; deferred: boolean }
  | { kind: "failGoal"; message: string }
  | { kind: "setAgentChangeError"; scope: "agy-1" | "agy-2" | "codex-1"; message?: string }
  | { kind: "rejectOldestDeferred" }
  | { kind: "dismiss"; errorKind: ErrorKind }
  | { kind: "rerender" };

const scopeArb = fc.constantFrom<ScopeId>("agy-1", "agy-2", "codex-1", "launchpad-1", "launchpad-2");
const threadScopeArb = fc.constantFrom<"agy-1" | "agy-2" | "codex-1">("agy-1", "agy-2", "codex-1");
const messageArb = fc.constantFrom(
  "The Antigravity turn finished before steering was accepted",
  "Transient backend error",
);
const errorKindArb = fc.constantFrom<ErrorKind>(
  "action",
  "open-app",
  "agent-thread",
  "job-monitor",
  "goal",
  "agent-change",
);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("switch" as const), scope: scopeArb }),
  fc.constant({ kind: "remount" as const }),
  fc.record({ kind: fc.constant("failSteer" as const), message: messageArb, deferred: fc.boolean() }),
  fc.record({ kind: fc.constant("failLock" as const), message: messageArb, deferred: fc.boolean() }),
  fc.record({
    kind: fc.constant("failOpenApp" as const),
    message: messageArb,
    deferred: fc.boolean(),
    missingBridge: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("failAgentThread" as const), message: messageArb, deferred: fc.boolean() }),
  fc.record({ kind: fc.constant("failJobMonitor" as const), message: messageArb, deferred: fc.boolean() }),
  fc.record({ kind: fc.constant("failGoal" as const), message: messageArb }),
  fc.record({
    kind: fc.constant("setAgentChangeError" as const),
    scope: threadScopeArb,
    message: fc.option(messageArb, { nil: undefined }),
  }),
  fc.constant({ kind: "rejectOldestDeferred" as const }),
  fc.record({ kind: fc.constant("dismiss" as const), errorKind: errorKindArb }),
  fc.constant({ kind: "rerender" as const }),
);

const BACKENDS: BackendSummary[] = [
  {
    kind: "acp:antigravity",
    label: "Antigravity",
    available: true,
    methods: ["turn/start", "turn/steer"],
    capabilities: {
      listThreads: true, createThread: true, resumeThread: true, renameThread: false,
      readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
      transcriptPagination: true, toolUse: false, approvalRequests: true, multiDirectoryThreads: true,
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  },
  {
    kind: "codex",
    label: "Codex",
    available: true,
    methods: ["turn/start", "turn/steer"],
    capabilities: {
      listThreads: true, createThread: true, resumeThread: true, renameThread: false,
      readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
      transcriptPagination: true, toolUse: false, approvalRequests: true, multiDirectoryThreads: true,
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  },
];

const APPLICATIONS: DesktopApplicationsSnapshot = {
  editors: [{
    id: "cursor",
    name: "Cursor",
    kind: "editor",
    source: "application",
    canOpenWorkspace: true,
  }],
  terminals: [],
  preferredEditorId: { value: "cursor", source: "default" },
  preferredTerminalId: { value: "", source: "default" },
  gh: {
    enabled: { value: false, source: "default" },
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
  git: {
    path: { value: "", source: "default" },
    discovery: { candidates: [] },
  },
};

function makeThread(
  id: "agy-1" | "agy-2" | "codex-1",
  agentChange?: ThreadAgentChangeStatus,
): NavigationThreadSummary {
  const source = id === "codex-1" ? "codex" : "acp:antigravity";
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source,
    executionMode: "default",
    linkedDirectories: [{
      id: `dir-${id}`,
      label: id,
      path: `/repo/${id}`,
      kind: "local",
    }],
    inbox: { inInbox: false },
    jobMonitorCreationEnabled: true,
    ...(agentChange ? { agentChange } : {}),
  };
}

function makeLaunchpad(id: "launchpad-1" | "launchpad-2"): NavigationLaunchpadDraft {
  return {
    directoryKey: `directory:/repo/${id}`,
    directoryKind: "directory",
    directoryLabel: id,
    directoryPath: `/repo/${id}`,
    backend: "acp:antigravity",
    executionMode: "default",
    prompt: "",
    workMode: "local",
    createdAt: 1,
    updatedAt: 1,
  };
}

type DeferredRejection = {
  originScope: ScopeId;
  originMountGen: number;
  errorKind: ErrorKind;
  message: string;
  reject: () => void;
};

function readVisibleAlerts(): Array<{ label: string; text: string }> {
  return screen.queryAllByRole("alert").map((node) => ({
    label: node.getAttribute("aria-label") ?? "",
    text: node.querySelector(".composer__queued-text")?.textContent ?? node.textContent ?? "",
  }));
}

async function replayComposerErrors(commands: readonly Command[]): Promise<void> {
  const { result: storeResult } = renderHook(() => useComposerDraftStore());
  const draftStore = storeResult.current;

  let currentScope: ScopeId = "agy-1";
  let mountGen = 0;
  let renderSeq = 0;
  let openAppMissingBridge = false;
  const agentChangeByThread: Record<"agy-1" | "agy-2" | "codex-1", ThreadAgentChangeStatus | undefined> = {
    "agy-1": undefined,
    "agy-2": undefined,
    "codex-1": undefined,
  };
  const pendingSteerParked = new Set<ScopeId>();
  const deferredQueue: DeferredRejection[] = [];
  let nextSteerFailure: { message: string; deferred: boolean } | undefined;
  let nextLockFailure: { message: string; deferred: boolean } | undefined;
  let nextOpenAppFailure: { message: string; deferred: boolean } | undefined;
  let nextAgentThreadFailure: { message: string; deferred: boolean } | undefined;
  let nextJobMonitorFailure: { message: string; deferred: boolean } | undefined;
  let nextGoalFailure: { message: string } | undefined;

  // Oracle: expected visible errors for the CURRENT scope only.
  // An error from scope A must never appear on scope B, dismissing hides that
  // error permanently (even across scope round-trips and Composer remounts),
  // late async rejections from another scope never leak into the active scope,
  // and a fresh failure from the same source on the current scope shows again.
  const expectedByScope = new Map<ScopeId, Map<ErrorKind, string>>([
    ["agy-1", new Map()],
    ["agy-2", new Map()],
    ["codex-1", new Map()],
    ["launchpad-1", new Map()],
    ["launchpad-2", new Map()],
  ]);
  const dismissedAgentChangeByScope = new Map<ScopeId, string>();

  const setExpectedError = (scope: ScopeId, errorKind: ErrorKind, message: string): void => {
    expectedByScope.get(scope)!.set(errorKind, message);
  };
  const clearScopeTransientErrors = (scope: ScopeId): void => {
    const map = expectedByScope.get(scope)!;
    map.delete("action");
    map.delete("open-app");
    map.delete("agent-thread");
    map.delete("job-monitor");
    map.delete("goal");
  };

  const steerTurn = vi.fn(() => {
    const spec = nextSteerFailure;
    nextSteerFailure = undefined;
    const message = spec?.message ?? "Steer failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "action",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const onLockThread = vi.fn(() => {
    const spec = nextLockFailure;
    nextLockFailure = undefined;
    const message = spec?.message ?? "Lock failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "action",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const openApplication = vi.fn(() => {
    const spec = nextOpenAppFailure;
    nextOpenAppFailure = undefined;
    const message = spec?.message ?? "Open failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "open-app",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const setThreadAgent = vi.fn(() => {
    const spec = nextAgentThreadFailure;
    nextAgentThreadFailure = undefined;
    const message = spec?.message ?? "Agent change failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "agent-thread",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const onUpdateLaunchpad = vi.fn(() => {
    const spec = nextAgentThreadFailure;
    nextAgentThreadFailure = undefined;
    const message = spec?.message ?? "Agent change failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "agent-thread",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const setThreadJobMonitorCreation = vi.fn(() => {
    const spec = nextJobMonitorFailure;
    nextJobMonitorFailure = undefined;
    const message = spec?.message ?? "Job monitor failed";
    if (spec?.deferred) {
      return new Promise<never>((_, reject) => {
        deferredQueue.push({
          originScope: currentScope,
          originMountGen: mountGen,
          errorKind: "job-monitor",
          message,
          reject: () => reject(new Error(message)),
        });
      });
    }
    return Promise.reject(new Error(message));
  });

  const readThreadGoal = vi.fn(async () => ({ supported: true, goal: null }));
  const setThreadGoal = vi.fn(async () => {
    const spec = nextGoalFailure;
    nextGoalFailure = undefined;
    throw new Error(spec?.message ?? "Goal failed");
  });

  const buildProps = (): ComponentProps<typeof ProductionComposer> => {
    const thread =
      currentScope === "launchpad-1" || currentScope === "launchpad-2"
        ? undefined
        : makeThread(currentScope, agentChangeByThread[currentScope]);
    const launchpad =
      currentScope === "launchpad-1" || currentScope === "launchpad-2"
        ? makeLaunchpad(currentScope)
        : undefined;
    return {
      applications: APPLICATIONS,
      backends: BACKENDS,
      disabled: false,
      directory: {
        key: `directory:/repo/${currentScope}`,
        kind: "directory",
        label: currentScope,
        path: `/repo/${currentScope}`,
      },
      draftStore,
      skills: [],
      ...(thread ? { thread, activeTurnId: `turn-${thread.id}`, onLockThread } : {}),
      ...(launchpad ? { launchpad, onUpdateLaunchpad } : {}),
      desktopApi: {
        steerTurn,
        ...(openAppMissingBridge ? {} : { openApplication }),
        setThreadAgent,
        setThreadJobMonitorCreation,
        readThreadGoal,
        setThreadGoal,
        onAgentEvent: () => () => undefined,
        onCodexRestartStatusChanged: () => () => undefined,
      },
      // Force fresh prop identity when testing background rerenders.
      onShowNotice: renderSeq >= 0 ? vi.fn() : undefined,
    };
  };

  try {
    let rendered = render(<Composer {...buildProps()} />);

    const assertOracle = (stepLabel: string) => {
      const actual = readVisibleAlerts();
      const expectedMap = expectedByScope.get(currentScope)!;
      const expected: Array<{ label: string; text: string }> = [];
      for (const [kind, msg] of expectedMap.entries()) {
        expected.push({ label: ALERT_LABEL_BY_KIND[kind], text: msg });
      }
      expect({
        stepLabel,
        scope: currentScope,
        alerts: actual.sort((a, b) => a.label.localeCompare(b.label) || a.text.localeCompare(b.text)),
      }).toEqual({
        stepLabel,
        scope: currentScope,
        alerts: expected.sort((a, b) => a.label.localeCompare(b.label) || a.text.localeCompare(b.text)),
      });
    };

    for (const [step, cmd] of commands.entries()) {
      const label = `${step}:${cmd.kind}`;
      if (cmd.kind === "switch") {
        if (cmd.scope !== currentScope) {
          clearScopeTransientErrors(currentScope);
          currentScope = cmd.scope;
          await act(async () => {
            rendered.rerender(<Composer {...buildProps()} />);
          });
        }
      } else if (cmd.kind === "remount") {
        clearScopeTransientErrors(currentScope);
        mountGen += 1;
        await act(async () => {
          rendered.unmount();
          rendered = render(<Composer {...buildProps()} />);
        });
      } else if (cmd.kind === "rerender") {
        renderSeq += 1;
        await act(async () => {
          rendered.rerender(<Composer {...buildProps()} />);
        });
      } else if (cmd.kind === "failSteer") {
        if (currentScope === "launchpad-1" || currentScope === "launchpad-2") continue;
        // Once a steer fails without rescue, its pending steer chip stays parked
        // on that scope; Composer does not dispatch a second concurrent steer.
        if (pendingSteerParked.has(currentScope)) continue;
        if (deferredQueue.some((d) => d.originScope === currentScope && d.errorKind === "action")) continue;
        nextSteerFailure = { message: cmd.message, deferred: cmd.deferred };
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: `Steer ${step}` } });
        expectedByScope.get(currentScope)!.delete("action");
        await act(async () => {
          fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter", metaKey: true });
        });
        pendingSteerParked.add(currentScope);
        if (!cmd.deferred) {
          setExpectedError(currentScope, "action", cmd.message);
        }
      } else if (cmd.kind === "failLock") {
        if (currentScope === "launchpad-1" || currentScope === "launchpad-2") continue;
        nextLockFailure = { message: cmd.message, deferred: cmd.deferred };
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: `/lock hold ${step}` } });
        expectedByScope.get(currentScope)!.delete("action");
        await act(async () => {
          fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
        });
        if (!cmd.deferred) {
          setExpectedError(currentScope, "action", cmd.message);
        }
      } else if (cmd.kind === "failOpenApp") {
        if (currentScope === "launchpad-1" || currentScope === "launchpad-2") continue;
        const expectedMessage = cmd.missingBridge
          ? "Desktop bridge is missing openApplication()."
          : cmd.message;
        openAppMissingBridge = cmd.missingBridge;
        nextOpenAppFailure = cmd.missingBridge ? undefined : { message: cmd.message, deferred: cmd.deferred };
        await act(async () => {
          rendered.rerender(<Composer {...buildProps()} />);
        });
        let trigger: HTMLElement | null = screen.queryByRole("button", { name: "Cursor" });
        if (!trigger) {
          const optionsButton = screen.getByRole("button", { name: "Thread options" });
          if (optionsButton.getAttribute("aria-expanded") !== "true") {
            fireEvent.click(optionsButton);
          }
          trigger = screen.queryByRole("menuitem", { name: "Open in Cursor" });
        }
        expect(trigger).not.toBeNull();
        expectedByScope.get(currentScope)!.delete("open-app");
        await act(async () => {
          fireEvent.click(trigger!);
        });
        if (cmd.missingBridge || !cmd.deferred) {
          setExpectedError(currentScope, "open-app", expectedMessage);
        }
      } else if (cmd.kind === "failAgentThread") {
        if (deferredQueue.some((d) => d.originScope === currentScope && (d.errorKind === "agent-thread" || d.errorKind === "job-monitor"))) {
          continue;
        }
        nextAgentThreadFailure = { message: cmd.message, deferred: cmd.deferred };
        const optionsButton = screen.getByRole("button", { name: "Thread options" });
        if (optionsButton.getAttribute("aria-expanded") !== "true") {
          fireEvent.click(optionsButton);
        }
        const toggle = screen.queryByRole("menuitemcheckbox", { name: "Agent thread" });
        if (!toggle || toggle.getAttribute("aria-disabled") === "true") continue;
        expectedByScope.get(currentScope)!.delete("agent-thread");
        await act(async () => {
          fireEvent.click(toggle);
        });
        if (!cmd.deferred) {
          setExpectedError(currentScope, "agent-thread", cmd.message);
        }
      } else if (cmd.kind === "failJobMonitor") {
        if (currentScope === "launchpad-1" || currentScope === "launchpad-2") continue;
        if (deferredQueue.some((d) => d.originScope === currentScope && (d.errorKind === "agent-thread" || d.errorKind === "job-monitor"))) {
          continue;
        }
        nextJobMonitorFailure = { message: cmd.message, deferred: cmd.deferred };
        const optionsButton = screen.getByRole("button", { name: "Thread options" });
        if (optionsButton.getAttribute("aria-expanded") !== "true") {
          fireEvent.click(optionsButton);
        }
        const toggle = screen.queryByRole("menuitemcheckbox", { name: "Job Monitors" });
        if (!toggle || toggle.getAttribute("aria-disabled") === "true") continue;
        expectedByScope.get(currentScope)!.delete("job-monitor");
        await act(async () => {
          fireEvent.click(toggle);
        });
        if (!cmd.deferred) {
          setExpectedError(currentScope, "job-monitor", cmd.message);
        }
      } else if (cmd.kind === "failGoal") {
        if (currentScope !== "codex-1") continue;
        nextGoalFailure = { message: cmd.message };
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: `/goal Ship ${step}` } });
        expectedByScope.get(currentScope)!.delete("action");
        expectedByScope.get(currentScope)!.delete("goal");
        await act(async () => {
          fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
        });
        setExpectedError(currentScope, "goal", cmd.message);
      } else if (cmd.kind === "setAgentChangeError") {
        const previous = agentChangeByThread[cmd.scope];
        agentChangeByThread[cmd.scope] = cmd.message
          ? previous?.error === cmd.message
            ? previous
            : summarizeThreadAgentChange({
              agent: { name: "Fixture agent" },
              requestedAt: step + 1,
              error: cmd.message,
            })
          : undefined;
        const formatted = cmd.message ? `Agent change failed: ${cmd.message}` : undefined;
        if (!formatted) {
          dismissedAgentChangeByScope.delete(cmd.scope);
          expectedByScope.get(cmd.scope)!.delete("agent-change");
        } else if (dismissedAgentChangeByScope.get(cmd.scope) !== formatted) {
          dismissedAgentChangeByScope.delete(cmd.scope);
          setExpectedError(cmd.scope, "agent-change", formatted);
        }
        await act(async () => {
          rendered.rerender(<Composer {...buildProps()} />);
        });
      } else if (cmd.kind === "rejectOldestDeferred") {
        const next = deferredQueue.shift();
        if (!next) continue;
        await act(async () => {
          next.reject();
          await Promise.resolve();
          await Promise.resolve();
        });
        // Only an error from the active scope and current mount may surface.
        if (next.originScope === currentScope && next.originMountGen === mountGen) {
          setExpectedError(currentScope, next.errorKind, next.message);
        }
      } else if (cmd.kind === "dismiss") {
        const targetLabel = ALERT_LABEL_BY_KIND[cmd.errorKind];
        const row = screen.queryByRole("alert", { name: targetLabel });
        if (!row) continue;
        const dismissButton = row.querySelector("button.composer__queued-env-action-dismiss");
        expect(dismissButton).not.toBeNull();
        await act(async () => {
          fireEvent.click(dismissButton!);
        });
        if (cmd.errorKind === "agent-change") {
          const formatted = expectedByScope.get(currentScope)!.get("agent-change");
          if (formatted) dismissedAgentChangeByScope.set(currentScope, formatted);
        }
        expectedByScope.get(currentScope)!.delete(cmd.errorKind);
      }

      assertOracle(label);
    }
  } finally {
    cleanup();
  }
}

describe("composer error lifecycle model", () => {
  // Reported bug: dismissing `Action failed` left `sendErrorState` intact in Composer,
  // so switching to another thread remounted ComposerErrorRow and resurrected the alert.
  it("does not resurrect a dismissed Antigravity steer error when switching threads", async () => {
    await replayComposerErrors([
      {
        kind: "failSteer",
        message: "The Antigravity turn finished before steering was accepted",
        deferred: false,
      },
      { kind: "dismiss", errorKind: "action" },
      { kind: "switch", scope: "agy-2" },
    ]);
  });

  // Same bug on applicationOpenError: neither cleared on Dismiss nor on thread switch,
  // and repeated synchronous missing-bridge failures did not bump occurrence.
  it("isolates open-application errors per scope and reopens repeated sync failures", async () => {
    await replayComposerErrors([
      { kind: "failOpenApp", message: "ignored", deferred: false, missingBridge: true },
      { kind: "dismiss", errorKind: "open-app" },
      { kind: "switch", scope: "agy-2" },
      { kind: "switch", scope: "agy-1" },
      { kind: "failOpenApp", message: "ignored", deferred: false, missingBridge: true },
    ]);
  });

  // Late async rejection started on agy-1 must not leak onto agy-2 after switching.
  it("drops late async steer, open-app, agent-thread, and job-monitor rejections after switching threads", async () => {
    await replayComposerErrors([
      { kind: "failSteer", message: "The Antigravity turn finished before steering was accepted", deferred: true },
      { kind: "failOpenApp", message: "Transient backend error", deferred: true, missingBridge: false },
      { kind: "failAgentThread", message: "Transient backend error", deferred: true },
      { kind: "switch", scope: "agy-2" },
      { kind: "rejectOldestDeferred" },
      { kind: "rejectOldestDeferred" },
      { kind: "rejectOldestDeferred" },
    ]);
  });

  // Dismissing a thread-scoped Job Monitors error did not clear it, so switching away
  // and back remounted ComposerErrorRow and resurrected it.
  it("does not resurrect a dismissed Job Monitors error after switching away and back", async () => {
    await replayComposerErrors([
      { kind: "switch", scope: "codex-1" },
      { kind: "failJobMonitor", message: "Transient backend error", deferred: false },
      { kind: "dismiss", errorKind: "job-monitor" },
      { kind: "switch", scope: "agy-1" },
      { kind: "switch", scope: "codex-1" },
    ]);
  });

  // Dismissing a Codex goal error did not clear useComposerGoal's error state, so
  // switching away and back resurrected it.
  it("does not resurrect a dismissed Codex goal error after switching away and back", async () => {
    await replayComposerErrors([
      { kind: "switch", scope: "codex-1" },
      { kind: "failGoal", message: "Transient backend error" },
      { kind: "dismiss", errorKind: "goal" },
      { kind: "switch", scope: "agy-1" },
      { kind: "switch", scope: "codex-1" },
    ]);
  });

  // Persisted thread.agentChange.error stays on the thread summary across switches
  // and Composer remounts (e.g. thread -> launchpad/settings -> thread).
  it("keeps a dismissed agent-change error hidden across switches and remounts until it clears", async () => {
    await replayComposerErrors([
      { kind: "setAgentChangeError", scope: "agy-1", message: "Transient backend error" },
      { kind: "dismiss", errorKind: "agent-change" },
      { kind: "switch", scope: "agy-2" },
      { kind: "switch", scope: "agy-1" },
      { kind: "remount" },
      { kind: "setAgentChangeError", scope: "agy-1", message: undefined },
      { kind: "setAgentChangeError", scope: "agy-1", message: "Transient backend error" },
    ]);
  });

  it("shows the same agent-change failure again after the owner clears it while another composer is open", async () => {
    await replayComposerErrors([
      { kind: "setAgentChangeError", scope: "codex-1", message: "Offline" },
      { kind: "switch", scope: "codex-1" },
      { kind: "dismiss", errorKind: "agent-change" },
      { kind: "switch", scope: "agy-1" },
      { kind: "setAgentChangeError", scope: "codex-1", message: undefined },
      { kind: "setAgentChangeError", scope: "codex-1", message: "Offline" },
      { kind: "switch", scope: "codex-1" },
    ]);
  });

  it("keeps composer errors isolated and dismissals permanent across scopes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 1, maxLength: 18, size: "max" }),
        replayComposerErrors,
      ),
      { numRuns: 5 },
    );
  });
});
