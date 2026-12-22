import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AutomationDetail,
  AutomationReplaySource,
  AutomationRunSummary,
  GetAutomationRunArtifactResponse,
} from "@pwragent/shared/contracts/automations";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { DataTooltipLayer } from "../../../lib/DataTooltipLayer";
import { AutomationsScreen } from "../AutomationsScreen";
import { ThreadProviderCatalogsContext } from "../../../lib/thread-provider-label";

const thread: NavigationThreadSummary = {
  agent: {
    name: "Email Agent",
    instructionLineCount: 0,
    instructionsTooLong: false,
    updatedAt: 1,
  },
  executionMode: "default",
  id: "thread-1",
  inbox: { inInbox: false },
  linkedDirectories: [],
  source: "codex",
  title: "Email triage",
  titleSource: "explicit",
  updatedAt: 1,
};

const ordinaryThread: NavigationThreadSummary = {
  executionMode: "default",
  id: "ordinary-thread",
  inbox: { inInbox: false },
  linkedDirectories: [],
  source: "codex",
  title: "Slack helper",
  titleSource: "explicit",
  updatedAt: 2,
};

const automation: AutomationDetail = {
  backend: "codex",
  backlogPolicy: "coalesce",
  createdAt: 1,
  id: "automation-1",
  name: "Check email",
  schedule: {
    every: 5,
    kind: "interval",
    unit: "minutes",
  },
  scheduleSummary: "every 5 minutes",
  status: "enabled",
  taskPrompt: "Check email.",
  threadId: "thread-1",
  triggers: [
    {
      id: "schedule",
      kind: "schedule",
      schedule: {
        every: 5,
        kind: "interval",
        unit: "minutes",
      },
    },
  ],
  outputActions: [{ id: "agent-context", kind: "agent_context" }],
  updatedAt: 1,
};

const automationRun: AutomationRunSummary = {
  automationId: "automation-1",
  backendThreadId: "headless-thread-1",
  backendTurnId: "turn-1",
  completedAt: 1_000,
  id: "run-1",
  scheduledFor: 1_000,
  scheduledWindows: [{ scheduledFor: 1_000 }, { scheduledFor: 2_000 }],
  status: "completed",
  trigger: "scheduled",
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AutomationsScreen", () => {
  it("lists automations without adding a thread lens and navigates to the assigned Agent", async () => {
    const onSelectThread = vi.fn();
    const desktopApi: DesktopApi = {
      listAutomations: vi.fn(async () => ({ automations: [automation] })),
      listAutomationRuns: vi.fn(async () => ({ runs: [] })),
      onAgentEvent: () => () => undefined,
    };

    render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread]}
        onSelectThread={onSelectThread}
      />,
    );

    expect(await screen.findByText("Check email")).toBeInTheDocument();
    expect(screen.getByText("every 5 minutes")).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Thread lenses" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Email Agent" }));

    expect(onSelectThread).toHaveBeenCalledWith(thread);
  });

  it("creates an automation with an assigned Agent from the global editor", async () => {
    const createAutomation = vi.fn(async () => ({ automation }));
    const desktopApi: DesktopApi = {
      createAutomation,
      listAutomations: vi
        .fn()
        .mockResolvedValueOnce({ automations: [] })
        .mockResolvedValue({ automations: [automation] }),
      onAgentEvent: () => () => undefined,
    };

    render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "New Automation" }));
    const editor = screen.getByLabelText("Name").closest("form") as HTMLElement;
    expect(editor).not.toBeNull();
    fireEvent.change(within(editor).getByLabelText("Name"), {
      target: { value: "Check email" },
    });
    fireEvent.click(within(editor).getByLabelText("Agent"));
    fireEvent.click(within(editor).getByRole("option", { name: /Email Agent/ }));
    fireEvent.change(within(editor).getByLabelText("Task prompt"), {
      target: { value: "Check email." },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(createAutomation).toHaveBeenCalledTimes(1));
    expect(createAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: "codex",
        backlogPolicy: "coalesce",
        threadId: "thread-1",
      }),
    );
  });

  it("promotes a regular thread to an Agent before creating an automation", async () => {
    const promotableThread: NavigationThreadSummary = {
      ...ordinaryThread,
      source: "acp:gemini",
    };
    const promotedAutomation: AutomationDetail = {
      ...automation,
      backend: "acp:gemini",
      id: "automation-promoted",
      threadId: "ordinary-thread",
    };
    const createAutomation = vi.fn(async () => ({ automation: promotedAutomation }));
    const setThreadAgent = vi.fn(async () => ({
      backend: "acp:gemini" as const,
      threadId: "ordinary-thread",
      agent: {
        name: "Slack Agent",
        instructionLineCount: 0,
        instructionsTooLong: false,
        updatedAt: 3,
      },
    }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    const desktopApi: DesktopApi = {
      createAutomation,
      listAutomations: vi
        .fn()
        .mockResolvedValueOnce({ automations: [] })
        .mockResolvedValue({ automations: [promotedAutomation] }),
      onAgentEvent: () => () => undefined,
      setThreadAgent,
    };

    render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread, promotableThread]}
        onRefreshNavigation={onRefreshNavigation}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "New Automation" }));
    const editor = screen.getByLabelText("Name").closest("form") as HTMLElement;
    expect(editor).not.toBeNull();
    fireEvent.change(within(editor).getByLabelText("Name"), {
      target: { value: "Slack automation" },
    });
    fireEvent.click(within(editor).getByLabelText("Agent"));
    fireEvent.click(within(editor).getByRole("tab", { name: "Threads" }));
    fireEvent.click(within(editor).getByRole("option", { name: /Slack helper/ }));

    await waitFor(() => expect(setThreadAgent).toHaveBeenCalledTimes(1));
    expect(setThreadAgent).toHaveBeenCalledWith({
      agent: { name: "Slack helper" },
      backend: "acp:gemini",
      threadId: "ordinary-thread",
    });
    expect(within(editor).getByLabelText("Agent")).toHaveTextContent("Slack Agent");

    fireEvent.change(within(editor).getByLabelText("Task prompt"), {
      target: { value: "Post the latest automation state." },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Create" }));

    await waitFor(() => expect(createAutomation).toHaveBeenCalledTimes(1));
    expect(createAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: "acp:gemini",
        threadId: "ordinary-thread",
      }),
    );
    expect(onRefreshNavigation).toHaveBeenCalled();
  });

  it("offers existing Codex threads for Agent promotion", async () => {
    const setThreadAgent = vi.fn();
    const desktopApi: DesktopApi = {
      listAutomations: vi.fn(async () => ({ automations: [] })),
      onAgentEvent: () => () => undefined,
      setThreadAgent,
    };

    render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread, ordinaryThread]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "New Automation" }));
    const editor = screen.getByLabelText("Name").closest("form") as HTMLElement;
    fireEvent.click(within(editor).getByLabelText("Agent"));
    fireEvent.click(within(editor).getByRole("tab", { name: "Threads" }));

    expect(
      within(editor).queryByRole("option", { name: /Slack helper/ }),
    ).toBeInTheDocument();
    expect(setThreadAgent).not.toHaveBeenCalled();
  });

  it("shows rollout replay details for an automation run", async () => {
    const artifactResponse: GetAutomationRunArtifactResponse = {
      artifact: {
        actionResults: [],
        automationId: "automation-1",
        createdAt: 1_000,
        finalText: "Bring an umbrella.",
        runId: "run-1",
        status: "completed",
        transcriptEvents: [
          {
            at: 1_000,
            id: "run-1:assistant:progress",
            kind: "assistant_final",
            text: "Checking radar.",
          },
        ],
        updatedAt: 1_000,
      },
      rollout: {
        backend: "codex",
        replay: {
          entries: [
            {
              id: "rollout-user",
              role: "user",
              text: "Automation prompt",
              type: "message",
            },
            {
              id: "rollout-assistant",
              phase: "final",
              role: "assistant",
              text: "It will rain at 4 PM.",
              type: "message",
            },
          ],
          messages: [],
          pagination: {
            hasPreviousPage: false,
            supportsPagination: false,
          },
        },
        threadId: "headless-thread-1",
        turnId: "turn-1",
      },
    };
    const desktopApi: DesktopApi = {
      getAutomationRunArtifact: vi.fn(async () => artifactResponse),
      listAutomationRuns: vi.fn(async () => ({ runs: [automationRun] })),
      listAutomations: vi.fn(async () => ({ automations: [automation] })),
      onAgentEvent: () => () => undefined,
    };

    render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread]}
      />,
    );

    // Run history hangs off the row's disclosure chevron rather than a
    // fifth action button competing with Run/Edit.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show run history for Check email",
      }),
    );
    // Runs disclose the same way their automation does — a chevron, not a
    // button that reads like an action.
    fireEvent.click(
      await screen.findByRole("button", { name: /^Show run details from/ }),
    );

    expect(await screen.findByText("Bring an umbrella.")).toBeInTheDocument();
    expect(screen.getByText("Captured automation events")).toBeInTheDocument();
    expect(screen.getByText("Checking radar.")).toBeInTheDocument();
    expect(screen.getByText("Scheduled windows covered")).toBeInTheDocument();
    expect(screen.getByText("Ephemeral rollout")).toBeInTheDocument();
    expect(screen.getByText("It will rain at 4 PM.")).toBeInTheDocument();
  });
});

describe("nav chrome parity with Settings", () => {
  it("retains the selected Agent and filter across schedule visits without reloading", async () => {
    const listAutomations = vi.fn(async () => ({ automations: [] }));
    render(<AutomationsScreen agents={<input aria-label="Filter workers" />}
      desktopApi={{ listAutomations } as unknown as DesktopApi} threads={[]} />);
    const nav = within(screen.getByRole("navigation", { name: "Automation navigation" }));
    await screen.findByText("No automations configured.");
    const agents = nav.getByRole("button", { name: "Agents" });
    fireEvent.click(agents);
    const filter = screen.getByRole("textbox", { name: "Filter workers" });
    fireEvent.change(filter, { target: { value: "reviewer" } });
    for (let index = 0; index < 4; ++index) {
      fireEvent.click(nav.getByRole("button", { name: "All Automations" }));
      expect(filter).not.toBeVisible();
      fireEvent.click(agents);
      expect(agents).toHaveAttribute("aria-current", "page");
      expect(filter).toBeVisible();
      expect(filter).toHaveValue("reviewer");
    }
    expect(listAutomations).toHaveBeenCalledTimes(1);
  });

  it("places only clipped narrow-rail labels beside the button", async () => {
    const api = { listAutomations: async () => ({ automations: [] }), workflow: vi.fn() } as unknown as DesktopApi;
    render(<><AutomationsScreen desktopApi={api} threads={[]} /><DataTooltipLayer /></>);
    await screen.findByText("No automations configured.");
    const button = screen.getByRole("button", { name: "Workflows" });
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 150, 120, 28));
    const label = within(button).getByText("Workflows");
    try {
      for (const pixels of [1180, 860, 859, 640, 639, 420]) {
        vi.stubGlobal("innerWidth", pixels);
        for (const clipped of [false, true]) {
          Object.defineProperties(label, {
            clientWidth: { configurable: true, value: 100 },
            scrollWidth: { configurable: true, value: clipped ? 101 : 100 },
          });
          fireEvent.pointerOver(button);
          fireEvent.mouseOver(button);
          if (clipped && pixels >= 640 && pixels < 860) {
            const tooltip = screen.getByRole("tooltip");
            expect(tooltip).toHaveTextContent("Workflows");
            expect(parseFloat(tooltip.style.left)).toBeGreaterThan(button.getBoundingClientRect().right);
          } else {
            expect(screen.queryByRole("tooltip")).toBeNull();
          }
          fireEvent.pointerOut(button);
          fireEvent.mouseOut(button);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the breadcrumb and leaves closing to native window chrome", async () => {
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [] })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[]}
      />,
    );

    expect(await screen.findByRole("button", { name: "New Automation" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Exit Automations/i })).toBeNull();

    // Settings' breadcrumb uses "›"; this one used ">".
    expect(
      document.querySelector(".settings-titlebar__separator")?.textContent?.trim(),
    ).toBe("›");
  });
});

describe("automation working directory inventory", () => {
  const all = Array.from({ length: 102 }, (_, index) => ({
    key: String(index), kind: "directory" as const, label: "Project " + index, path: "/work/project-" + index,
  }));

  async function openPicker(saved?: string) {
    const slow = Promise.withResolvers<void>();
    const read = vi.fn(async ({ query, cursor }: { query: { filter?: string; paths?: string[] }; cursor?: string }) => {
      const filter = query.filter ?? "";
      const matching = query.paths ? all.filter(row => query.paths?.includes(row.path))
        : all.filter(row => row.path.includes(filter) || row.label.includes(filter));
      if (filter === "Project 100") await slow.promise;
      const offset = Number(cursor ?? 0);
      const complete = matching.length <= offset + 100;
      return {
        protocol: 2, entries: [], coverage: { state: "complete" }, queryKey: filter, complete,
        directories: matching.slice(offset, offset + 100), nextCursor: complete ? undefined : "100",
      };
    });
    const api = {
      listAutomations: async () => ({ automations: [{ ...automation, executionProfile: { cwd: saved } }] }),
      getNavigationQueryPage: read,
    } as unknown as DesktopApi;
    render(<AutomationsScreen desktopApi={api} directories={all.slice(0, 100)} threads={[thread]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByText(/^Advanced settings/));
    return { read, slow };
  }

  it("retains rows until the latest owner search returns and selects a match past row 100", async () => {
    const { slow, read } = await openPicker();
    fireEvent.click(screen.getByRole("button", { name: "Choose a project" }));
    const input = screen.getByPlaceholderText("Find a directory");
    await screen.findByRole("option", { name: /Project 0/ });
    fireEvent.change(input, { target: { value: "Project 100" } });
    await waitFor(() => expect(read.mock.calls.some(([r]) => r.query.filter === "Project 100")).toBe(true));
    expect(screen.queryByText("No matches.")).toBeNull();
    expect(screen.getByRole("option", { name: /Project 0/ })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "Project 101" } });
    await screen.findByRole("option", { name: /Project 101/ });
    await act(async () => slow.resolve());
    fireEvent.click(screen.getByRole("option", { name: /Project 101/ }));
    expect(screen.getByPlaceholderText("Inherit the Agent's directory")).toHaveValue("/work/project-101");
    fireEvent.click(screen.getByRole("button", { name: "Project: Project 101" }));
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "missing" } });
    await screen.findByText("No matches.");
  });

  it("resolves an off-page saved path and continues browsing at the end of the list", async () => {
    await openPicker(all[101].path);
    fireEvent.click(await screen.findByRole("button", { name: "Project: Project 101" }));
    const list = screen.getByRole("listbox", { name: "Tracked directories" });
    await within(list).findByRole("option", { name: /Project 99/ });
    fireEvent.scroll(list, { target: { scrollTop: 1000 } });
    await within(list).findByRole("option", { name: /Project 100/ });
  });
});

describe("automation working directory picker against an owner index", () => {
  // The owner's index is in label order (`buildNavigationDirectorySummaries`).
  // Activity follows a different order, and the two most recent directories
  // sit past the first page of 100.
  const index = Array.from({ length: 102 }, (_, position) => ({
    key: "d" + position,
    kind: "directory" as const,
    label: "Project " + String(position).padStart(3, "0"),
    path: "/work/project-" + String(position).padStart(3, "0"),
    latestUpdatedAt: position >= 100 ? 1_000 + position : (position * 41) % 100,
  })).sort((left, right) => left.label.localeCompare(right.label));
  const rawRejection = "Error invoking remote method 'navigation:query-page': NavigationQueryError: navigation_invalid_request";

  function owner(script: Record<string, () => Promise<void>> = {}) {
    return vi.fn(async (request: NavigationQueryRequest) => {
      const query = request.query.kind === "directory-index" ? request.query : undefined;
      const gate = script[`${query?.filter ?? ""}@${request.cursor ?? ""}`];
      if (gate) await gate();
      const directories = query?.paths ? index.filter(row => query.paths?.includes(row.path)) : index;
      return navigationQueryFixture(request, { directories });
    });
  }

  async function openPicker(read: ReturnType<typeof owner>, saved?: string) {
    const api = {
      listAutomations: async () => ({ automations: [{ ...automation, executionProfile: { cwd: saved } }] }),
      getNavigationQueryPage: read,
    } as unknown as DesktopApi;
    render(<AutomationsScreen desktopApi={api} threads={[thread]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByText(/^Advanced settings/));
    fireEvent.click(await screen.findByRole("button", { name: saved ? /^Project: / : "Choose a project" }));
    return screen.getByRole("listbox", { name: "Tracked directories" });
  }

  const names = (list: HTMLElement) => within(list).queryAllByRole("option")
    .map(option => option.querySelector(".project-picker__row-name")?.textContent);

  const header = () => document.querySelector(".project-picker__section")?.textContent ?? null;
  const failOnce = (message: string) => {
    let failed = false;
    return async () => {
      if (failed) return;
      failed = true;
      throw new Error(message);
    };
  };
  const settle = () => act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  // Each first page issues a cursor generation. An eviction or an owner
  // restart ends it, and only a later first page issues one the owner honors.
  const generations = () => {
    let issued = 0;
    let ended = 0;
    return {
      first: async () => {
        issued += 1;
      },
      end: () => {
        ended = issued;
      },
      honored: () => issued > ended,
    };
  };
  const expired = () => Object.assign(new Error("Navigation cursor expired; rebaseline around the visible anchor."),
    { code: WireErrorCode.ERR_CURSOR_EXPIRED, retryable: false });
  // A 1.6.x router keeps only the owner's message.
  const legacyExpired = "Error invoking remote method 'navigation:query-page': Error: handler_failed: [navigation_cursor_expired] Navigation cursor expired; rebaseline around the visible anchor.";
  const firstPages = (read: ReturnType<typeof owner>) => read.mock.calls.filter(([request]) =>
    request.query.kind === "directory-index" && request.query.match === "mention" && !request.cursor);

  it("lists the ten most recently updated directories first with no query, then pages the rest", async () => {
    const recent = [...index].sort((left, right) => right.latestUpdatedAt - left.latestUpdatedAt)
      .slice(0, 10).map(row => row.label);
    // The oracle differs from label order and reaches past the first page.
    expect(recent).not.toEqual(index.slice(0, 10).map(row => row.label));
    expect(recent.slice(0, 4)).toEqual(["Project 101", "Project 100", "Project 039", "Project 078"]);
    const list = await openPicker(owner());
    await waitFor(() => expect(names(list).length).toBeGreaterThanOrEqual(10));
    expect(names(list).slice(0, 10)).toEqual(recent);
    expect(header()).toBe("Recent directories");
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    await waitFor(() => expect(names(list)).toHaveLength(102));
    expect(new Set(names(list)).size).toBe(102);
  });

  it("keeps a filtered owner search in label order and the saved off-page directory", async () => {
    const read = owner();
    const list = await openPicker(read, "/work/project-101");
    expect(screen.getByRole("button", { name: "Project: Project 101" })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "project-10" } });
    await waitFor(() => expect(names(list)).toEqual(["Project 100", "Project 101"]));
    expect(header()).toBe("Matching directories");
    expect(read.mock.calls.some(([request]) => request.query.kind === "directory-index"
      && request.query.filter === "project-10" && !request.query.match && request.pageSize === 100)).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "missing" } });
    await screen.findByText("No matches.");
    expect(header()).toBeNull();
  });

  it("settles a rejected search with an alert and Try again, and recovers on the next keystroke", async () => {
    const read = owner({ "orchard@": failOnce(rawRejection) });
    const list = await openPicker(read);
    await waitFor(() => expect(names(list).length).toBeGreaterThan(0));
    const input = screen.getByPlaceholderText("Find a directory");
    fireEvent.change(input, { target: { value: "orchard" } });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t search directories.");
    // The search never returned: it is not empty, and older rows don't answer it.
    expect(names(list)).toEqual([]);
    expect(list).toHaveAttribute("aria-busy", "false");
    expect(list).toHaveAttribute("hidden");
    expect(list.previousElementSibling).toContainElement(alert);
    expect(screen.queryByText("No matches.")).toBeNull();
    expect(header()).toBeNull();
    expect(document.querySelector(".project-picker__error")).toBeNull();
    expect(document.body.textContent).not.toContain("Error invoking remote method");

    const searches = () => read.mock.calls.map(([request]) => request)
      .filter(request => request.query.kind === "directory-index" && request.query.filter === "orchard");
    expect(searches()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    // The same request again; this time the owner answers, and nothing matches.
    await screen.findByText("No matches.");
    expect(searches()).toHaveLength(2);
    expect(searches()[1]).toMatchObject({ query: searches()[0].query, cursor: undefined });
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.change(input, { target: { value: "project-05" } });
    await waitFor(() => expect(names(list)).toEqual(["Project 050", "Project 051", "Project 052",
      "Project 053", "Project 054", "Project 055", "Project 056", "Project 057", "Project 058", "Project 059"]));
    expect(list).toHaveAttribute("aria-busy", "false");
    expect(list).not.toHaveAttribute("hidden");
  });

  it("drops a rejection for a query that a newer one has replaced", async () => {
    const stale = Promise.withResolvers<void>();
    const read = owner({
      "late@": async () => {
        await stale.promise;
        throw new Error(rawRejection);
      },
    });
    const list = await openPicker(read);
    await waitFor(() => expect(names(list).length).toBeGreaterThan(0));
    const input = screen.getByPlaceholderText("Find a directory");
    fireEvent.change(input, { target: { value: "late" } });
    // The owner has the request before a newer query replaces it; a query
    // replaced in the same tick is never sent.
    await waitFor(() => expect(read.mock.calls.some(([request]) => request.query.kind === "directory-index"
      && request.query.filter === "late")).toBe(true));
    fireEvent.change(input, { target: { value: "project-05" } });
    await waitFor(() => expect(names(list)).toHaveLength(10));
    await act(async () => {
      stale.resolve();
      // The rejection passes through the gate, the mock and the hook first.
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(names(list)).toHaveLength(10);
    expect(list).toHaveAttribute("aria-busy", "false");
  });

  it("retries a rejected first page with no query", async () => {
    const list = await openPicker(owner({ "@": failOnce(rawRejection) }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load directories.");
    expect(screen.queryByText("No tracked directories yet.")).toBeNull();
    expect(list).toHaveAttribute("aria-busy", "false");
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    // The button leaves with the failure; focus stays in the picker.
    expect(document.activeElement).toBe(screen.getByPlaceholderText("Find a directory"));
    await waitFor(() => expect(names(list)).toHaveLength(100));
    expect(names(list)[0]).toBe("Project 101");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps loaded rows when a later page is rejected and retries that page", async () => {
    const read = owner({ "@100": failOnce(rawRejection) });
    const list = await openPicker(read);
    await waitFor(() => expect(names(list)).toHaveLength(100));
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t load more directories.");
    expect(list.nextElementSibling).toContainElement(alert);
    expect(names(list)).toHaveLength(100);
    expect(header()).toBe("Recent directories");
    expect(list).toHaveAttribute("aria-busy", "false");
    expect(document.body.textContent).not.toContain("Error invoking remote method");
    // Scrolling doesn't repeat the failed read; Try again does.
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    await settle();
    expect(read.mock.calls.filter(([request]) => request.cursor === "100")).toHaveLength(1);
    expect(names(list)).toHaveLength(100);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(names(list)).toHaveLength(102));
    expect(read.mock.calls.filter(([request]) => request.cursor === "100")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("starts the list again when the owner ends a later page's cursor", async () => {
    const owned = generations();
    const read = owner({
      "@": owned.first,
      "@100": async () => {
        if (!owned.honored()) throw expired();
      },
    });
    const list = await openPicker(read);
    await waitFor(() => expect(names(list)).toHaveLength(100));
    owned.end();
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    // Nothing failed for the operator: the picker asks for a first page again.
    await waitFor(() => expect(firstPages(read)).toHaveLength(2));
    await waitFor(() => expect(list).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(names(list)).toHaveLength(100);
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    await waitFor(() => expect(names(list)).toHaveLength(102));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries a failed later page, and starts again when its cursor ended meanwhile", async () => {
    const owned = generations();
    let continuations = 0;
    const read = owner({
      "@": owned.first,
      "@100": async () => {
        continuations += 1;
        // The owner restarts while the first continuation fails.
        if (continuations === 1) {
          owned.end();
          throw new Error(rawRejection);
        }
        if (!owned.honored()) throw new Error(legacyExpired);
      },
    });
    const list = await openPicker(read);
    await waitFor(() => expect(names(list)).toHaveLength(100));
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load more directories.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(firstPages(read)).toHaveLength(2));
    await waitFor(() => expect(list).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("navigation_cursor_expired");
    fireEvent.scroll(list, { target: { scrollTop: 10_000 } });
    await waitFor(() => expect(names(list)).toHaveLength(102));
    expect(continuations).toBe(3);
  });

  it.each([
    ["an owner that needs an update",
      "Error invoking remote method 'navigation:query-page': Error: navigation_upgrade_required: Upgrade the owning instance to read directories.",
      "Update the other instance to search its directories.", false],
    ["a viewer that needs an update",
      "Error invoking remote method 'navigation:query-page': Error: This instance does not support directory reads. Upgrade it to continue.",
      "Update PwrAgent to search these directories.", false],
    ["an offline owner with a name",
      "Error invoking remote method 'navigation:query-page': Error: Federation peer “Studio Mac” is not connected.",
      "Studio Mac is offline.", true],
    ["an offline owner without a name",
      "Error invoking remote method 'navigation:query-page': Error: Target federation peer is not connected.",
      "The other instance is offline.", true],
  ])("names %s in plain words", async (_case, message, copy, retry) => {
    await openPicker(owner({ "orchard@": async () => { throw new Error(message); } }));
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "orchard" } });
    expect(await screen.findByRole("alert")).toHaveTextContent(copy);
    expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(retry ? 1 : 0);
    expect(document.body.textContent).not.toContain("Error invoking remote method");
  });

  it.each([
    ["a denied scope", WireErrorCode.ERR_SCOPE_DENIED, false],
    ["a directory too large to send", WireErrorCode.ERR_ITEM_TOO_LARGE, false],
    ["an invalid request", WireErrorCode.ERR_INVALID_REQUEST, false],
    ["an owner's internal error", WireErrorCode.ERR_INTERNAL, true],
  ])("offers Try again for %s only when the owner says it can pass", async (_case, code, retry) => {
    await openPicker(owner({
      "orchard@": async () => {
        throw Object.assign(new Error("Navigation read failed."), { code, retryable: retry });
      },
    }));
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "orchard" } });
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t search directories.");
    expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(retry ? 1 : 0);
  });

  it("shows a reopened picker no failure from its last visit", async () => {
    await openPicker(owner({ "orchard@": failOnce(rawRejection) }));
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "orchard" } });
    await screen.findByRole("alert");
    const trigger = screen.getByRole("button", { name: "Choose a project" });
    fireEvent.click(trigger);
    // Record every node the reopening adds or removes, even within one act.
    const changes = new MutationObserver(() => undefined);
    changes.observe(document.body, { childList: true, subtree: true });
    fireEvent.click(trigger);
    const alerted = changes.takeRecords().flatMap(record => [...record.addedNodes, ...record.removedNodes])
      .some(node => node instanceof Element && (node.matches("[role=alert]") || node.querySelector("[role=alert]") !== null));
    changes.disconnect();
    expect(alerted).toBe(false);
    // The reopened picker asks again, and this time the owner answers.
    await screen.findByText("No matches.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the recent heading over recent rows while a search is pending", async () => {
    const slow = Promise.withResolvers<void>();
    const list = await openPicker(owner({ "orchard@": () => slow.promise }));
    await waitFor(() => expect(names(list)).toHaveLength(100));
    fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: "orchard" } });
    await waitFor(() => expect(list).toHaveAttribute("aria-busy", "true"));
    // The rows shown are still the recent ones, and none matches "orchard".
    expect(names(list)[0]).toBe("Project 101");
    expect(header()).toBe("Recent directories");
    await act(async () => slow.resolve());
    await screen.findByText("No matches.");
    expect(header()).toBeNull();
  });
});

describe("editor stack", () => {
  const renderScreen = (overrides: Partial<DesktopApi> = {}) =>
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [automation] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [] })),
            onAgentEvent: () => () => undefined,
            ...overrides,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );
  const titlebar = () => document.querySelector(".settings-titlebar") as HTMLElement;
  const table = () => screen.queryByRole("table", { name: "Automations" });

  // The editor opened as a panel above the table with the breadcrumb and
  // heading unchanged, so "Exit Automations" was the only way out on screen.
  it("pushes the editor as its own level and returns through the crumb", async () => {
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    const crumb = within(titlebar()).getByRole("button", { name: "All Automations" });
    expect(crumb).toHaveClass("settings-titlebar__crumb");
    expect(titlebar().querySelector(".settings-titlebar__current")?.textContent).toBe(
      "Check email",
    );
    expect(screen.getByRole("heading", { level: 2, name: "Check email" })).toBeInTheDocument();
    expect(screen.getByText("Edit automation")).toHaveClass("eyebrow");
    expect(table()).not.toBeInTheDocument();

    fireEvent.click(crumb);

    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(table()).toBeInTheDocument();
    expect(within(titlebar()).queryByRole("button", { name: "All Automations" })).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Automations" })).toBeInTheDocument();
  });

  it("returns to the list from the nav row and from Cancel", async () => {
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const nav = screen.getByRole("navigation", { name: "Automation navigation" });
    fireEvent.click(within(nav).getByRole("button", { name: "All Automations" }));
    expect(table()).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(table()).toBeInTheDocument();
  });

  it("names a new automation in the crumb and heading, with a fresh form", async () => {
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Check email");

    fireEvent.click(screen.getByRole("button", { name: "New Automation" }));

    expect(titlebar().querySelector(".settings-titlebar__current")?.textContent).toBe(
      "New Automation",
    );
    expect(screen.getByText("New automation")).toHaveClass("eyebrow");
    expect(screen.getByLabelText("Name")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Create" })).toBeInTheDocument();
  });

  // Save sat under a form about 2,600px tall; the bar that holds it is
  // pinned (sticky) inside `.automations-editor-panel`, and owns everything
  // that decides what Save does.
  it("keeps Enabled, the error, and the buttons in one actions bar", async () => {
    renderScreen();
    fireEvent.click(await screen.findByRole("button", { name: "New Automation" }));
    const bar = document.querySelector(
      ".automations-editor-panel .automation-editor__actions",
    ) as HTMLElement;
    expect(bar).not.toBeNull();
    expect(within(bar).getByLabelText("Enabled")).toBeChecked();
    expect(within(bar).getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    fireEvent.click(within(bar).getByRole("button", { name: "Create" }));

    expect(within(bar).getByRole("alert")).toHaveClass("automation-editor__error");
  });

  it("opens the editor at the top and restores the list's scroll on return", async () => {
    renderScreen();
    const edit = await screen.findByRole("button", { name: "Edit" });
    const content = document.querySelector(".automations-content") as HTMLElement;
    content.scrollTop = 420;

    fireEvent.click(edit);
    expect(content.scrollTop).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(content.scrollTop).toBe(420);
  });
});

describe("row runtime and actions", () => {
  it("states the execution profile so a risky automation is spottable", async () => {
    const risky: AutomationDetail = {
      ...automation,
      executionProfile: {
        backend: "codex",
        cwd: "/Users/dev/work/payments-api",
        executionMode: "full-access",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
      },
    };
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [risky] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [] })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    // Backend, model, effort, access, and directory all readable without
    // opening the editor — that is the point of the column.
    expect(await screen.findByText("OpenAI")).toBeInTheDocument();
    expect(screen.getByText("gpt-5.6-sol · high")).toBeInTheDocument();
    expect(screen.getByText("Full Access")).toBeInTheDocument();
    // Shortened head-first so the repo name survives the cell width; the
    // full path stays reachable as the title.
    const cwd = screen.getByText("…/work/payments-api");
    expect(cwd).toHaveAttribute("title", "/Users/dev/work/payments-api");
  });

  it("says the runtime is inherited rather than inventing an access mode", async () => {
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [automation] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [] })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    expect(await screen.findByText("Agent default")).toBeInTheDocument();
    // An automation that overrides nothing holds no access mode, so claiming
    // "Default Access" here would state a setting it does not have.
    expect(screen.queryByText("Default Access")).not.toBeInTheDocument();
  });

  it("names the backend, model, and effort each run actually used", async () => {
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [automation] })),
            listAutomationRuns: vi.fn(async () => ({
              runs: [
                {
                  ...automationRun,
                  backend: "acp:gemini",
                  usage: {
                    model: "gemini-3-pro",
                    reasoningEffort: "medium",
                    totalCostMicros: 52_000,
                  },
                },
              ],
            })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show run history for Check email",
      }),
    );

    // Read off the run's own record, so editing the automation later cannot
    // rewrite what its history claims to have run.
    expect(await screen.findByText("Gemini")).toBeInTheDocument();
    expect(screen.getByText("gemini-3-pro · medium")).toBeInTheDocument();
    expect(screen.getByText(/\$0\.052/)).toBeInTheDocument();
  });

  it("names a Codex model provider's run by the provider, not OpenAI", async () => {
    render(
      <ThreadProviderCatalogsContext.Provider value={{ window: new Map([["mathos", "MathOS"]]), owners: new Map() }}>
        <AutomationsScreen
          desktopApi={
            {
              listAutomations: vi.fn(async () => ({ automations: [automation] })),
              listAutomationRuns: vi.fn(async () => ({
                runs: [{ ...automationRun, backend: "codex", usage: { model: "@mathos/gpt-oss-120b" } }],
              })),
              onAgentEvent: () => () => undefined,
            } as unknown as DesktopApi
          }
          threads={[thread]}
          />
      </ThreadProviderCatalogsContext.Provider>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show run history for Check email",
      }),
    );

    expect(await screen.findByText("MathOS")).toBeInTheDocument();
    const run = document.querySelector(".automation-run-history__item");
    expect(run).toHaveTextContent("MathOS");
    expect(run).not.toHaveTextContent("OpenAI");
  });

  it("only caps run-history height when an automation follows it", async () => {
    const second: AutomationDetail = { ...automation, id: "a2", name: "Second" };
    const desktopApi = {
      listAutomations: vi.fn(async () => ({ automations: [automation, second] })),
      listAutomationRuns: vi.fn(async () => ({ runs: [automationRun] })),
      onAgentEvent: () => () => undefined,
    } as unknown as DesktopApi;

    const view = render(
      <AutomationsScreen
        desktopApi={desktopApi}
        threads={[thread]}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show run history for Check email",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Show run history for Second" }),
    );

    const groups = view.container.querySelectorAll(".automations-table__group");
    await waitFor(() =>
      expect(
        groups[0].querySelector(".automations-table__history"),
      ).not.toBeNull(),
    );

    // First of two: capped, so a long history cannot bury the second row.
    expect(
      groups[0].querySelector(".automations-table__history--capped"),
    ).not.toBeNull();
    // Last row: nothing below it, so nothing to reserve space for.
    expect(groups[1].querySelector(".automations-table__history")).not.toBeNull();
    expect(
      groups[1].querySelector(".automations-table__history--capped"),
    ).toBeNull();
  });

  it("keeps the expanded panels inside a row, so the table owns only rows", async () => {
    const view = render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [automation] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [automationRun] })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    const history = await screen.findByRole("button", {
      name: "Show run history for Check email",
    });
    await act(async () => {
      fireEvent.click(history);
    });

    // An ARIA table may only own rows and rowgroups. The group exists for
    // sticky containment, so the panels it expands into need a row of their
    // own rather than sitting loose beside the automation's row.
    const group = view.container.querySelector(".automations-table__group");
    for (const child of Array.from(group?.children ?? [])) {
      expect(child.getAttribute("role")).toBe("row");
    }
    const detail = view.container.querySelector(".automations-table__detail");
    expect(detail?.children).toHaveLength(1);
    expect(detail?.firstElementChild?.getAttribute("role")).toBe("cell");
    expect(
      detail?.querySelector(".automations-table__history"),
    ).not.toBeNull();
  });

  it("keeps other rows open when one more is expanded", async () => {
    const second: AutomationDetail = { ...automation, id: "a2", name: "Second" };
    const view = render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({
              automations: [automation, second],
            })),
            listAutomationRuns: vi.fn(async () => ({ runs: [automationRun] })),
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show run history for Check email",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Show run history for Second" }),
    );

    // Closing one to open another removes its content from the page, which
    // clamps the scroll position and throws the operator back to the top.
    await waitFor(() =>
      expect(
        view.container.querySelectorAll(".automations-table__history"),
      ).toHaveLength(2),
    );

    // Same rule one level down: two runs can be read side by side.
    const runDisclosures = screen.getAllByRole("button", {
      name: /^Show run details from/,
    });
    fireEvent.click(runDisclosures[0]);
    fireEvent.click(runDisclosures[1]);
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /^Hide run details from/ }),
      ).toHaveLength(2),
    );
  });

  it("keeps Pause and Delete behind the row overflow menu", async () => {
    const pauseAutomation = vi.fn(async () => ({ automation: { ...automation, status: "paused" } }));
    render(
      <AutomationsScreen
        desktopApi={
          {
            listAutomations: vi.fn(async () => ({ automations: [automation] })),
            listAutomationRuns: vi.fn(async () => ({ runs: [] })),
            pauseAutomation,
            onAgentEvent: () => () => undefined,
          } as unknown as DesktopApi
        }
        threads={[thread]}
      />,
    );

    const menuButton = await screen.findByRole("button", {
      name: "More actions for Check email",
    });
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    fireEvent.click(menuButton);
    expect(screen.getByRole("menuitem", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    // The table clips its rounded corners; the menu must escape that ancestor.
    expect(screen.getByRole("table")).not.toContainElement(screen.getByRole("menu"));

    fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Pause" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Pause" }));
    await waitFor(() => expect(pauseAutomation).toHaveBeenCalledWith({ automationId: automation.id }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(menuButton);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(menuButton).toHaveFocus();

    fireEvent.click(menuButton);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("run vs replay actions", () => {
  it("offers Replay instead of Run for inbound-triggered automations", async () => {
    const inbound = {
      ...automation,
      id: "automation-2",
      triggers: [
        {
          id: "inbound-message",
          kind: "inbound_message" as const,
          conversation: { channel: "slack" as const, conversationId: "C123" },
        },
      ],
    };
    render(
      <AutomationsScreen
        desktopApi={{
          listAutomations: vi.fn(async () => ({
            automations: [automation, inbound],
          })),
          listAutomationRuns: vi.fn(async () => ({ runs: [] })),
        } as unknown as DesktopApi}
        threads={[]}
      />,
    );

    // The scheduled automation runs on demand; the inbound one has no
    // triggering message to fabricate, so it replays a captured one instead.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Replay" })).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
  });

  /**
   * Three different constraints refuse replay and they send the operator to
   * three different places. Blaming the provider for a scope limit points at
   * the one part that is working: Slack serves channel history perfectly well,
   * and the same automation would offer replay on a channel trigger.
   */
  it.each([
    [
      "contact_dm" as const,
      /can't read back a contact's direct messages/,
      /Slack can't serve/,
    ],
    [
      "scoped_thread" as const,
      /whole conversations, not a single thread or topic/,
      /Slack can't serve/,
    ],
    [
      "provider" as const,
      /Slack can't serve conversation history/,
      /This provider/,
    ],
  ])("names %s as the reason replay is unavailable", async (
    unsupportedReason,
    expected,
    notExpected,
  ) => {
    const inbound = {
      ...automation,
      id: "automation-2",
      triggers: [
        {
          id: "inbound-message",
          kind: "inbound_message" as const,
          conversation: { channel: "slack" as const, conversationId: "C123" },
        },
      ],
    };
    render(
      <AutomationsScreen
        desktopApi={{
          listAutomations: vi.fn(async () => ({ automations: [inbound] })),
          listAutomationRuns: vi.fn(async () => ({ runs: [] })),
          listAutomationReplayCandidates: vi.fn(async () => ({
            sources: [
              {
                triggerId: "inbound-message",
                conversation: { channel: "slack" as const, conversationId: "C123" },
                supported: false,
                unsupportedReason,
                candidates: [],
              },
            ],
            supported: false,
            unsupportedReason,
          })),
        } as unknown as DesktopApi}
        threads={[]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Replay" }));
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(notExpected)).not.toBeInTheDocument();
  });

  it("blames nothing when the reason predates the field", async () => {
    // A response from an older main process carries `supported: false` alone.
    const inbound = {
      ...automation,
      id: "automation-2",
      triggers: [
        {
          id: "inbound-message",
          kind: "inbound_message" as const,
          conversation: { channel: "slack" as const, conversationId: "C123" },
        },
      ],
    };
    render(
      <AutomationsScreen
        desktopApi={{
          listAutomations: vi.fn(async () => ({ automations: [inbound] })),
          listAutomationRuns: vi.fn(async () => ({ runs: [] })),
          listAutomationReplayCandidates: vi.fn(async () => ({
            candidates: [],
            supported: false,
          })),
        } as unknown as DesktopApi}
        threads={[]}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Replay" }));
    expect(
      await screen.findByText(/no recent history to replay for this trigger/),
    ).toBeInTheDocument();
  });
});

describe("replay across watched conversations", () => {
  const conversation = (conversationId: string, title: string) => ({
    channel: "slack" as const,
    conversationId,
    conversationKind: "channel" as const,
    title,
  });
  const inbound: AutomationDetail = {
    ...automation,
    id: "automation-2",
    name: "Alerts and metrics",
    schedule: undefined,
    scheduleSummary: "inbound from f-alerts, f-metrics",
    triggers: [
      {
        id: "inbound-message",
        kind: "inbound_message",
        conversation: conversation("C-ALERTS", "f-alerts"),
      },
      {
        id: "inbound-message:slack::C-METRICS",
        kind: "inbound_message",
        conversation: conversation("C-METRICS", "f-metrics"),
      },
    ],
  };
  const candidate = (id: string, conversationId: string, text: string) => ({
    matches: true,
    message: {
      id,
      provider: "slack" as const,
      conversationId,
      receivedAt: 1_000,
      actor: { platformUserId: "B1", displayName: "Datadog" },
      text,
    },
  });

  function renderWithSources(sources: AutomationReplaySource[]) {
    const desktopApi = {
      listAutomations: vi.fn(async () => ({ automations: [inbound] })),
      listAutomationRuns: vi.fn(async () => ({ runs: [] })),
      listAutomationReplayCandidates: vi.fn(async () => ({
        sources,
        supported: sources.some((source) => source.supported),
      })),
      replayAutomationInbound: vi.fn(async () => ({})),
    };
    render(
      <AutomationsScreen
        desktopApi={desktopApi as unknown as DesktopApi}
        threads={[thread]}
      />,
    );
    return desktopApi;
  }

  it("groups recent messages under the conversation each came from", async () => {
    const desktopApi = renderWithSources([
      {
        triggerId: "inbound-message",
        conversation: conversation("C-ALERTS", "f-alerts"),
        supported: true,
        candidates: [candidate("a1", "C-ALERTS", "disk full")],
      },
      {
        triggerId: "inbound-message:slack::C-METRICS",
        conversation: conversation("C-METRICS", "f-metrics"),
        supported: true,
        candidates: [candidate("m1", "C-METRICS", "p99 over budget")],
      },
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Replay" }));

    const alerts = await screen.findByRole("heading", { name: "f-alerts" });
    const metrics = screen.getByRole("heading", { name: "f-metrics" });
    const alertsGroup = alerts.parentElement as HTMLElement;
    const metricsGroup = metrics.parentElement as HTMLElement;
    expect(within(alertsGroup).getByText("disk full")).toBeInTheDocument();
    expect(within(alertsGroup).queryByText("p99 over budget")).toBeNull();
    expect(within(metricsGroup).getByText("p99 over budget")).toBeInTheDocument();

    fireEvent.click(within(metricsGroup).getByRole("button", { name: "Replay" }));
    await waitFor(() =>
      expect(desktopApi.replayAutomationInbound).toHaveBeenCalledWith({
        automationId: "automation-2",
        message: expect.objectContaining({ id: "m1", conversationId: "C-METRICS" }),
        // The group it was listed under, so the main process need not guess.
        triggerId: "inbound-message:slack::C-METRICS",
      }),
    );
  });

  it("says which source cannot serve history while still listing the others", async () => {
    renderWithSources([
      {
        triggerId: "inbound-message",
        conversation: conversation("C-ALERTS", "f-alerts"),
        supported: true,
        candidates: [candidate("a1", "C-ALERTS", "disk full")],
      },
      {
        triggerId: "inbound-message:telegram::-100",
        conversation: {
          channel: "telegram",
          conversationId: "-100",
          conversationKind: "channel",
          title: "Ops Room",
        },
        supported: false,
        unsupportedReason: "provider",
        candidates: [],
      },
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Replay" }));

    // Mixed providers: each heading names its provider.
    expect(
      await screen.findByRole("heading", { name: "Slack · f-alerts" }),
    ).toBeInTheDocument();
    const ops = screen.getByRole("heading", { name: "Telegram · Ops Room" });
    expect(ops.parentElement).toHaveTextContent(
      "Telegram can't serve conversation history",
    );
    expect(screen.getByText("disk full")).toBeInTheDocument();
    // Something is replayable, so there is no "test against new traffic" nudge.
    expect(screen.queryByText(/Preview live messages/)).toBeNull();
  });

  it("names each source's own reason when none can be replayed", async () => {
    renderWithSources([
      {
        triggerId: "inbound-message:slack:dm:U-AVERY",
        conversation: {
          channel: "slack",
          conversationId: "U-AVERY",
          conversationKind: "dm",
          recipientUserId: "U-AVERY",
          title: "Avery",
        },
        supported: false,
        unsupportedReason: "contact_dm",
        candidates: [],
      },
      {
        triggerId: "inbound-message:telegram::-100",
        conversation: {
          channel: "telegram",
          conversationId: "-100",
          conversationKind: "channel",
          title: "Ops Room",
        },
        supported: false,
        unsupportedReason: "provider",
        candidates: [],
      },
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Replay" }));

    const avery = await screen.findByRole("heading", { name: "Slack · Avery (DM)" });
    expect(avery.parentElement).toHaveTextContent(
      "can't read back a contact's direct messages",
    );
    expect(
      screen.getByRole("heading", { name: "Telegram · Ops Room" }).parentElement,
    ).toHaveTextContent("Telegram can't serve conversation history");
    expect(screen.getByText(/Preview live messages/)).toBeInTheDocument();
  });
});
