import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { ListOperatorRequestsResponse, OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import { showAllTodos } from "../../../test/todo-inbox";
import { InboxFleetStore, type InboxFleetApi, type InboxFleetPeer } from "../inbox-fleet";
import { ThreadTodosPanel } from "../ThreadTodosPanel";
import type { ThreadTodosView } from "../thread-todos-view";

const work = vi.hoisted(() => ({ details: 0 }));
vi.mock("@pwragent/shared/action-inbox-request", async (original) => {
  const actual = await original<typeof import("@pwragent/shared/action-inbox-request")>();
  return { ...actual, buildInboxRequestDetail: (...input: Parameters<typeof actual.buildInboxRequestDetail>) => {
    work.details++;
    return actual.buildInboxRequestDetail(...input);
  } };
});

const mini = { scope: "remote" as const, instanceId: "mini" };
const card = (id: string, createdAt: number, extra: Partial<ThreadTodo> = {}): ThreadTodo => ({
  id, backend: "codex", threadId: `t-${id}`, threadTitle: `Thread ${id}`, title: `Card ${id}`, kind: "handoff", status: "open",
  createdAt, updatedAt: createdAt, sourceProject: { key: "app", label: "App", path: "/app", repositoryKey: "github.com/acme/app" }, ...extra,
});
const approval = (requestId: string, createdAt: number): OperatorServerRequest => ({
  backend: "codex", threadTitle: "Release", createdAt, federationTarget: mini, notification: {
    method: "item/commandExecution/requestApproval",
    params: { threadId: "release", turnId: "turn", requestId, command: "pnpm publish --tag next", cwd: "/work/app" },
  } as AppServerPendingRequestNotification,
});

function setup(options: { peers?: InboxFleetPeer[]; local?: ThreadTodo[]; remote?: ThreadTodo[]; requests?: OperatorServerRequest[] } = {}) {
  const held = { requests: options.requests ?? [approval("r1", 300)], todos: options.remote ?? [] };
  const api = {
    listOperatorRequests: vi.fn(async (): Promise<ListOperatorRequestsResponse> => ({ serverRequests: held.requests, questions: [], seenKeys: [] })),
    listThreadTodos: vi.fn(async () => ({ todos: held.todos })),
    getNavigationQueryPage: vi.fn(async () => ({ entries: [{ row: { id: "release", source: "codex", linkedDirectories: [],
      checkoutProject: { key: "application", label: "application", repositoryKey: "github.com/acme/app" } } }] })),
    setFederationEventSubscriptions: vi.fn(async ({ subscriptions }) => ({ subscriptions })),
  } as unknown as InboxFleetApi;
  const fleet = new InboxFleetStore(api);
  fleet.setPeers(options.peers ?? [{ instanceId: "mini", label: "Mini", status: "connected", capabilities: ["thread_detail", "pending_request_control"] }]);
  const open = options.local ?? [card("old", 100), card("new", 200, { sourceProject: { key: "/x/app", label: "App", path: "/x/app", repositoryKey: "github.com/other/app" } })];
  const view: ThreadTodosView = {
    open, openByThreadKey: new Map(open.map((entry) => [threadTodoThreadKey(entry), [entry]])), revision: 0, runningIds: new Set(),
    instances: [{ instanceId: "mini", label: "Mini" }], localMachine: { label: "Studio" },
    threadTitle: (entry) => entry.threadTitle ?? "Untitled thread",
    resolve: vi.fn(async (entry) => entry), run: vi.fn(async (entry) => entry), setItemChecked: vi.fn(async (entry) => entry),
    openThread: vi.fn(), openStartedThread: vi.fn(), waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(),
    respond: vi.fn(async () => { held.requests = []; }), dismissQuestion: vi.fn(async () => undefined), dismissedQuestionKeys: new Set(),
    openWait: vi.fn(), threadTitleForKey: (_key, title) => title ?? "Untitled thread", threadProjectForKey: () => undefined, fleet,
  };
  const panel = () => <ThreadTodosPanel view={view} threadKey="codex:elsewhere" />;
  return { api, view, held, fleet, ...render(panel()) };
}

const rows = () => within(screen.getByRole("list", { name: "Waiting on you" })).getAllByRole("listitem")
  .filter((node) => node.classList.contains("inbox-entry"));
const titles = () => rows().map((row) => row.querySelector(".thread-todos-panel__row-title")!.textContent);

beforeEach(() => { vi.spyOn(document, "hasFocus").mockReturnValue(true); });
afterEach(() => {
  // The order and project outlive a panel, as the lens does.
  const project = screen.queryByRole("combobox", { name: "Project" });
  if (project) chooseSelectOption(project, /^All projects/);
  cleanup();
  vi.restoreAllMocks();
});

it("lists what waits on every computer by when it opened, and reads the others only on All", async () => {
  const { api, view } = setup();
  expect(api.listOperatorRequests).not.toHaveBeenCalled();
  showAllTodos("Newest first");
  await waitFor(() => expect(titles()).toEqual(["Run pnpm publish --tag next", "Card new", "Card old"]));
  const [first] = rows();
  await waitFor(() => expect(first!.textContent).toContain("application"));
  expect(first!.querySelector(".inbox-entry__machine")!.textContent).toBe("Mini");
  fireEvent.click(within(first!).getByRole("button", { name: "Open thread: Release" }));
  expect(view.openWait).toHaveBeenCalledOnce();
  chooseSelectOption(screen.getByRole("combobox", { name: "Order" }), "Oldest first");
  expect(titles()).toEqual(["Card old", "Card new", "Run pnpm publish --tag next"]);
});

it("filters by repository, not by folder or project name", async () => {
  setup();
  showAllTodos("Newest first");
  await waitFor(() => expect(rows()).toHaveLength(3));
  const project = screen.getByRole("combobox", { name: "Project" });
  await waitFor(() => expect(selectOptionLabels(project)).toEqual(["All projects (3)", "App (2)", "App (1)"]));
  chooseSelectOption(project, /^App \(2\)/);
  expect(titles()).toEqual(["Run pnpm publish --tag next", "Card old"]);
});

it("shows all of a request before it is answered, and reads its computer again after", async () => {
  const { api, view } = setup();
  showAllTodos("Newest first");
  await waitFor(() => expect(rows()).toHaveLength(3));
  const details = screen.getByRole("button", { name: "Details: Run pnpm publish --tag next" });
  fireEvent.click(details);
  expect(screen.getByRole("button", { name: "Hide details: Run pnpm publish --tag next" }).getAttribute("aria-expanded")).toBe("true");
  expect(rows()[0]!.querySelector(".inbox-details")!.textContent).toContain("/work/app");
  const reads = vi.mocked(api.listOperatorRequests!).mock.calls.length;
  await act(async () => { fireEvent.click(within(rows()[0]!).getAllByRole("button").find(({ textContent }) => /^(Allow|Approve)/.test(textContent!))!); });
  expect(view.respond).toHaveBeenCalledOnce();
  expect(vi.mocked(api.listOperatorRequests!).mock.calls.length).toBe(reads + 1);
  await waitFor(() => expect(titles()).toEqual(["Card new", "Card old"]));
});

it("opens another computer's card in the list, and acts on it there", async () => {
  const start = card("start", 500, { federationTarget: mini, action: { type: "start_thread", prompt: "Audit the importer in full." } });
  const review = card("review", 400, { federationTarget: mini, kind: "review", action: { type: "start_review" } });
  const { view } = setup({ remote: [start, review], requests: [], local: [] });
  showAllTodos("Newest first");
  await waitFor(() => expect(titles()).toEqual(["Card start", "Card review"]));
  // A review starts in its own thread's composer, so its row only opens that thread.
  expect(screen.queryByRole("button", { name: "Details: Card review" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Details: Card start" }));
  expect(rows()[0]!.textContent).toContain("Audit the importer in full.");
  await act(async () => { fireEvent.click(within(rows()[0]!).getByRole("button", { name: /Dismiss/ })); });
  expect(view.resolve).toHaveBeenCalledWith(start, "dismissed", undefined, undefined);
});

it("names every computer it could not read, and never says that nothing waits because of it", async () => {
  const peer = (instanceId: string, label: string, extra: Partial<InboxFleetPeer> = {}): InboxFleetPeer =>
    ({ instanceId, label, status: "connected", capabilities: ["thread_detail", "pending_request_control"], ...extra });
  const { api } = setup({ local: [], requests: [], peers: [
    peer("mini", "Mini"), peer("away", "Travel", { status: "connecting" }), peer("away2", "Attic", { status: "degraded" }),
    peer("shy", "Shy", { capabilities: ["thread_detail"] }),
  ] });
  vi.mocked(api.listThreadTodos!).mockImplementation(async (request) => {
    if (request!.federationTarget!.instanceId === "mini") throw new Error("no answer");
    return { todos: [] };
  });
  showAllTodos("Newest first");
  const coverage = await screen.findByLabelText("Computers not in this list");
  await waitFor(() => expect([...coverage.querySelectorAll("p")].map(({ textContent }) => textContent)).toEqual([
    "Offline: Attic, Travel", "Could not be read: Mini (no answer)", "Does not share approvals with this computer: Shy",
  ]));
  expect(screen.queryByText("Nothing to do.")).toBeNull();
  expect(screen.getByText("Nothing waits on the computers read so far.")).toBeTruthy();
});

it("draws and marks seen 100 items at a time", async () => {
  const local = Array.from({ length: 130 }, (_, index) => card(`c${index}`, index));
  const { view } = setup({ local, requests: [] });
  showAllTodos("Newest first");
  await waitFor(() => expect(rows()).toHaveLength(100));
  expect(new Set(vi.mocked(view.markSeen).mock.calls.flatMap(([keys]) => keys)).size).toBe(100);
  fireEvent.click(screen.getByRole("button", { name: "Show 30 more" }));
  expect(rows()).toHaveLength(130);
});

// Each render built every request's whole text again, up to 48,000 characters
// a row, to decide whether its row has a Details button.
it.each([20, 40, 80])("builds the details of %d requests once, however often the list draws", async (count) => {
  setup({ local: [], requests: Array.from({ length: count }, (_, index) => approval(`r${index}`, index)) });
  work.details = 0;
  showAllTodos("Newest first");
  await waitFor(() => expect(rows()).toHaveLength(count));
  for (let index = 0; index < 4; index++) {
    fireEvent.click(within(rows()[index]!).getByRole("button", { name: /^Details/ }));
    expect(rows()[index]!.querySelector(".inbox-details")!.textContent).toContain("/work/app");
  }
  expect(work.details).toBe(count);
});
