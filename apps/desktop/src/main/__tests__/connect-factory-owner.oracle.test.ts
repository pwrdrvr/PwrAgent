import { expect, it, onTestFinished, vi } from "vitest";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { Pwf3ConnectVersion } from "@pwragent/shared/contracts/pwf3";
import { connectFactoryBoardRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { PendingServerRequests } from "../app-server/pending-server-requests";
import { FactoryBoardChecks, installFactoryBoardSource } from "../factory/factory-board-checks";
import { raiseFactoryRunNotice } from "../factory/factory-run-notice";
import { setOpenQuestionSource } from "../operator-requests/open-question-thread-keys";
import { connectOwnerPort } from "../federation/connect-owner";
import { createFactoryWorkflowRunStorage } from "../storage/factory-admission-storage";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { desk, fakeVoice, talk } from "./helpers/phone-voice";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const host = vi.hoisted(() => ({} as { db: ReturnType<typeof openInMemoryStateDb>; todos: ThreadTodoService }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: () => host.todos }));
vi.mock("../state/app-state", async original => ({
  ...await original<typeof import("../state/app-state")>(), getAppStateDb: () => host.db,
}));

// Production notice creation, SQLite, scheduler observation, Connect owner,
// peer relay and voice director. Only the call's microphone and AI are fixtures.
it("links a real owner notice to its exact Inbox item, withholds project-only links and reports a saved budget hold", async () => {
  host.db = openInMemoryStateDb();
  onTestFinished(() => { host.db.close(); });
  host.todos = new ThreadTodoService({ store: new ThreadTodoStore(host.db), now: () => 12345 });
  const projectKey = "directory:/private/app";
  const work = { threadId: thread.id, backend: "codex" as const };
  for (const id of ["linked", "summary"]) {
    raiseFactoryRunNotice(host.todos, { projectKey, repository: "example/app", id,
      threads: id === "linked" ? { builder: buildThreadUrl(work) } : {} },
    { key: "factory-merged-" + id, title: "Merged " + id, detail: "Confidential launch evidence" });
  }
  const card = host.todos.list({ status: "open" }).find(todo => todo.threadId === work.threadId)!;
  const until = Date.now() + 30_000;
  const refusal = "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
    + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume.";
  createFactoryWorkflowRunStorage(host.db).upsert({
    ...work, workflowId: "pr-late", updatedAt: 12, done: [], resumedGates: [], heldUntil: until,
    log: [{ at: 12, event: "note", stepId: "review", stepLabel: "Review", detail: refusal }],
  });
  const lease = () => "home";
  const checks = new FactoryBoardChecks(lease);
  checks.observeEnrollment([]);
  checks.begin(projectKey, "inventory", 120_000)("clear");
  onTestFinished(installFactoryBoardSource({
    checks, lease, config: () => ({ tracking: { [projectKey]: true } }), polling: () => true,
    budget: () => ({ day: new Date().toISOString().slice(0, 10), spentUsd: 0, heldUsd: 35, usedUsd: 35, limitUsd: 500, remainingUsd: 465,
      limits: [{ source: "setup", usd: 500 }, { source: "repository", usd: 500 }] }),
    delivery: () => undefined, runs: () => [], activeTurnId: () => undefined,
  }));
  const port = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const voice = fakeVoice();
  const [m2] = ownerIds;
  const { gateway, reads, owners } = await topology(gatewayId, [m2], id => {
    if (id !== m2) return { inbox: desk().inbox, factoryBoard: () => ({ rows: [], total: 0 }) };
    return {
      index: async () => ({ coverage: { state: "complete" },
        threads: [{ id: thread.id, source: work.backend, title: "Fix", titleSource: "derived",
          linkedDirectories: [], inbox: { inInbox: false } }],
        directories: [{ key: projectKey, label: "App", path: "/private/app", kind: "directory",
          needsAttentionCount: 0, threadKeys: ["codex:" + thread.id] }],
      }),
      inbox: { ...desk().inbox, todos: port.inbox!.todos, todo: port.inbox!.todo }, factoryBoard: port.factoryBoard,
    };
  }, { voice: voice.port, ownerName: () => "M4" }, ["M2"]);
  const owner = owners[0]!;
  const signal = new AbortController().signal;
  const records = await port.factoryBoard!(await owner.owner.index(signal), port.inbox!.todos(), signal);
  for (const row of records.rows) expect(decodeValue(connectFactoryBoardRow, encodeValue(connectFactoryBoardRow, row))).toEqual(row);
  gateway.grants.set(m2, 3);
  owner.grants.set(gatewayId, 3);
  await link(gateway, owner, Pwf3ConnectVersion.factoryBoard);
  const phone = await connectPhone(gateway, reads, 3n, undefined, true, Pwf3ConnectVersion.factoryBoard);
  const request = tuple(11, tuple("feed", "connect-factory-board"), undefined, 200);
  const raw = await phone.viewer.read("collection.read", request, m2);
  const rows = (raw.get(6) as unknown[]).map(row => decodeValue(connectFactoryBoardRow, row));
  expect(JSON.stringify(rows)).not.toMatch(/private|confidential/i);
  expect(rows.find(row => row.kind === "workflow")).toMatchObject({
    state: "held", detail: expect.stringContaining("The budget now has $465.00 left of $500.00 (repository policy)"), until,
  });
  expect(rows.filter(row => row.kind === "notice")).toHaveLength(2);
  expect(rows.find(row => row.kind === "notice" && !row.todoId)?.thread).toBeUndefined();
  expect(rows.find(row => row.todoId === card.id)).toMatchObject({ thread: work, state: "needs_you" });
  await talk(phone);
  const result = await voice.tool("factory_status", { project: "App" });
  const key = operatorTodoItemKey(card.id);
  expect(result.value.items.filter((row: { inboxKey?: string }) => row.inboxKey)).toEqual([
    expect.objectContaining({ instanceId: m2, inboxKey: key, threadId: work.threadId }),
  ]);
  expect(result.value.items).toContainEqual(expect.objectContaining({ state: "held", retryAtMs: until, latestStep: "Review",
    detail: expect.stringMatching(/\$465\.00 left of \$500\.00.*Resume for this thread in Factory on this computer/) }));
  const detail = await voice.tool("read_waiting", { instanceId: m2, key });
  expect(detail.ok).toBe(true);
  expect(JSON.stringify(detail.value)).toContain("Merged linked");
  expect(host.todos.list({ status: "open" })).toHaveLength(2);
});

it("projects live native decisions and async questions ahead of working on the exact read-only owner thread", async () => {
  host.db = openInMemoryStateDb();
  onTestFinished(() => host.db.close());
  host.todos = new ThreadTodoService({ store: new ThreadTodoStore(host.db) });
  const key = "directory:/private/app";
  const work = { backend: "codex" as const, threadId: "builder" };
  const lease = () => "lease";
  const checks = new FactoryBoardChecks(lease);
  checks.observeEnrollment([]);
  checks.begin(key, "inventory", 120_000)("clear");
  onTestFinished(installFactoryBoardSource({
    checks, lease, config: () => ({ tracking: { [key]: true } }), polling: () => true,
    delivery: () => undefined, runs: () => [], activeTurnId: () => "turn",
  }));
  const ids = ["builder", "other"];
  for (const id of ids) {
    createFactoryWorkflowRunStorage(host.db).upsert({
      ...work, threadId: id, workflowId: "pr-late", updatedAt: id === "other" ? 21 : 20, done: [], resumedGates: [],
      running: { startedAt: 10, stepId: "review", turnId: "turn" },
    });
  }
  const questions = new Set<string>();
  const pending = new PendingServerRequests();
  const decisions = new Set<string>();
  setOpenQuestionSource({ getOpenQuestionThreadKeys: () => questions });
  onTestFinished(() => setOpenQuestionSource(undefined));
  const registry = {
    onEvent: () => () => {},
    hasNavigationInputRequest: ({ backend, threadId }: typeof work) =>
      decisions.has(backend + ":" + threadId) || !!pending.latestFor(backend, threadId),
    listPendingServerRequests: () => { throw new Error("must not list request bodies"); },
  };
  const port = connectOwnerPort(registry as unknown as Parameters<typeof connectOwnerPort>[0], {} as Parameters<typeof connectOwnerPort>[1]);
  const { gateway, reads } = await topology(gatewayId, [], () => ({
    index: async () => ({ coverage: { state: "complete" },
      threads: ids.map(id => ({ id, source: work.backend, title: "Fix " + id, titleSource: "explicit" as const,
        threadStatus: "active" as const, linkedDirectories: [], inbox: { inInbox: false } })),
      directories: [{ key, label: "App", path: "/private/app", kind: "directory",
        needsAttentionCount: 0, threadKeys: ids.map(id => "codex:" + id) }],
    }),
    inbox: port.inbox, factoryBoard: port.factoryBoard,
  }));
  const phone = await connectPhone(gateway, reads, 3n, undefined, true, Pwf3ConnectVersion.factoryBoard);
  const read = async () => {
    const raw = await phone.viewer.read("collection.read", tuple(11, tuple("feed", "connect-factory-board"), undefined, 200));
    const rows = (raw.get(6) as unknown[]).map(row => decodeValue(connectFactoryBoardRow, row));
    expect(JSON.stringify(rows)).not.toMatch(/private|secret|command|token|credential/i);
    return rows.filter(row => row.kind === "workflow");
  };
  function request(backend: "codex" | "claude", method: string) {
    pending.set(backend, { backend, resolve: vi.fn(), reject: vi.fn(), notification: { method, params: {
      threadId: "builder", turnId: "turn", requestId: "test", prompt: "private command",
      justification: "token", acpMcpToolDetail: "secret credential",
    } } });
  }
  request("claude", "turn/requestApproval");
  expect((await read()).map(row => row.state)).toEqual(["working", "working"]);
  for (const kind of ["decision", "turn/requestApproval", "item/tool/requestUserInput", "question"]) {
    if (kind === "question") questions.add("codex:builder");
    else if (kind === "decision") decisions.add("codex:builder");
    else request("codex", kind);
    const rows = await read();
    expect(rows[0]).toMatchObject({ state: "needs_you", thread: work, title: "Fix builder" });
    expect(rows[1]).toMatchObject({ state: "working", thread: { threadId: "other" } });
    pending.delete("codex");
    decisions.clear();
    questions.clear();
    expect((await read()).every(row => row.state === "working")).toBe(true);
  }
  expect(gateway.submitted).toEqual([]);
});
