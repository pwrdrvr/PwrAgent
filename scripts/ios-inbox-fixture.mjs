// The computers behind an iPhone in the action inbox tests and screenshots.
// Everything they say goes through the registered codec, so a field the
// protocol does not carry cannot appear here.
import { turnReceipt } from "./ios-turn-fixture.mjs";
import { ReadError, tuple } from "../packages/federation/relay/viewer";
import { buildInboxRequestDetail, InboxDecisionError, resolveInboxDecision } from "../packages/shared/src/action-inbox-request";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { encodeInboxReply } from "../packages/shared/src/contracts/pwf3-registry";

/** What an owner sends: no unset field, as its own encoder drops them. */
const set = value => Array.isArray(value) ? value.map(set) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== false).map(([key, entry]) => [key, set(entry)])) : value;
const requestOf = ({ title, sections, fields, choices, note }) => set({ title, sections, fields, choices, note });

const seed = (length, value) => new Uint8Array(length).fill(value);

/**
 * `machines[0]` is the paired computer. It carries the others. `answer` takes
 * any call first, for a computer that does more than hold an inbox.
 */
export function inboxFleet(machines, { version = 11, scopes = 15, answer, steer = version >= 12, reopen = version >= 16 } = {}) {
  for (const machine of machines) Object.assign(machine, { state: "included", access: 7, version, items: [], revision: 1, ...machine });
  const calls = [], decisions = [], listeners = new Set(), updates = [];
  let sequence = 0, hold;
  const summary = ({ items, revision, silent }) => silent ? undefined : tuple(items.length, seed(8, revision));
  const metadata = () => tuple(machines.map((machine, i) => {
    const row = tuple(machine.id, machine.state, i ? machine.access : undefined, machine.name, i ? machine.version : undefined, summary(machine));
    for (const [key, value] of row) if (value === undefined) row.delete(key);
    return row;
  }), 90, machines[0].id).set(4, machines[0].name);
  const threads = () => machines.flatMap(({ id, state, threads = [] }) => state !== "included" ? [] : threads.map(({ id: thread, title, updatedAt, attention = "recent", unread = false, project, reviews }) => {
    const row = tuple(thread, undefined, undefined, title, undefined, 1, undefined, updatedAt).set(17, "codex").set(18, attention).set(19, unread);
    if (project) row.set(20, project);
    if (reviews) row.set(21, reviews).set(22, reviews.length);
    return tuple(id, row);
  }));

  function list(machine, call) {
    const oldest = call.get(2) === true, wanted = call.get(3), after = call.get(4), limit = Number(call.get(5) ?? machine.page ?? 50);
    const sign = oldest ? 1 : -1;
    const order = (x, y) => sign * (x.openedAtMs - y.openedAtMs) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
    const all = machine.items.map(({ item }) => item);
    const rows = all.filter(({ project }) => !wanted || wanted.includes(project)).sort(order)
      .filter(row => !after || order(row, { openedAtMs: Number(after.get(1)), key: after.get(2) }) > 0);
    const items = rows.slice(0, limit), last = items.at(-1);
    return encodeInboxReply("list", { items, total: rows.length, revision: seed(8, machine.revision),
      ...(rows.length > items.length && { next: { openedAtMs: last.openedAtMs, key: last.key } }),
      projects: [...new Set(all.map(({ project }) => project).filter(Boolean))].map(key => ({
        key, label: machine.projects?.[key]?.label ?? key, repositoryKeys: machine.projects?.[key]?.repositories ?? [],
        count: all.filter(({ project }) => project === key).length })),
      ...(machine.hidden && { hidden: machine.hidden }), ...(machine.withheld && { withheld: true }) });
  }

  async function inbox(machine, call) {
    const tag = call.get(1);
    calls.push({ machine: machine.id, tag, call });
    await hold;
    if (machine.fails) throw machine.fails === "denied" ? new ReadError(WireErrorCode.ERR_SCOPE_DENIED, "No access") : new Error("Connection lost");
    if (tag === "list") return list(machine, call);
    const entry = machine.items.find(({ item }) => item.key === call.get(tag === "item" ? 2 : 3));
    if (!entry) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "Closed", false);
    const digest = seed(32, entry.version ?? 1);
    if (tag === "item") return encodeInboxReply("item", { item: entry.item, digest, ...(entry.todo ? { todo: entry.todo } : { request: entry.wait ? requestOf(buildInboxRequestDetail(entry.wait)) : entry.request }) });
    if (machine.loses) { machine.loses--; throw new Error("Connection lost"); }
    if (call.get(4)[0] !== digest[0]) throw new ReadError(WireErrorCode.ERR_CONFLICT, "This request changed. Read it again.", false);
    if (entry.wait) try {
      decisions.push(resolveInboxDecision(entry.wait, call.get(5), new Map((call.get(6) ?? []).map(answer => [answer.get(1), { values: answer.get(2), text: answer.get(3) }]))));
    } catch (error) {
      if (!(error instanceof InboxDecisionError)) throw error;
      throw new ReadError(WireErrorCode.ERR_INVALID_REQUEST, error.message, false);
    }
    machine.items = machine.items.filter(other => other !== entry);
    fleet.change(machine);
    return encodeInboxReply("decide", { outcome: entry.outcome ?? "answered" });
  }

  const fleet = {
    calls, machines,
    /** What each owner did with an answer to a real pending request. */
    decisions,
    /** One computer's inbox moved, and the paired computer says so. */
    change(machine) {
      if (machine) machine.revision++;
      sequence++;
      const rows = threads(), order = rows.map(row => tuple(row.get(1), "codex", row.get(2).get(1)));
      const update = tuple(seed(32, sequence), order, rows, metadata());
      updates.push(update);
      for (const listener of listeners) listener.batch(tuple(1, sequence - 1, sequence, [update], undefined, 9));
    },
    /** Answers wait until the returned function runs. */
    hold() {
      const gate = Promise.withResolvers();
      hold = gate.promise;
      return () => { hold = undefined; gate.resolve(); };
    },
    async openViewer(_host, identity, signal, changed, offline) {
      identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
      let lost = false;
      const following = [];
      // Nothing more arrives over a connection that ended.
      const end = () => { lost = true; for (const listener of following) listeners.delete(listener); };
      identity.socket.addEventListener("close", end);
      // The owner says that the thread this connection read last has changed.
      let reading, foreground;
      (fleet.readers ??= []).push(thread => {
        if (!lost && !signal.aborted && thread && thread === reading) (foreground?.changed ?? changed)(true);
      });
      const disconnect = fleet.disconnect = () => { fleet.down = true; end(); offline(); };
      (fleet.links ??= []).push(disconnect);
      if (fleet.down) throw new Error("Offline");
      return {
        navigation: 5, todos: 7, connect: version, scopes, dashboard: true, actions: true, images: true, launch: true, inbox: version >= 11, voice: version >= 15, steer, reopen, routing: true,
        checkLiveness() {}, close: () => identity.socket.close(), followThread() {}, followText() {}, closeDashboard() {},
        focusThread(lifetime, changed) {
          const selected = foreground = { changed };
          lifetime.addEventListener("abort", () => {
            if (foreground === selected) foreground = reading = undefined;
          }, { once: true });
        },
        followDashboard(cursor, listener) {
          if (lost) return;
          const from = Number(cursor.get(2));
          // Too much was missed to send it again.
          if (sequence - from > (fleet.keeps ?? Infinity)) return listener.reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
          listeners.add(listener);
          signal.addEventListener("abort", () => listeners.delete(listener), { once: true });
          following.push(listener);
          if (from < sequence) listener.batch(tuple(1, from, sequence, updates.slice(from), undefined, 9));
          listener.ready();
        },
        async read(method, params, remote) {
          // A session that ended answers nothing, whatever still holds it.
          if (lost) throw new Error("Connection lost");
          const owner = machines.find(({ id }) => id === (remote ?? machines[0].id));
          if (method === "thread.history" && !params.get(3)) reading = (owner.threads ?? []).find(({ id }) => id === params.get(1).get(1));
          const other = await answer?.(owner, method, params, fleet);
          if (lost) throw new Error("Connection lost");
          if (other) return other;
          if (method === "connect.inbox") return inbox(machines.find(({ id }) => id === (remote ?? machines[0].id)), params);
          if (method === "command.dispatch") {
            calls.push({ machine: remote ?? machines[0].id, tag: "command", call: params });
            return turnReceipt(params, owner.id, "dispatched");
          }
          if (method !== "collection.read") return tuple([], undefined, undefined, tuple(1, 0));
          const [selector, cursor] = [params.get(1), params.get(2)];
          if (selector === 2 || cursor?.get?.(1) === "exact") return new Map([[6, []]]);
          return tuple(3, seed(32, sequence), tuple(9, sequence), undefined, undefined, threads()).set(10, metadata());
        },
      };
    },
  };
  return fleet;
}

/** One request or to-do, with what its computer would send for it. */
export function waiting(key, kind, title, openedAtMs, { project, thread = "Release checklist", detail, blocking = kind !== "todo", ...rest } = {}) {
  const label = { approval: "Approval", "mcp-approval": "App approval", "mcp-input": "App input", questionnaire: "Questions", question: "Question", dependency: "Waiting on you", todo: "To-do" }[kind];
  const item = { key, kind, label, title, openedAtMs, backend: "codex", threadId: "thread-" + key, threadTitle: thread,
    ...(detail && { detail }), ...(project && { project }), ...(blocking && { blocking: true }) };
  return { item, ...rest };
}

export const decisions = [
  { id: "accept", label: "Approve once", effect: "allow", role: "primary" },
  { id: "session", label: "Approve for this session", effect: "allow", role: "other" },
  { id: "decline", label: "Decline", effect: "decline", role: "decline" },
];
