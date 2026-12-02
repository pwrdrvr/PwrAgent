import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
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

const THREADS = {
  "codex-1": {
    id: "codex-1",
    title: "Codex thread 1",
    titleSource: "explicit" as const,
    source: "codex" as const,
    updatedAt: 1,
    linkedDirectories: [],
    inbox: { inInbox: false },
  },
  "codex-2": {
    id: "codex-2",
    title: "Codex thread 2",
    titleSource: "explicit" as const,
    source: "codex" as const,
    updatedAt: 2,
    linkedDirectories: [],
    inbox: { inInbox: false },
  },
  "claude-1": {
    id: "claude-1",
    title: "Claude thread 1",
    titleSource: "explicit" as const,
    source: "claude" as const,
    updatedAt: 3,
    linkedDirectories: [],
    inbox: { inInbox: false },
  },
} satisfies Record<string, NavigationThreadSummary>;

type ThreadId = keyof typeof THREADS;

type DrawerCommand =
  | { kind: "openMenu" }
  | { kind: "dismiss" }
  | { kind: "switchThread"; target: ThreadId }
  | { kind: "startupFailed"; scope: "global" | "active" | "other"; server: "atlas" | "codex_apps" }
  | { kind: "loginHintMessage"; server: "atlas" | "codex_apps" }
  | { kind: "oauthCompleted"; success: boolean; server: "atlas" | "codex_apps" }
  | { kind: "resolveRpc"; index: number };

const drawerCommandArb: fc.Arbitrary<DrawerCommand> = fc.oneof(
  fc.constant({ kind: "openMenu" as const }),
  fc.constant({ kind: "dismiss" as const }),
  fc.record({
    kind: fc.constant("switchThread" as const),
    target: fc.constantFrom<ThreadId>("codex-1", "codex-2", "claude-1"),
  }),
  fc.record({
    kind: fc.constant("startupFailed" as const),
    scope: fc.constantFrom<"global" | "active" | "other">("global", "active", "other"),
    server: fc.constantFrom<"atlas" | "codex_apps">("atlas", "codex_apps"),
  }),
  fc.record({
    kind: fc.constant("loginHintMessage" as const),
    server: fc.constantFrom<"atlas" | "codex_apps">("atlas", "codex_apps"),
  }),
  fc.record({
    kind: fc.constant("oauthCompleted" as const),
    success: fc.boolean(),
    server: fc.constantFrom<"atlas" | "codex_apps">("atlas", "codex_apps"),
  }),
  fc.record({
    kind: fc.constant("resolveRpc" as const),
    index: fc.integer({ min: 0, max: 3 }),
  }),
);

const drawerScenarioArb = fc.array(drawerCommandArb, {
  minLength: 1,
  maxLength: 12,
  size: "max",
});

async function replayDrawerScenario(commands: DrawerCommand[]): Promise<void> {
  let activeThreadId: ThreadId = "codex-1";
  let expectedOpen = false;
  const expectedInventoryCalls: string[] = [];
  const actualInventoryCalls: string[] = [];
  const pendingRpcs: Array<{ threadId: string; resolve: () => void }> = [];
  const agentEventHandlers = new Set<(event: AgentEvent) => void>();
  function emitAgentEvent(event: AgentEvent) {
    for (const handle of agentEventHandlers) handle(event);
  }

  const desktopApi: NonNullable<ThreadViewProps["desktopApi"]> = {
    onAgentEvent: (callback) => {
      agentEventHandlers.add(callback);
      return () => { agentEventHandlers.delete(callback); };
    },
    listThreadMcpServers: vi.fn((request) => {
      actualInventoryCalls.push(`${request.backend}:${request.threadId}`);
      const deferred = Promise.withResolvers<{
        backend: "codex" | "claude";
        threadId: string;
        detail: "toolsAndAuthOnly" | "full";
        servers: Array<{
          name: string;
          environmentId: null;
          authStatus: "notLoggedIn";
          tools: string[];
        }>;
      }>();
      pendingRpcs.push({
        threadId: request.threadId,
        resolve: () =>
          deferred.resolve({
            backend: request.backend === "claude" ? "claude" : "codex",
            threadId: request.threadId,
            detail: request.detail ?? "toolsAndAuthOnly",
            servers: [
              { name: "atlas", environmentId: null, authStatus: "notLoggedIn", tools: [] },
              { name: "codex_apps", environmentId: null, authStatus: "notLoggedIn", tools: [] },
            ],
          }),
      });
      return deferred.promise;
    }),
  };

  const makeProps = (threadId: ThreadId): Omit<ThreadViewProps, "terminals"> => ({
    activeTurnId: "turn-1",
    activeTurnStartedAt: 1000,
    addOptimisticUserMessage: () => "optimistic-1",
    backends: [
      {
        kind: "codex",
        label: "Codex app server",
        available: true,
        methods: ["thread/list", "thread/read", "turn/start", "skills/list"],
        capabilities: {
          listThreads: true,
          createThread: false,
          resumeThread: true,
          renameThread: false,
          readThread: true,
          startTurn: true,
          interruptTurn: false,
          steerTurn: false,
          transcriptPagination: false,
          toolUse: true,
          approvalRequests: false,
          multiDirectoryThreads: true,
        },
        executionModes: [
          { mode: "default", label: "Default Access", available: true, isDefault: true },
        ],
      },
    ],
    clearPendingRequest: () => undefined,
    composerDisabled: false,
    desktopApi,
    loading: false,
    loadingMore: false,
    messageCount: 1,
    onLoadOlder: async () => undefined,
    removeOptimisticMessage: () => undefined,
    selectedThread: THREADS[threadId],
    skills: [],
    transcriptEntries: [
      { type: "message", id: "m-1", role: "user", text: "Hello" },
    ],
  });

  const rendered = render(<ThreadView {...makeProps(activeThreadId)} />);

  const check = (label: string) => {
    const panel = screen.queryByRole("complementary", { name: /^(Codex|Claude) MCPs/ });
    expect({
      label,
      drawerOpen: Boolean(panel),
      inventoryCalls: actualInventoryCalls,
    }).toEqual({
      label,
      drawerOpen: expectedOpen,
      inventoryCalls: expectedInventoryCalls,
    });
  };

  try {
    check("initial");
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "openMenu") {
        fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
        const menuLabel = THREADS[activeThreadId].source === "claude"
          ? "Claude MCPs…"
          : "Codex MCPs…";
        fireEvent.click(screen.getByRole("menuitem", { name: menuLabel }));
        expectedOpen = true;
        expectedInventoryCalls.push(`${THREADS[activeThreadId].source}:${activeThreadId}`);
      } else if (cmd.kind === "dismiss") {
        if (!expectedOpen) continue;
        const closeLabel = THREADS[activeThreadId].source === "claude"
          ? "Close Claude MCPs"
          : "Close Codex MCPs";
        fireEvent.click(screen.getByRole("button", { name: closeLabel }));
        expectedOpen = false;
      } else if (cmd.kind === "switchThread") {
        if (cmd.target === activeThreadId) continue;
        activeThreadId = cmd.target;
        expectedOpen = false;
        rendered.rerender(<ThreadView {...makeProps(activeThreadId)} />);
      } else if (cmd.kind === "startupFailed") {
        const threadId = cmd.scope === "global"
          ? undefined
          : cmd.scope === "active"
            ? activeThreadId
            : activeThreadId === "codex-1" ? "codex-2" : "codex-1";
        await act(async () => {
          emitAgentEvent({
            backend: "codex",
            notification: {
              method: "mcpServer/startupStatus/updated",
              params: {
                ...(threadId ? { threadId } : {}),
                name: cmd.server,
                status: "failed",
                error: "Unauthorized",
              },
            } as AppServerNotification,
          });
          await Promise.resolve();
        });
      } else if (cmd.kind === "loginHintMessage") {
        await act(async () => {
          emitAgentEvent({
            backend: "codex",
            notification: {
              method: "item/completed",
              params: {
                threadId: activeThreadId,
                item: {
                  type: "agentMessage",
                  text: `Run \`codex mcp login ${cmd.server}\` first.`,
                },
              },
            } as AppServerNotification,
          });
          await Promise.resolve();
        });
      } else if (cmd.kind === "oauthCompleted") {
        await act(async () => {
          emitAgentEvent({
            backend: "codex",
            notification: {
              method: "mcpServer/oauthLogin/completed",
              params: {
                name: cmd.server,
                success: cmd.success,
              },
            } as AppServerNotification,
          });
          await Promise.resolve();
        });
      } else if (cmd.kind === "resolveRpc") {
        if (pendingRpcs.length === 0) continue;
        const entry = pendingRpcs.splice(cmd.index % pendingRpcs.length, 1)[0]!;
        await act(async () => {
          entry.resolve();
          await Promise.resolve();
        });
      }
      check(`${step}:${cmd.kind}`);
    }
  } finally {
    rendered.unmount();
  }
}

describe("MCP inventory drawer model", () => {
  // Catches pre-fix cross-thread bleed: a threadless mcpServer/startupStatus/updated
  // failure from any Codex server queried inventory and auto-opened the drawer.
  it("does not auto-open on a global failed MCP startup notice", () =>
    replayDrawerScenario([
      { kind: "startupFailed", scope: "global", server: "atlas" },
      { kind: "resolveRpc", index: 0 },
    ]));

  // Catches pre-fix repeated re-opening after dismissal: dismissing cleared
  // mcpInventoryRequest, but the next failed startup notice popped it open again.
  it("does not reopen after dismissal on repeated failed MCP startup notices", () =>
    replayDrawerScenario([
      { kind: "openMenu" },
      { kind: "resolveRpc", index: 0 },
      { kind: "dismiss" },
      { kind: "startupFailed", scope: "active", server: "atlas" },
      { kind: "resolveRpc", index: 0 },
    ]));

  // Catches pre-fix in-flight RPC vs dismissal race: dismissing while a hint
  // lookup was in flight still opened the drawer when the lookup resolved.
  it("does not pop back open when an in-flight check resolves after dismissal", () =>
    replayDrawerScenario([
      { kind: "openMenu" },
      { kind: "startupFailed", scope: "global", server: "codex_apps" },
      { kind: "dismiss" },
      { kind: "resolveRpc", index: 1 },
      { kind: "resolveRpc", index: 0 },
    ]));

  // Catches pre-fix stale mcpSignInCheck across A -> B -> A navigation:
  // switching away did not cancel the pending check, so returning to A let it pop open.
  it("does not pop open from a stale check after switching threads and returning", () =>
    replayDrawerScenario([
      { kind: "startupFailed", scope: "active", server: "atlas" },
      { kind: "switchThread", target: "codex-2" },
      { kind: "switchThread", target: "codex-1" },
      { kind: "resolveRpc", index: 0 },
    ]));

  // Catches pre-fix agentMessage regex false positive on `codex mcp login <name>`.
  it("does not auto-open when an agent message mentions codex mcp login", () =>
    replayDrawerScenario([
      { kind: "loginHintMessage", server: "atlas" },
      { kind: "resolveRpc", index: 0 },
    ]));

  // Shrunk counterexample caught by MBT: switching threads while the drawer is open
  // mounted McpInventoryPanel on the destination thread for one render and fired an
  // unsolicited listThreadMcpServers RPC before ThreadView's effect cleared state.
  it("does not mount or fetch MCP inventory for the destination thread on thread switch", () =>
    replayDrawerScenario([
      { kind: "openMenu" },
      { kind: "switchThread", target: "claude-1" },
    ]));

  // Each generated replay mounts a full ThreadView. CI runs the named counterexamples above.
  it.runIf(process.env.PWRAGENT_MBT_MCP_DRAWER === "1")("keeps drawer visibility and inventory fetches strictly tied to explicit operator opens", async () => {
    await fc.assert(fc.asyncProperty(drawerScenarioArb, replayDrawerScenario), {
      numRuns: 5,
    });
  });
});
