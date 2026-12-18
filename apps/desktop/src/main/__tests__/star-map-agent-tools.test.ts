// The Star Map Agent tool: what an Agent turn is told about the map the
// operator is looking at, and what it is told when there is no map.
//
// The assertions worth keeping are the honesty ones. A truncated thread
// list has to say it truncated, and a cloud's counts must not shrink just
// because the list did.
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { publishOperatorFocus, readOperatorFocus, resetOperatorFocusRegistry } from "../shell/native-voice/operator-focus-registry";
import { registerWindowChannels } from "../shell/window-channels";
import { describe, expect, it, vi } from "vitest";
import type { PwrAgentStarMapResponse, StarMapViewSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import {
  createStarMapAgentToolsHandler,
  type StarMapAgentToolsDeps,
} from "../star-map/star-map-agent-tools-service";
import { buildPwrAgentStarMapToolDefinitions } from "../agent-tools/pwragent-star-map-agent-tools";
import type {
  AgentToolCallContext,
  AgentToolDispatchResult,
} from "../agent-tools/agent-tool-definition";

function thread(
  overrides: Partial<StarMapViewSnapshot["threads"][number]> & {
    threadKey: string;
  },
): StarMapViewSnapshot["threads"][number] {
  return {
    backend: "codex",
    threadId: overrides.threadKey.split(":")[1] ?? overrides.threadKey,
    title: `Thread ${overrides.threadKey}`,
    instanceId: "local",
    instanceLabel: "This instance",
    isLocal: true,
    visible: true,
    selected: false,
    chatCardOpen: false,
    attention: [],
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<StarMapViewSnapshot> = {},
): StarMapViewSnapshot {
  return {
    capturedAt: 1_000,
    surface: "window",
    layout: "orbit",
    camera: { x: 0, y: 0, scale: 1 },
    viewport: { width: 1280, height: 800 },
    filters: [],
    hideOfflineInstances: false,
    hiddenInstanceCount: 0,
    instances: [
      {
        instanceId: "local",
        label: "This instance",
        isLocal: true,
        threadCount: 2,
        visibleThreadCount: 2,
      },
    ],
    clouds: [
      {
        key: "pwragent",
        label: "PwrAgent",
        instanceId: "local",
        instanceLabel: "This instance",
        isProject: true,
        isParentGroup: false,
        expanded: false,
        threadCount: 2,
        visibleCount: 1,
        hiddenCount: 1,
        threadKeys: ["codex:a", "codex:b"],
      },
    ],
    threads: [
      thread({ threadKey: "codex:a", cloudKey: "pwragent" }),
      thread({ threadKey: "codex:b", cloudKey: "pwragent", visible: false }),
    ],
    selectedThreadKeys: [],
    openChatCardThreadKeys: [],
    matchedThreadCount: 2,
    ...overrides,
  };
}

function expectOk<TOperation extends "read_star_map_view">(
  response: PwrAgentStarMapResponse<TOperation>,
): Extract<PwrAgentStarMapResponse<TOperation>, { ok: true }> {
  if (!response.ok) {
    throw new Error(`expected ok, got ${response.error.code}`);
  }
  return response as Extract<
    PwrAgentStarMapResponse<TOperation>,
    { ok: true }
  >;
}

describe("read_star_map_view", () => {
  it("reports how stale the published view is", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () => snapshot({ capturedAt: 4_000 }),
      now: () => 5_500,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: {},
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.ageMs).toBe(1_500);
  });

  it("fails with a recoverable message when no map is open", async () => {
    const handler = createStarMapAgentToolsHandler({ readView: () => undefined });
    const response = await handler({
      operation: "read_star_map_view",
      context: {},
      args: {},
    });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.code).toBe("star_map_not_open");
    expect(response.error.message).toMatch(/open the Star Map/i);
  });

  it("says when the thread cap dropped members, and keeps cloud counts whole", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () => snapshot(),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { maxThreads: 1 },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.threads).toHaveLength(1);
    expect(response.data.truncatedThreadCount).toBe(1);
    // The cloud still reports both members: a shortened list must not read
    // as a smaller cloud, or "the others in this cloud" acts on the wrong set.
    expect(response.data.snapshot.clouds[0].threadCount).toBe(2);
    expect(response.data.snapshot.clouds[0].hiddenCount).toBe(1);
  });

  it("keeps drawn cards ahead of folded ones when it truncates", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          threads: [
            thread({ threadKey: "codex:folded", visible: false }),
            thread({ threadKey: "codex:drawn", visible: true }),
          ],
        }),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { maxThreads: 1 },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.threads[0].threadKey).toBe("codex:drawn");
  });

  it("drops folded threads when the caller asks for only what is drawn", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () => snapshot(),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { includeHidden: false },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.threads.map((entry) => entry.threadKey)).toEqual([
      "codex:a",
    ]);
  });

  it("keeps the whole selection for an instance even when the cap truncates", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          threads: [
            thread({ threadKey: "codex:a", selected: true }),
            thread({ threadKey: "codex:b", selected: true }),
            thread({
              threadKey: "codex:p",
              instanceId: "peer",
              instanceLabel: "Studio",
              isLocal: false,
              selected: true,
            }),
          ],
          selectedThreadKeys: ["codex:a", "codex:b", "codex:p"],
          openChatCardThreadKeys: ["codex:b", "codex:p"],
        }),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { instanceId: "local", maxThreads: 1 },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    // The cap shortens the thread list, never the selection: an Agent asked
    // to act on "the selected cards" must see all of them.
    expect(response.data.snapshot.threads).toHaveLength(1);
    expect(response.data.snapshot.selectedThreadKeys).toEqual([
      "codex:a",
      "codex:b",
    ]);
    expect(response.data.snapshot.openChatCardThreadKeys).toEqual(["codex:b"]);
  });

  it("reports selection and open cards whole when no instance is named", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          selectedThreadKeys: ["codex:a", "codex:b"],
          openChatCardThreadKeys: ["codex:b"],
        }),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { maxThreads: 1 },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.selectedThreadKeys).toEqual([
      "codex:a",
      "codex:b",
    ]);
    expect(response.data.snapshot.openChatCardThreadKeys).toEqual(["codex:b"]);
  });

  it("narrows instances, clouds and threads to one instance", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          instances: [
            {
              instanceId: "local",
              label: "This instance",
              isLocal: true,
              threadCount: 1,
              visibleThreadCount: 1,
            },
            {
              instanceId: "peer",
              label: "Studio",
              isLocal: false,
              threadCount: 1,
              visibleThreadCount: 1,
            },
          ],
          clouds: [
            {
              key: "pwragent",
              label: "PwrAgent",
              instanceId: "local",
              instanceLabel: "This instance",
              isProject: true,
              isParentGroup: false,
              expanded: false,
              threadCount: 1,
              visibleCount: 1,
              hiddenCount: 0,
              threadKeys: ["codex:a"],
            },
            {
              key: "other",
              label: "Other",
              instanceId: "peer",
              instanceLabel: "Studio",
              isProject: true,
              isParentGroup: false,
              expanded: false,
              threadCount: 1,
              visibleCount: 1,
              hiddenCount: 0,
              threadKeys: ["codex:p"],
            },
          ],
          threads: [
            thread({ threadKey: "codex:a" }),
            thread({
              threadKey: "codex:p",
              instanceId: "peer",
              instanceLabel: "Studio",
              isLocal: false,
            }),
          ],
        }),
      now: () => 1_000,
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { instanceId: "peer" },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.instances.map((entry) => entry.instanceId)).toEqual([
      "peer",
    ]);
    expect(response.data.snapshot.clouds.map((entry) => entry.key)).toEqual(["other"]);
    expect(response.data.snapshot.threads.map((entry) => entry.threadKey)).toEqual([
      "codex:p",
    ]);
  });
});

  it("keeps a projects-lens cloud that belongs to no one instance", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          layout: "projects",
          // A project pools the fleet, so it carries no instanceId. Filtering
          // it out by instance would strand the cloudKey its own members
          // still point at.
          clouds: [
            {
              key: "work",
              label: "work",
              isProject: true,
              isParentGroup: false,
              expanded: false,
              threadCount: 2,
              visibleCount: 2,
              hiddenCount: 0,
              threadKeys: ["codex:a", "codex:b"],
            },
          ],
          threads: [
            thread({ threadKey: "codex:a", cloudKey: "work" }),
            thread({
              threadKey: "codex:b",
              instanceId: "peer-7",
              cloudKey: "work",
            }),
          ],
        }),
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { instanceId: "local" },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    expect(response.data.snapshot.clouds).toHaveLength(1);
    // Membership narrows with the filter; the cloud itself survives so the
    // surviving thread's cloudKey still resolves.
    expect(response.data.snapshot.clouds[0].threadKeys).toEqual(["codex:a"]);
    expect(response.data.snapshot.threads[0].cloudKey).toBe("work");
  });

  it("recounts the fleet-wide totals when scoped to one instance", async () => {
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          matchedThreadCount: 40,
          hiddenInstanceCount: 3,
          threads: [
            thread({ threadKey: "codex:a" }),
            thread({ threadKey: "codex:b", instanceId: "peer-7" }),
          ],
        }),
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { instanceId: "local" },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    // "40 threads match" beside one listed and no truncation notice reads as
    // a stale map; the counts have to answer the question that was asked.
    expect(response.data.snapshot.matchedThreadCount).toBe(1);
    expect(response.data.snapshot.hiddenInstanceCount).toBe(0);
    expect(response.data.snapshot.threads).toHaveLength(1);
  });

  it("caps a cloud's listed members without shrinking its count", async () => {
    const threadKeys = Array.from({ length: 40 }, (_, index) => `codex:t${index}`);
    const handler = createStarMapAgentToolsHandler({
      readView: () =>
        snapshot({
          clouds: [
            {
              key: "big",
              label: "Big",
              instanceId: "local",
              instanceLabel: "This instance",
              isProject: false,
              isParentGroup: false,
              expanded: true,
              threadCount: threadKeys.length,
              visibleCount: threadKeys.length,
              hiddenCount: 0,
              threadKeys,
            },
          ],
          threads: threadKeys.map((threadKey) => thread({ threadKey })),
        }),
    });
    const response = expectOk(
      (await handler({
        operation: "read_star_map_view",
        context: {},
        args: { maxThreads: 5 },
      })) as PwrAgentStarMapResponse<"read_star_map_view">,
    );
    const cloud = response.data.snapshot.clouds[0];
    // The cap bounds the payload; the count stays whole, because a cloud
    // that reports fewer members than it has is how "the others in this
    // cloud" acts on the wrong set.
    expect(cloud.threadKeys).toHaveLength(5);
    expect(cloud.threadCount).toBe(40);
    expect(cloud.omittedThreadKeyCount).toBe(35);
  });

describe("star map tool definitions", () => {
  const context = (
    transport: AgentToolCallContext["transport"],
  ): AgentToolCallContext => ({
    backend: "codex",
    threadId: "thread-1",
    transport,
  });

  function definitionFor(name: string) {
    const definition = buildPwrAgentStarMapToolDefinitions(
      createStarMapAgentToolsHandler({
        readView: () => snapshot(),
        now: () => 1_000,
      }),
    ).find((entry) => entry.name === name);
    if (!definition) throw new Error(`no definition for ${name}`);
    return definition;
  }

  function expectDispatchOk(result: AgentToolDispatchResult) {
    if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
    return result;
  }

  it("serves the published view through the tool definition", async () => {
    const result = expectDispatchOk(
      await definitionFor("read_star_map_view").dispatch({}, context("mcp")),
    );
    expect(
      (result.data as { snapshot: StarMapViewSnapshot }).snapshot.layout,
    ).toBe("orbit");
  });

  it("rejects out-of-range arguments instead of clamping them", async () => {
    const result = await definitionFor("read_star_map_view").dispatch(
      { maxThreads: 0 },
      context("mcp"),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("invalid_arguments");
  });

  it("reports a missing handler rather than pretending the map is closed", async () => {
    const definition = buildPwrAgentStarMapToolDefinitions(undefined).find(
      (entry) => entry.name === "read_star_map_view",
    );
    const result = await definition?.dispatch({}, context("mcp"));
    expect(result?.ok).toBe(false);
    if (!result || result.ok) return;
    expect(result.code).toBe("internal_error");
  });
});

describe("fly_star_map_to", () => {
  const flown = {
    ok: true as const,
    data: { target: "thread" as const, label: "Release notes" },
  };

  type SendCommand = NonNullable<StarMapAgentToolsDeps["sendCommand"]>;

  function flyWith(sendCommand = vi.fn<SendCommand>(async () => flown)) {
    const handler = createStarMapAgentToolsHandler({ sendCommand });
    const fly = async (args: Record<string, unknown>) =>
      await handler({
        operation: "fly_star_map_to",
        context: {},
        args,
      });
    return { fly, sendCommand };
  }

  it("sends a card flight to the map and reports the map's answer", async () => {
    const { fly, sendCommand } = flyWith();

    await expect(
      fly({ threadId: "t-1", backend: "codex", instanceId: "pwr_studio" }),
    ).resolves.toEqual(flown);
    expect(sendCommand).toHaveBeenCalledWith({
      kind: "fly_to",
      target: {
        kind: "thread",
        backend: "codex",
        threadId: "t-1",
        instanceId: "pwr_studio",
      },
    });
  });

  it("names a cloud by its key, and an instance's body by its id alone", async () => {
    const { fly, sendCommand } = flyWith();

    await fly({ cloudKey: "pwragent", instanceId: "pwr_studio" });
    await fly({ instanceId: "pwr_studio" });

    expect(
      sendCommand.mock.calls.map(
        ([command]) => (command as { target?: unknown }).target,
      ),
    ).toEqual([
      { kind: "cloud", cloudKey: "pwragent", instanceId: "pwr_studio" },
      { kind: "instance", instanceId: "pwr_studio" },
    ]);
  });

  it("refuses arguments that name no single destination", async () => {
    const { fly, sendCommand } = flyWith();

    const answers = await Promise.all([
      fly({}),
      fly({ threadId: "t-1" }),
      fly({ threadId: "t-1", backend: "not-a-backend" }),
      fly({ threadId: "t-1", backend: "codex", cloudKey: "pwragent" }),
      fly({ backend: "codex" }),
    ]);

    for (const answer of answers) {
      expect(answer).toMatchObject({
        ok: false,
        error: { code: "invalid_arguments" },
      });
    }
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("opens the thread it flew to only when the destination is a thread", async () => {
    const { fly, sendCommand } = flyWith();

    await fly({ threadId: "t-1", backend: "codex", open: "card" });
    const cloud = await fly({ cloudKey: "pwragent", open: "card" });

    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand).toHaveBeenCalledWith({
      kind: "fly_to",
      target: { kind: "thread", backend: "codex", threadId: "t-1" },
      open: "card",
    });
    expect(cloud).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
  });

  it("says the map is closed when there is no map to fly", async () => {
    const { fly } = flyWith(vi.fn<SendCommand>(async () => undefined));

    await expect(fly({ instanceId: "pwr_studio" })).resolves.toMatchObject({
      ok: false,
      error: { code: "star_map_not_open" },
    });
  });

  it("rejects a non-string destination at the tool boundary", async () => {
    const sendCommand = vi.fn<SendCommand>(async () => flown);
    const definition = buildPwrAgentStarMapToolDefinitions(
      createStarMapAgentToolsHandler({ sendCommand }),
    ).find((entry) => entry.name === "fly_star_map_to");

    const result = await definition?.dispatch(
      { threadId: 42, backend: "codex" },
      { backend: "codex", threadId: "thread-1", transport: "mcp" },
    );

    expect(result).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(sendCommand).not.toHaveBeenCalled();
  });
});

describe("highlight_star_map_threads and set_star_map_view", () => {
  type SendCommand = NonNullable<StarMapAgentToolsDeps["sendCommand"]>;

  function toolsWith(
    sendCommand = vi.fn<SendCommand>(async () => ({
      ok: true as const,
      data: { highlightedThreadKeys: [] },
    })),
  ) {
    const definitions = buildPwrAgentStarMapToolDefinitions(
      createStarMapAgentToolsHandler({ sendCommand }),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      await definitions
        .find((entry) => entry.name === name)!
        .dispatch(args, { backend: "codex", threadId: "manager", transport: "mcp" });
    return { call, sendCommand };
  }

  it("rings the threads it names, and clears them on request", async () => {
    const { call, sendCommand } = toolsWith();

    await call("highlight_star_map_threads", {
      threads: [
        { threadId: " t-1 ", backend: "codex" },
        { threadId: "t-2", backend: "codex", instanceId: "pwr_studio" },
      ],
    });
    await call("highlight_star_map_threads", { clear: true });

    expect(sendCommand.mock.calls.map(([command]) => command)).toEqual([
      {
        kind: "highlight",
        threads: [
          { backend: "codex", threadId: "t-1" },
          { backend: "codex", threadId: "t-2", instanceId: "pwr_studio" },
        ],
      },
      { kind: "highlight", threads: [] },
    ]);
  });

  it("refuses a highlight that names nothing, or names threads badly", async () => {
    const { call, sendCommand } = toolsWith();

    const results = await Promise.all([
      call("highlight_star_map_threads", {}),
      call("highlight_star_map_threads", { clear: false }),
      call("highlight_star_map_threads", {
        threads: [{ threadId: "t-1", backend: "codex" }],
        clear: true,
      }),
      call("highlight_star_map_threads", { threads: [] }),
      call("highlight_star_map_threads", {
        threads: [{ threadId: "t-1", backend: "not-a-backend" }],
      }),
      call("highlight_star_map_threads", {
        threads: Array.from({ length: 51 }, (_, index) => ({
          threadId: `t-${index}`,
          backend: "codex",
        })),
      }),
    ]);

    for (const result of results) {
      expect(result).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("changes the lens and chips it names, and no others", async () => {
    const { call, sendCommand } = toolsWith();

    await call("set_star_map_view", {
      layout: "projects",
      filters: { attention: "include", agent: "neutral" },
      hideOfflineInstances: true,
    });

    expect(sendCommand).toHaveBeenCalledWith({
      kind: "set_view",
      changes: {
        layout: "projects",
        filters: { attention: "include", agent: "neutral" },
        hideOfflineInstances: true,
      },
    });
  });

  it("names the real chips when asked for one that is not", async () => {
    const { call, sendCommand } = toolsWith();

    const unknownChip = await call("set_star_map_view", {
      filters: { starred: "include" },
    });
    const badLayout = await call("set_star_map_view", { layout: "grid" });
    const nothing = await call("set_star_map_view", { clearFilters: false });

    expect(unknownChip).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(JSON.stringify(unknownChip)).toContain(
      "attention, approval, pr, unpushed, pinned, agent",
    );
    expect(badLayout).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(nothing).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(sendCommand).not.toHaveBeenCalled();
  });
});

describe("open_thread", () => {
  const manager = { backend: "codex", threadId: "voice-manager", transport: "codex_dynamic_tool" } as AgentToolCallContext;
  const codingThread = { backend: "codex", threadId: "coding-thread", transport: "codex_dynamic_tool" } as AgentToolCallContext;
  const mayOpenThread = (caller: { backend: string; threadId: string }) =>
    caller.backend === "codex" && caller.threadId === "voice-manager";
  const openedFocus = async () => ({ ok: true as const, data: { focus: { view: "thread" as const } } });

  function openThreadDefinition(deps: StarMapAgentToolsDeps) {
    return buildPwrAgentStarMapToolDefinitions(createStarMapAgentToolsHandler(deps))
      .find((tool) => tool.name === "open_thread")!;
  }

  it("is discoverable, mutates the UI, validates its target and delegates without a Star Map", async () => {
    const openThread = vi.fn(openedFocus);
    const definition = openThreadDefinition({ openThread, mayOpenThread });
    expect(definition.annotations?.readOnlyHint).toBe(false);
    for (const args of [{}, { backend: "unknown", threadId: "t" }, { backend: "codex", threadId: " " },
      { backend: "codex", threadId: "t", instanceId: 1 }, { backend: "codex", threadId: "t", extra: true }]) {
      expect((await definition.dispatch(args, manager)).ok).toBe(false);
    }
    expect(openThread).not.toHaveBeenCalled();
    expect((await definition.dispatch({ backend: "codex", threadId: "t", instanceId: "peer" }, manager)).ok).toBe(true);
    expect(openThread).toHaveBeenCalledWith({ backend: "codex", threadId: "t", instanceId: "peer" });
  });

  // A coding thread looking for a peer's terminal called open_thread on an
  // unrelated, unpinned peer thread twice, and each call raised the window
  // and replaced the operator's selection mid-task.
  it("refuses a thread other than the Voice manager without touching the operator's window", async () => {
    const openThread = vi.fn(openedFocus);
    const result = await openThreadDefinition({ openThread, mayOpenThread })
      .dispatch({ backend: "codex", threadId: "t", instanceId: "peer" }, codingThread);
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(result.ok ? "" : result.message).toMatch(/read_thread/);
    expect(result.ok ? "" : result.message).toMatch(/threadLink/);
    expect(openThread).not.toHaveBeenCalled();
  });

  it("refuses every caller when no policy says who may move the operator's window", async () => {
    const openThread = vi.fn(openedFocus);
    expect(await openThreadDefinition({ openThread }).dispatch({ backend: "codex", threadId: "t" }, manager))
      .toMatchObject({ ok: false, code: "forbidden" });
    expect(await createStarMapAgentToolsHandler({ openThread, mayOpenThread })({
      operation: "open_thread", context: {}, args: { backend: "codex", threadId: "t" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(openThread).not.toHaveBeenCalled();
  });

  it("tells agents it focuses the user's window on request and is no way to read a thread", () => {
    const { description } = openThreadDefinition({});
    expect(description).toMatch(/only when the user asks/);
    expect(description).toMatch(/replaces the thread the user is working in/);
    expect(description).toMatch(/does not read a thread or make one available to you/);
    expect(description).toMatch(/read_thread/);
    expect(description).toMatch(/Active Director voice turns only/);
    expect(description).not.toMatch(/mount/i);
  });

  it("does not pretend that a missing graphical handler opened a thread", async () => {
    expect(await createStarMapAgentToolsHandler({ mayOpenThread })({
      operation: "open_thread",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { backend: "codex", threadId: "t" },
    })).toMatchObject({ ok: false, error: { code: "ui_not_available" } });
  });
});

describe("read_operator_focus", () => {
  const focus = {
    view: "thread" as const,
    lens: "inbox",
    thread: {
      backend: "codex" as const,
      threadId: "sample-thread",
      title: "Sample thread",
      instanceId: "sample-peer",
      instanceLabel: "Sample peer",
    },
  };

  it("keeps a main window current when Factory refreshes in the background", async () => {
    function windowFor(id: number, kind: "main" | "factory") {
      const window = Object.assign(new EventEmitter(), {
        webContents: Object.assign(new EventEmitter(), { id, isDestroyed: () => false }),
      }) as unknown as BrowserWindow;
      registerWindowChannels(window, kind, []);
      return window;
    }
    resetOperatorFocusRegistry();
    const main = windowFor(11, "main");
    const factory = windowFor(12, "factory");
    const tool = buildPwrAgentStarMapToolDefinitions(createStarMapAgentToolsHandler({ readFocus: readOperatorFocus }))
      .find((definition) => definition.name === "read_operator_focus")!;
    const read = () => tool.dispatch({}, { backend: "codex", threadId: "voice-manager", transport: "mcp" });
    try {
      factory.emit("focus");
      publishOperatorFocus({ webContents: factory.webContents, focus: { view: "factory", factory: { mode: "queue" } } });
      main.emit("focus");
      await expect(read()).resolves.toMatchObject({ ok: false, code: "focus_not_published" });
      publishOperatorFocus({ webContents: main.webContents, focus });
      const refreshed = { view: "factory", factory: { mode: "queue", focusedPr: { number: 4371 } } } as const;
      publishOperatorFocus({ webContents: factory.webContents, focus: refreshed });
      await expect(read()).resolves.toMatchObject({ ok: true, data: { focus } });
      factory.emit("focus");
      await expect(read()).resolves.toMatchObject({ ok: true, data: { focus: refreshed } });
    } finally {
      main.emit("closed");
      factory.emit("closed");
      resetOperatorFocusRegistry();
    }
  });

  it("reports the selected thread and time since publication", async () => {
    const handler = createStarMapAgentToolsHandler({
      readFocus: () => ({ focus, receivedAt: 4_000 }),
      now: () => 4_250,
    });
    const response = await handler({ operation: "read_operator_focus", context: {}, args: {} });
    expect(response).toEqual({ ok: true, data: { selectionStatus: "current", msSinceLastPublish: 250, ageMs: 250, focus } });
  });

  it("asks the operator instead of guessing when no window has published", async () => {
    const handler = createStarMapAgentToolsHandler({ readFocus: () => undefined });
    const response = await handler({ operation: "read_operator_focus", context: {}, args: {} });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.code).toBe("focus_not_published");
    expect(response.error.message).toMatch(/Ask the operator/);
  });

  it("takes no arguments", async () => {
    const definition = buildPwrAgentStarMapToolDefinitions(
      createStarMapAgentToolsHandler({ readFocus: () => ({ focus, receivedAt: 1 }) }),
    ).find((tool) => tool.name === "read_operator_focus")!;
    const context = {} as AgentToolCallContext;
    const rejected: AgentToolDispatchResult = await definition.dispatch({ threadId: "sample" }, context);
    expect(rejected.ok).toBe(false);
    const accepted: AgentToolDispatchResult = await definition.dispatch({}, context);
    expect(accepted.ok).toBe(true);
  });

  it("advertises how to identify the current Factory item after an idle period", () => {
    const tool = buildPwrAgentStarMapToolDefinitions(undefined).find((entry) => entry.name === "read_operator_focus")!;
    expect(tool.description).toContain("focusedPr");
    expect(tool.description).toContain("focusedTodoId");
    expect(tool.description).toContain("ageMs");
    expect(tool.description).toContain("idle selection stays current");
  });
});
