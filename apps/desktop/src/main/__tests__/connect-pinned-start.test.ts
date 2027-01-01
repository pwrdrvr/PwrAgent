import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { MaterializeDirectoryLaunchpadOptions } from "@pwragent/shared/contracts/agent";
import { connectOwnerPort } from "../federation/connect-owner";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { createThreadTodoRunners } from "../thread-todos/thread-todo-runtime";
import { gatewayId, link } from "./helpers/connect-topology";
import { talk, voiceGateway } from "./helpers/phone-voice";

const running = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../thread-todos/thread-todo-runtime", async importOriginal => ({
  ...await importOriginal<typeof import("../thread-todos/thread-todo-runtime")>(),
  getThreadTodoService: () => running.service,
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({ instanceLabel: "Studio 1" }) }),
}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));
beforeEach(() => { vi.useFakeTimers({ toFake: ["performance"] }); });
afterEach(() => { vi.useRealTimers(); });

// #5992. Gateway reads A's card and asks permission to launch on S. A sends
// the reviewed command to S. S calls the gateway back after preparation.
it.each(["accept", "revoke", "missing"])("runs the pinned card through the card service and destination receipt (%s)", async change => {
  const gateway = await voiceGateway(7, 22, undefined, true);
  const [source, target] = gateway.owners;
  if (!source?.db || !target?.db) throw new Error("Missing desktops");
  target.state.launch = true;
  for (const peer of [gateway.gateway, source]) {
    peer.grants.set(target.id, 7);
    target.grants.set(peer.id, 7);
    await link(peer, target, 22);
  }
  const app = source.app;
  if (!("client" in app)) throw new Error("Missing desktop client");
  const legacy = vi.fn();
  const remote = new DesktopRemoteBackend(() => app.client(target.id), () => [], new FederationRpcEndpoint({
    localInstanceId: source.id, remoteInstanceId: target.id, sendEnvelope: legacy,
  }), async response => response);
  const effects: string[] = [];
  const prepare = vi.fn(async (_request: unknown, options: MaterializeDirectoryLaunchpadOptions) => {
    if (change === "revoke") target.grants.set(gatewayId, 3);
    if (!options.admitPhoneStart) throw new Error("Missing admission");
    await options.admitPhoneStart();
    effects.push(target.id);
    return { backend: "codex", threadId: "new", executionMode: "default", workMode: "local" };
  });
  Object.assign(target.backend, { materializeDirectoryLaunchpad: prepare });
  const project = { key: "directory:/repo", path: "/repo", label: "Repo" };
  const destination = { instanceId: target.id, instanceLabel: "Studio 2", isLocal: false };
  const directory = { ...project, kind: "directory" as const, hasLaunchpad: true, threadKeys: [] };
  const runtime = {
    health: async () => ({ instanceId: source.id, peers: [{ id: target.id, status: "connected", label: "Studio 2", capabilities: ["thread_navigation"] }] }),
    remoteBackend: () => remote,
    remoteNavigationQueryPage: async () => ({ protocol: 2, complete: true, directories: [directory] }),
    remoteNavigationLaunchpadConfig: async () => ({ protocol: 2, directoryKey: project.key,
      defaults: { backend: "codex", executionMode: "full-access", workMode: "local" } }),
    mountCreatedThreadOnTurnViewers: async () => [],
  };
  const runners = createThreadTodoRunners({
    registry: { readThreadHandoffSettings: async () => ({ executionMode: "full-access" }), buildThreadTodoMessageOrigin: async ({ todo }: { todo: unknown }) => ({
      kind: "agent", operatorApproved: true, threadTodo: todo, sourceThread: { backend: "codex", threadId: "same" },
    }) } as never,
    federation: async () => ({ ok: true, data: { ...destination, complete: true, projects: change === "missing" ? [] : [directory] } }) as never,
    federationWithOrigin: origin => createFederationAgentToolsHandler({
      runtime: () => runtime as never, operatorApproved: true, collectHostInfo: async () => ({}) as never, resolveMessageOrigin: () => origin,
    }),
  });
  const todos = new ThreadTodoService({ store: new ThreadTodoStore(source.db), runners });
  running.service = todos;
  const { todo } = todos.add({ backend: "codex", threadId: "same", targetProject: project,
    input: { title: "Audit repo", action: { type: "start_thread", prompt: "Run the audit.", executionMode: "default",
      directorDestination: destination, placement: "top_level" } } });
  gateway.desks.get(source.id)!.state.todos = [todo];
  source.owner.todos!.runAction = connectOwnerPort({ onEvent: () => () => {} } as never, {} as never).todos!.runAction;
  const line = await talk(await gateway.dial());
  const { value: listing } = await gateway.voice.tool("list_waiting");
  const args = { key: listing.items[0].key, instanceId: source.id };
  await gateway.voice.tool("read_waiting", args);
  const { value } = await gateway.voice.tool("ask_for_approval", args);
  expect(value.say).toContain("Studio 2");
  await line.say({ speaking: true });
  gateway.voice.said("assistant", value.say);
  vi.advanceTimersByTime(9000);
  await line.say({ speaking: false });
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  await line.say({ hearing: true });
  vi.advanceTimersByTime(400);
  await line.say({ hearing: false });
  gateway.voice.said("user", "Go ahead and approve it.");
  await vi.waitFor(() => expect(["allowed", "closed"]).toContain(line.state()));
  expect(legacy).not.toHaveBeenCalled();
  expect(prepare, JSON.stringify(line.asks().at(-1))).toHaveBeenCalledTimes(change === "missing" ? 0 : 1);
  expect(effects).toEqual(change === "accept" ? [target.id] : []);
  expect(line.state()).toBe(change === "accept" ? "allowed" : "closed");
  expect(gateway.voice.speak).not.toHaveBeenCalledWith(expect.stringContaining("don’t know"));
  expect(todos.findForThread({ id: todo.id, backend: "codex", threadId: "same" }).status).toBe(change === "accept" ? "done" : "open");
});
