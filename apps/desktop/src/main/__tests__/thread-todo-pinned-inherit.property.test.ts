import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AppServerBackendKind, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { CreateInstanceThreadToolArgs } from "@pwragent/shared/contracts/federation-tools";
import {
  resolveThreadTodoModelSettings,
  threadTodoSeenExecutionMode,
  type ThreadTodo,
  type ThreadTodoModelSettings,
} from "@pwragent/shared/contracts/thread-todos";
import type { PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import {
  createThreadTodoRunners,
  getThreadTodoService,
  installThreadTodoRuntime,
  resetThreadTodoServiceForTests,
  type ThreadTodoRunnerRegistry,
} from "../thread-todos/thread-todo-runtime";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// The rule: naming a machine on a start card changes where the thread
// starts, never what it inherits. The oracle is the same card without the
// machine, so neither side repeats the implementation's own derivation.

const MODES: ThreadExecutionMode[] = ["default", "auto", "full-access"];
const MODELS: Record<string, string[]> = {
  codex: ["codex-default", "codex-other"],
  claude: ["claude-default", "claude-other"],
  "acp:antigravity": ["gemini-default", "gemini-other"],
};
const BACKENDS = Object.keys(MODELS) as AppServerBackendKind[];
const options = (backend: AppServerBackendKind) => MODELS[backend]!.map((id, index) => ({
  id, label: id, current: index === 0, reasoningEfforts: ["medium", "high"],
}));

/** Model ids pick from this provider's usual rows; whole rows replace them. */
function peerCatalog(backend: AppServerBackendKind, models: string[] | PeerModel[]) {
  const modelOptions = models.map((model) => typeof model === "string"
    ? options(backend).find((option) => option.id === model)! : model);
  return {
    models: modelOptions.map((option) => option.id), modelOptions,
    defaultModel: modelOptions.find((option) => option.current)?.id,
  };
}

type Source = { backend: AppServerBackendKind; model: number; reasoningEffort: string; executionMode: ThreadExecutionMode };
type Named = { backend?: AppServerBackendKind; model?: number; reasoningEffort?: string; executionMode?: ThreadExecutionMode };
type PeerModel = { id: string; current?: boolean; defaultContextVariant?: boolean; reasoningEfforts: string[] };
type Scenario = { source: Source; named: Named; projectBackend: AppServerBackendKind };

let cwd: string;
beforeAll(async () => { cwd = await mkdtemp(join(tmpdir(), "pwragent-todo-pin-")); });
afterAll(() => rm(cwd, { recursive: true, force: true }));

async function raiseAndStart(
  { source, named, projectBackend }: Scenario,
  pin?: "local" | "peer",
  // The desktop sends a peer start the settings its card shows; a phone sends none.
  sendsSettings = true,
  peerModels: Partial<Record<AppServerBackendKind, string[] | PeerModel[]>> = MODELS,
  extra: { remembered?: ThreadTodoModelSettings; updateEffort?: string } = {},
) {
  const db = openInMemoryStateDb();
  try {
    vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
    vi.spyOn(appState, "getAppOverlayStore").mockReturnValue(new SqliteOverlayStore(db));
    let handler: PwrAgentThreadTodoHandler | undefined;
    const startThread = vi.fn(async (params: Record<string, unknown>) => ({ backend: params.backend, threadId: "new" }));
    const registry = {
      onEvent: () => () => {},
      isPrivateDirectorWorker: () => false,
      setPwrAgentThreadTodoHandler: (value: PwrAgentThreadTodoHandler) => { handler = value; },
      resolveThreadWorkspaceCwd: async () => cwd,
      resolveThreadPrimaryDirectory: async () => undefined,
      readThreadHandoffSettings: async () => ({
        model: MODELS[source.backend]![source.model], reasoningEffort: source.reasoningEffort,
        executionMode: source.executionMode,
      }),
      readBackendModelOptions: async (backend: AppServerBackendKind) => ({ models: options(backend) }),
      listBackends: async () => ({
        backends: BACKENDS.map((kind) => ({
          kind, label: kind, available: true, capabilities: { createThread: true },
          executionModes: MODES.map((mode) => ({ mode, available: true })),
          launchpadOptions: { models: options(kind) },
        })),
      }),
      buildThreadTodoMessageOrigin: async () => ({ kind: "agent", operatorApproved: true }),
      renameThread: async () => {},
      startThread,
      startTurn: async () => ({}),
    };
    const key = pin === "peer" ? "directory:/peer" : "directory:" + cwd;
    const project = { key, label: "Repo", path: pin === "peer" ? "/peer" : cwd, kind: "directory" as const };
    const created: CreateInstanceThreadToolArgs[] = [];
    const federation = vi.fn(async (request: { operation: string; args: unknown }) => {
      if (request.operation === "create_instance_thread") {
        created.push(request.args as CreateInstanceThreadToolArgs);
        return { ok: true as const, data: {
          instanceId: "machine", instanceLabel: "Machine", isLocal: false, backend: "codex", threadId: "new",
          executionMode: "default", groupingMode: "none", message: "Created",
        } };
      }
      return { ok: true as const, data: {
        instanceId: "machine", instanceLabel: "Machine", isLocal: pin === "local", complete: true,
        backends: BACKENDS.filter((backend) => peerModels[backend]).map((backend) => ({
          backend, label: backend, ...peerCatalog(backend, peerModels[backend]!),
          executionModes: MODES.map((mode) => ({ mode, available: true })),
        })),
        // The provider the project last used, which need not be the thread's.
        projects: [{ ...project, backend: projectBackend, hasLaunchpad: true }],
      } };
    });
    installThreadTodoRuntime({
      registry: registry as unknown as DesktopBackendRegistry,
      federation: federation as never,
      broadcast: () => {}, listProjects: async () => [project], readDefaultMergeMethod: () => "squash",
      feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
    });
    const thread = { backend: source.backend, threadId: "source" };
    const { todo: added } = await handler!.add(thread, {
      title: "Follow up", project: key,
      ...(pin ? { instanceId: "machine" } : {}),
      action: {
        type: "start_thread", prompt: "Go",
        ...(named.backend ? { backend: named.backend } : {}),
        ...(named.model !== undefined ? { model: MODELS[named.backend ?? source.backend]![named.model] } : {}),
        ...(named.reasoningEffort ? { reasoningEffort: named.reasoningEffort } : {}),
        ...(named.executionMode ? { executionMode: named.executionMode } : {}),
      },
    });
    const todo = extra.updateEffort
      ? await handler!.update(thread, { id: added.id }, { action: { reasoningEffort: extra.updateEffort } })
      : added;
    const store = new ThreadTodoStore(db);
    if (extra.remembered) store.setThreadModelSettings(source.backend, "source", extra.remembered);
    const service = getThreadTodoService();
    service.setRunners(createThreadTodoRunners({
      registry: registry as unknown as ThreadTodoRunnerRegistry,
      listProjects: async () => [project],
      isLocalInstance: () => pin === "local",
      federation: federation as never,
    }));
    const [card] = await service.withDispatchDefaults([todo]) as [ThreadTodo];
    const shown = {
      settings: resolveThreadTodoModelSettings({
        thread: card.dispatchDefaults!.thread!, action: card.action, lastDispatch: card.dispatchDefaults!.lastDispatch,
      }).settings,
      executionMode: (card.action?.type === "start_thread" ? card.action.executionMode : undefined)
        ?? card.dispatchDefaults!.threadExecutionMode,
    };
    const finished = await service.runAction(todo.id, {
      ...(card.action?.type === "start_thread" ? { seenExecutionMode: threadTodoSeenExecutionMode(card.action) } : {}),
      ...(pin === "peer" && sendsSettings ? { modelSettings: shown.settings } : {}),
    });
    expect(finished.error).toBeUndefined();
    const call = (pin === "peer" ? created[0] : startThread.mock.calls[0]![0]) as Record<string, unknown>;
    const started = {
      backend: call.backend, model: call.model, reasoningEffort: call.reasoningEffort, executionMode: call.executionMode,
    };
    return { shown, started, remembered: store.getThreadModelSettings(source.backend, "source") };
  } finally {
    resetThreadTodoServiceForTests();
    vi.restoreAllMocks();
    db.close();
  }
}

const reported: Scenario = {
  source: { backend: "acp:antigravity", model: 1, reasoningEffort: "high", executionMode: "full-access" },
  named: {}, projectBackend: "codex",
};

it.each([
  ["local", true], ["peer", true], ["peer", false],
] as const)("inherits the raising thread's settings on a card pinned to a %s machine (client sends settings: %s)", async (pin, sends) => {
  const expected = {
    backend: "acp:antigravity", model: "gemini-other", reasoningEffort: "high", executionMode: "full-access",
  };
  const { shown, started } = await raiseAndStart(reported, pin, sends);
  expect({ ...shown.settings, executionMode: shown.executionMode }).toEqual(expected);
  expect(started).toEqual(expected);
});

it("keeps the provider a peer offers when it lacks the model, and the peer's default when it lacks both", async () => {
  const start = async (models: Partial<Record<AppServerBackendKind, string[]>>) =>
    (await raiseAndStart(reported, "peer", false, models)).started;
  expect(await start({ ...MODELS, "acp:antigravity": ["gemini-default"] }))
    .toMatchObject({ backend: "acp:antigravity", model: undefined, executionMode: "full-access" });
  expect(await start({ codex: MODELS.codex })).toMatchObject({ backend: undefined, model: undefined });
});

it("carries a model named without its provider to a pinned peer", async () => {
  const { started } = await raiseAndStart({ ...reported, named: { model: 0 } }, "peer", false);
  expect(started).toMatchObject({ backend: "acp:antigravity", model: "gemini-default" });
});

it("starts a phone's pinned peer card on the remembered settings it showed", async () => {
  const remembered = { backend: "claude" as const, model: "claude-other", reasoningEffort: "medium" };
  const { shown, started } = await raiseAndStart(reported, "peer", false, MODELS, { remembered });
  expect(shown.settings).toEqual(remembered);
  expect(started).toMatchObject(remembered);
});

it("keeps a bare Claude model id that the peer offers as its default context window", async () => {
  const rows = ["claude-other[200k]", "claude-other[1m]"].map((id, index) => ({
    id, defaultContextVariant: index === 0, reasoningEfforts: ["medium", "high"],
  }));
  const source = { ...reported.source, backend: "claude" as const };
  const { started } = await raiseAndStart({ ...reported, source }, "peer", false, {
    claude: [{ id: "claude-default", current: true, reasoningEfforts: ["medium"] }, ...rows],
  });
  expect(started).toMatchObject({ backend: "claude", model: "claude-other", reasoningEffort: "high" });
});

it.each(["add", "update"] as const)("checks an effort named alone on %s against the model the pinned card inherits", async (tool) => {
  const start = (inherited: string[], fallback: string[]) => raiseAndStart(
    { ...reported, named: tool === "add" ? { reasoningEffort: "xhigh" } : {} }, "peer", false,
    { "acp:antigravity": [
      { id: "gemini-default", current: true, reasoningEfforts: fallback },
      { id: "gemini-other", reasoningEfforts: inherited },
    ] },
    tool === "update" ? { updateEffort: "xhigh" } : {},
  );
  expect((await start(["xhigh"], ["medium"])).started)
    .toMatchObject({ backend: "acp:antigravity", model: "gemini-other", reasoningEffort: "xhigh" });
  await expect(start(["medium"], ["xhigh"])).rejects.toThrow(/does not offer reasoning effort/);
});

it("refuses a pinned peer card whose model the destination provider lacks", async () => {
  await expect(raiseAndStart({ ...reported, named: { model: 1 } }, "peer", false,
    { ...MODELS, "acp:antigravity": ["gemini-default"] })).rejects.toThrow(/No model named/);
});

it.each([undefined, "local"] as const)("does not remember an agent's proposal as the operator's pick (pin: %s)", async (pin) => {
  const named = { backend: "codex" as const, model: 1, reasoningEffort: "high" };
  expect((await raiseAndStart({ ...reported, named }, pin)).remembered).toBeUndefined();
  const remembered = { backend: "claude" as const, model: "claude-other", reasoningEffort: "medium" };
  expect((await raiseAndStart({ ...reported, named }, pin, true, MODELS, { remembered })).remembered).toEqual(remembered);
});

it("shows and starts a pinned card exactly as the same card without a machine", async () => {
  const scenario: fc.Arbitrary<Scenario> = fc.record({
    source: fc.record({
      backend: fc.constantFrom(...BACKENDS), model: fc.integer({ min: 0, max: 1 }),
      reasoningEffort: fc.constantFrom("medium", "high"), executionMode: fc.constantFrom(...MODES),
    }),
    named: fc.record({
      backend: fc.constantFrom(...BACKENDS), model: fc.integer({ min: 0, max: 1 }),
      executionMode: fc.constantFrom(...MODES),
    }, { requiredKeys: [] }),
    projectBackend: fc.constantFrom(...BACKENDS),
  });
  await fc.assert(fc.asyncProperty(scenario, async (input) => {
    expect(await raiseAndStart(input, "local")).toEqual(await raiseAndStart(input));
  }), { numRuns: 5 });
});

it("reads the raising thread once for a page of its pinned cards", async () => {
  const db = openInMemoryStateDb();
  try {
    const service = new ThreadTodoService({ store: new ThreadTodoStore(db) });
    const read = vi.fn(async () => ({ thread: { backend: "codex" as const }, threadExecutionMode: "auto" as const }));
    service.setDispatchSettingsReader(read);
    const cards = Array.from({ length: 40 }, (_, index) => service.add({
      backend: "codex", threadId: "source-" + index % 2, targetProject: { key: "directory:/repo", label: "Repo", path: "/repo" },
      input: { title: "Card " + index, action: {
        type: "start_thread", prompt: "Go", placement: "top_level",
        directorDestination: { instanceId: "machine", instanceLabel: "Machine", isLocal: true },
      } },
    }).todo);
    const shown = await service.withDispatchDefaults(cards);
    expect(shown.every((card) => card.dispatchDefaults?.threadExecutionMode === "auto")).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});
