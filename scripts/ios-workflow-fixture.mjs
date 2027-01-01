// Computers that do everything an iPhone can ask of them, for the workflow
// tests and screenshots. A test sets `slow` or `fail` on a machine to see what
// a person sees while it waits and when it goes wrong.
import { ReadError, todoRevision, tuple } from "../packages/federation/relay/viewer";
import { historyWorkingField, workingField } from "../packages/federation/src/pwf3-transport/connect-route";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { projectValue } from "../packages/shared/src/contracts/pwf3-schema";
import { threadSettingsSnapshot } from "../packages/shared/src/contracts/pwf3-thread-settings";
import { inboxFleet } from "./ios-inbox-fixture.mjs";

const seed = (length, value) => new Uint8Array(length).fill(value);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export const refused = (code, message) => new ReadError(WireErrorCode[code], message, false);

export function review({ number, title, checks = "passing", lifecycle = "open", decision = "approved", merge = "mergeable", repo = "storefront", running = false }) {
  return tuple("github.com", "acme", repo, number, title, checks, lifecycle, decision, "main", "fix/" + number, merge,
    "0123456789abcdef0123456789abcdef01234567", "github", running).set(18, 4).set(19, 120).set(20, 14).set(21, 3);
}

/** One to-do as its computer lists it. */
export function todoRow({ id, thread = "a", threadTitle = "Ship the checkout redesign", project = "storefront", title, detail, kind = "note", updatedAt = 1000, error, running, action, steps }) {
  return tuple(id, "codex", thread, threadTitle, project, title, detail, kind, BigInt(updatedAt), error, running || undefined, action && tuple(...action),
    steps?.map(step => tuple(step.id, step.text, !!step.checked, step.required || undefined)));
}

const page = rows => tuple(3, seed(32, 1), tuple(1n, 1n), seed(32, 1), seed(16, 1), rows);
const turn = ({ id, items }) => tuple(id, items.map(({ id: item, role = "assistant", text }) => tuple(item, role, text, "message", 0)));

/** What each machine can hold beyond an inbox: `threads[].turns`, `todos` and `launch`. */
export function workflowFleet(machines, options = {}) {
  for (const machine of machines) Object.assign(machine, { commands: [], created: [], sent: [], receipts: new Map(), ...machine });
  async function answer(machine, method, params, fleet) {
    const command = method === "command.dispatch", tag = command ? params.get(1) : method === "collection.read" ? method + "/" + params.get(1) : method;
    if (method === "connect.inbox") return void (machine.slow?.[method] && await pause(machine.slow[method]));
    if (command) machine.commands.push({ tag, id: params.get(3), input: params.get(7) });
    const wait = machine.slow?.[tag] ?? machine.slow?.any ?? 0;
    if (wait) await pause(wait);
    const run = async () => {
      if (method === "command.receipt") {
        const known = machine.receipts.get(params.get(3));
        if (!known) throw refused("ERR_RESOURCE_NOT_FOUND", undefined);
        return known;
      }
      if (command) return machine.receipts.get(params.get(3)) ?? await act(machine, tag, params, fleet);
      if (method === "connect.settings" && machine.settings) return projectValue(threadSettingsSnapshot, machine.settings).wire;
      if (method === "connect.image") return tuple();
      if (method === "thread.history") return history(machine, params);
      if (method !== "collection.read") return;
      const id = params.get(1), scope = params.get(2);
      if (id === 11 && scope.get(2) === "connect-factory-board") {
        const rows = machine.board ?? [];
        return page(rows).set(10, tuple(machine.boardTotal ?? rows.length));
      }
      if (id === 11 && scope.get(2) === "connect-dreaming") {
        const rows = typeof machine.factory === "function" ? machine.factory() : machine.factory ?? [];
        return page(rows).set(10, tuple(rows.length));
      }
      if (id === 11) {
        const only = scope.get(1) === "thread" && scope.get(2).get(1);
        return page((machine.todos ?? []).filter(todo => !only || todo.thread === only).map(todoRow));
      }
      if (id === 2) {
        const { projects = [["dir:web", "storefront"], ["dir:api", "orders-api"]], models = [["terra", "GPT-6.1 Terra"], ["mini", "GPT-6.1 Mini"]], backends } = machine.launch ?? {};
        const offer = tuple(models.map(([model, label]) => tuple(model, label, undefined, "medium", ["low", "medium", "high"], ["standard", "fast"])), undefined, models[0]?.[0], undefined,
          ["default", "auto", "full-access"], "default");
        return page([tuple("scratch", "Scratch", "scratch"), ...projects.map(([key, label]) => tuple(key, label, "project", undefined, "worktree"))])
          .set(10, tuple(backends ?? [tuple("codex", "Codex", models[0]?.[0], offer)], "codex"));
      }
      if (scope.get(1) === "exact") {
        const thread = (machine.threads ?? []).find(({ id }) => id === scope.get(3).get(1));
        if (!thread) throw refused("ERR_RESOURCE_NOT_FOUND");
        const row = tuple(thread.id, undefined, undefined, thread.title, undefined, 1, undefined, thread.updatedAt).set(17, "codex").set(18, thread.attention ?? "recent").set(19, false);
        const wanted = scope.get(4);
        if (scope.get(2) === "summary") row.set(21, (thread.reviews ?? []).filter(pr => !wanted || pr.get(4) === wanted.get(4)));
        return page([row]).set(10, tuple(wanted ? Date.now() : "complete"));
      }
    };
    const failing = machine.fail?.[tag];
    if (failing?.before) { failing.times = (failing.times ?? 1) - 1; if (failing.times <= 0) delete machine.fail[tag]; throw failing.before; }
    const reply = await run();
    // The computer did it, but its answer never came.
    if (failing?.after) { failing.times = (failing.times ?? 1) - 1; if (failing.times <= 0) delete machine.fail[tag]; throw failing.after; }
    return reply;
  }

  function history(machine, params) {
    const thread = (machine.threads ?? []).find(({ id }) => id === params.get(1).get(1));
    if (!thread) throw refused("ERR_RESOURCE_NOT_FOUND");
    const turns = thread.turns ?? [], before = params.get(3), end = before ? turns.findIndex(({ id }) => id === before) : turns.length;
    const from = Math.max(0, end - 10);
    const reply = tuple(turns.slice(from, end).map(turn), from ? turns[from].id : undefined, undefined, tuple(1n, 1n));
    if (params.get(historyWorkingField)) reply.set(workingField, !!thread.working);
    return reply;
  }

  async function act(machine, tag, params, fleet) {
    const id = params.get(3), input = params.get(7);
    const receipt = (result, state = "completed") => {
      const made = tuple(id, params.get(2), params.get(5), state, 1, 2, 3, undefined, result, state === "completed" ? "completed" : undefined, tag, params.get(6), tuple(1n, 0n));
      machine.receipts.set(id, made);
      return made;
    };
    if (tag === "turn.start") {
      const thread = machine.threads.find(({ id }) => id === params.get(6).get(1));
      machine.sent.push({ thread: thread.id, text: input.get(1) });
      (thread.turns ??= []).push({ id: "sent-" + machine.sent.length, items: [{ id: "u" + machine.sent.length, role: "user", text: input.get(1) }] });
      const made = receipt(tuple(thread.turns.at(-1).id), "dispatched");
      fleet.touch(machine, thread);
      return made;
    }
    if (tag === "thread.create") {
      const title = input.get(4) ?? "New thread", thread = "new-" + (machine.created.length + 1);
      machine.created.push({ project: input.get(2), model: input.get(3), title });
      (machine.threads ??= []).unshift({ id: thread, title, updatedAt: Date.now(), turns: [] });
      fleet.change();
      return receipt(tuple(thread, "codex", "default"));
    }
    const todos = machine.todos ?? [], itemId = input.get(1).split(":")[0];
    if (tag === "todo.resolve" && input.get(3)) {
      // The rules of connect-owner.ts: only the version that the dismissal made comes back.
      if ((machine.version ?? 16) < 16) throw refused("ERR_SCOPE_DENIED");
      if (todos.some(({ id }) => id === itemId)) throw refused("ERR_CONFLICT", "This to-do is already open.");
      const closed = (machine.dismissed ?? []).find(({ todo }) => todo.id === itemId), revision = closed && todoRevision(closed.todo.updatedAt);
      if (!closed || !input.get(2).every((byte, i) => byte === revision[i])) throw refused("ERR_CONFLICT", "This to-do changed after you dismissed it.");
      if (closed.todo.refusal) throw refused("ERR_CONFLICT", closed.todo.refusal);
      machine.dismissed = machine.dismissed.filter(other => other !== closed);
      closed.todo.updatedAt++;
      machine.todos = [...todos.slice(0, closed.at), closed.todo, ...todos.slice(closed.at)];
      for (const entry of closed.items) if (entry.todo) entry.todo.todo.updatedAtMs = BigInt(closed.todo.updatedAt);
      machine.items.push(...closed.items);
      fleet.change(machine);
      return receipt(tuple(todoRevision(closed.todo.updatedAt)));
    }
    const todo = todos.find(({ id }) => id === itemId);
    if (!todo) throw refused("ERR_RESOURCE_NOT_FOUND", "This to-do is no longer open.");
    const revision = todoRevision(todo.updatedAt ?? 1000);
    if (!input.get(2).every((byte, i) => byte === revision[i])) throw refused("ERR_CONFLICT", "This to-do changed. Look at it again.");
    let started;
    if (tag === "todo.check") {
      const step = todo.steps.find(({ id }) => id === input.get(1).split(":")[1]);
      step.checked = input.get(3);
      todo.updatedAt = (todo.updatedAt ?? 1000) + 1;
    } else {
      if (tag === "todo.resolve") {
        todo.updatedAt = (todo.updatedAt ?? 1000) + 1;
        (machine.dismissed ??= []).push({ todo, at: todos.indexOf(todo), items: machine.items.filter(({ item }) => item.key === "todo:" + todo.id) });
      }
      machine.todos = todos.filter(other => other !== todo);
      machine.items = machine.items.filter(({ item }) => item.key !== "todo:" + todo.id);
      if (tag === "todo.action" && input.get(3) === "start_thread") {
        machine.threads.unshift({ id: "started", title: todo.action[7] ?? todo.title, updatedAt: Date.now(), turns: [] });
        started = tuple("codex", "started");
      }
    }
    fleet.touch(machine, machine.threads?.find(({ id }) => id === todo.thread));
    return receipt(tuple(todoRevision(todo.updatedAt ?? 1000), started, tag === "todo.action" ? todo.result : undefined));
  }

  const fleet = inboxFleet(machines, { version: machines[0].version ?? 16, ...options, answer });
  if (machines[0].tools) {
    const open = fleet.openViewer;
    fleet.openViewer = async (...args) => Object.assign(await open(...args), machines[0].tools);
  }
  /** A thread moved, which is what makes the phone read its computer again. */
  fleet.touch = (machine, thread) => {
    if (thread) thread.updatedAt = Date.now();
    fleet.change(machine);
    for (const tell of fleet.readers ?? []) tell(thread);
  };
  return fleet;
}
