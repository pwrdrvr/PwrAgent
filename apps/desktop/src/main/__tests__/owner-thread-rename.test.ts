import { expect, it, vi } from "vitest";
import { ThreadNamingLifecycle } from "@pwragent/owner-core/thread-naming-lifecycle";
import type { RenameThreadRequest } from "@pwragent/shared/contracts/normalized-app-server";
import { Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { localEngine, ownerCapabilities } from "../app-server/owner-capabilities";
import { FederationCoordinator } from "../federation/federation-coordinator";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;

it.each([false, true])("applies the same conditional rename and publishes once across owner engines (gateway %s)", async routed => {
  const graph = await network(routed);
  const { backend, owner, renameThread, legacy } = graph;
  const host = ownerCapabilities(owner.desktop.registry);
  const rename = vi.spyOn(host.threads, "rename");
  let title = "before";
  const emit = vi.fn();
  const write = vi.fn(async ({ threadId, name }: RenameThreadRequest) => {
    title = name;
    return { threadId };
  });
  const naming = new ThreadNamingLifecycle({
    readName: async () => title, readTitle: async () => undefined, renameProvider: write,
    getAgent: async () => undefined, setAgent: vi.fn(), invalidate: vi.fn(), emit, now: Date.now,
  });
  renameThread.mockImplementation((request: RenameThreadRequest) => naming.renameThread(request));
  const local = FederationCoordinator.select(undefined, {
    local: () => localEngine("owner", host), remote: () => { throw new Error("Unexpected remote access"); },
  });
  const standalone = legacyClient(graph);
  const path = routed ? ["viewer", "gateway"] : ["viewer"];
  for (const [name, engine] of [
    ["local", local], ["standalone", standalone.engine], ["native", backend],
  ] as const) {
    const request = { ...thread, name, expectedName: title };
    await expect(engine.renameThread(request)).resolves.toMatchObject(thread);
    expect(rename.mock.calls.at(-1)?.[0]).toMatchObject({
      owner: "owner", principal: name === "local" ? "owner" : "viewer",
      route: name === "local" ? ["owner"] : path, grants: { renameThread: true },
    });
    await expect(engine.renameThread({ ...request, name: "stale" })).rejects.toThrow();
    expect(title).toBe(name);
    expect(write).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", notification: { method: "thread/name/updated",
        params: { threadId: "t", threadName: name, titleSource: "explicit" } },
    });
    write.mockClear();
    emit.mockClear();
  }
  expect(rename).toHaveBeenCalledTimes(6);
  expect(legacy).not.toHaveBeenCalled();
  standalone.capabilities.length = 0;
  await expect(standalone.engine.renameThread({ ...thread, name: "no grant" })).rejects.toThrow();
  graph.last.pin.scopes = graph.last.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  graph.last.server.refresh();
  const foreign = { ...thread, threadId: "foreign", name: "denied" };
  await expect(backend.renameThread(foreign)).rejects.toMatchObject({ code: WireErrorCode.ERR_LINK_ORIGIN_FENCED });
  expect(write).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each(["viewer", "gateway"])("refuses a native rename on the viewer's own thread after the %s loses turn control", async peer => {
  const graph = await network(true);
  const { owner, renameThread } = graph;
  const viewer = [...owner.caps];
  owner.sourceCapabilities.set("viewer", viewer);
  expect(owner.engine.origins.get(thread.backend, thread.threadId)).toBe("viewer");
  renameThread.mockResolvedValue({ ...thread, renamedAt: 1 });
  await graph.backend.renameThread({ ...thread, name: "before" });
  const granted = peer === "viewer" ? viewer : owner.caps;
  granted.splice(granted.indexOf("turn_control"), 1);
  await expect(graph.backend.renameThread({ ...thread, name: "after" })).rejects.toThrow();
  expect(renameThread).toHaveBeenCalledOnce();
  // The standalone connection's own capability set remains authoritative.
  await legacyClient(graph).engine.renameThread({ ...thread, name: "standalone" });
  expect(renameThread).toHaveBeenCalledTimes(2);
});

it("does not try legacy after an unsupported target or an uncertain native rename", async () => {
  const { backend, renameThread, legacy } = await network(false);
  await expect(backend.dispatchDesktop({
    tag: "thread.rename", target: { ...thread, backend: "unknown" },
    typedInput: { title: "unsupported" }, createdAtMs: BigInt(Date.now()), requestId: "unsupported",
  })).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(renameThread).not.toHaveBeenCalled();
  renameThread.mockRejectedValueOnce(new Error("Lost provider response"));
  await expect(backend.renameThread({ ...thread, name: "once" })).rejects.toThrow("Rename was not confirmed");
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("recovers the completed rename receipt after disconnect without repeating the write", async () => {
  const { backend, last, renameThread, legacy, reconnect } = await network(false);
  const entered = Promise.withResolvers<void>();
  const completion = Promise.withResolvers<void>();
  renameThread.mockImplementationOnce(() => {
    entered.resolve();
    return completion.promise;
  });
  const command = {
    tag: "thread.rename", target: thread, requestId: "disconnected", createdAtMs: BigInt(Date.now()),
    typedInput: { title: "accepted" },
  } as const;
  const response = backend.dispatchDesktop(command);
  await entered.promise;
  last.client.close();
  last.server.close();
  completion.resolve();
  await expect(response).rejects.toThrow();
  await reconnect();
  const receipt = await backend.desktopReceipt({
    owner: "owner", tag: command.tag, target: thread, requestId: command.requestId,
  });
  expect(receipt).toMatchObject({ requestId: command.requestId, state: "completed", outcome: "completed" });
  expect(await backend.dispatchDesktop(command)).toEqual(receipt);
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("rejects the old session before a rename can reach the owner", async () => {
  const graph = await network(false);
  const pending = graph.backend.renameThread({ ...thread, name: "old session" });
  graph.last.disconnect();
  await expect(pending).rejects.toThrow();
  await graph.reconnect();
  expect(graph.renameThread).not.toHaveBeenCalled();
});
