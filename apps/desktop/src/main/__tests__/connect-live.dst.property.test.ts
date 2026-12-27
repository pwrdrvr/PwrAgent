import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadMessage, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { readHistory, transcriptItems, type LiveChange } from "../../../../../packages/federation/relay/viewer";
import { ConnectLive } from "../federation/connect-live";
import type { ConnectThreadOwner } from "../federation/connect-threads";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { dstRunCount } from "./helpers/dst-kit";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

type Op = { kind: "write"; what: "message" | "thinking"; text: string }
  | { kind: "sibling"; named: boolean; producer: "active" | "cancelled" | "completed" }
  | { kind: "reviewItem"; type: "agentMessage" | "reasoning"; text?: string }
  | { kind: "finish" | "tool" | "steer" | "refresh" | "change" | "answer" | "end" | "review" | "reviewed" | "cancelReview" } | { kind: "wait"; ms: number };
/** `listed`: how much of a message being written the provider's history holds. */
type Scenario = [setup: { routed: boolean; listed: 0 | 0.5 | 1; missed: boolean }, ops: Op[]];

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("write" as const), what: fc.constantFrom("message" as const, "message" as const, "thinking" as const),
    text: fc.constantFrom("a", " word", "語", "😀", "x".repeat(900)) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("sibling" as const), named: fc.boolean(),
    producer: fc.constantFrom("active" as const, "cancelled" as const, "completed" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("reviewItem" as const), type: fc.constantFrom("reasoning" as const, "agentMessage" as const),
    text: fc.constantFrom(undefined, "評🎯") }) },
  { weight: 7, arbitrary: fc.record({ kind: fc.constantFrom("finish" as const, "tool" as const, "steer" as const, "refresh" as const, "change" as const, "answer" as const, "answer" as const, "end" as const, "review" as const, "reviewed" as const, "cancelReview" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(20, 150, 450) }) },
);
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.record({ routed: fc.boolean(), listed: fc.constantFrom(0 as const, 0.5 as const, 1 as const), missed: fc.boolean() }),
  fc.array(op, { minLength: 1, maxLength: 24, size: "max" }),
);

/** The shipped phone client, links and owner. Only the provider and the page's own drawing are modeled. */
async function follow([{ routed, listed, missed }, ops]: Scenario) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let encrypting = 0;
  const { subtle } = globalThis.crypto, ciphers = (["encrypt", "decrypt"] as const).map(name => {
    const run = subtle[name].bind(subtle);
    return vi.spyOn(subtle, name).mockImplementation((...args) => {
      encrypting++;
      return run(...args).finally(() => { encrypting--; });
    });
  });
  const history: AppServerThreadMessage[] = [{ id: "ask", role: "user", text: "Go", createdAt: 1000 }];
  const texts = new Map<string, string>([["ask", "Go"]]);
  let current: { id: string; what: "message" | "thinking"; missed: boolean } | undefined, items = 0, working = true;
  let emit: (method: string, params: object) => void = () => {};
  const waiting: (() => void)[] = [];
  let reads = 0, disruptions = 0;
  let review: string | undefined, reviews = 0, notes = 0, siblings = 0;
  const provider: Partial<ConnectThreadOwner> = {
    // Its answer says what was true when the read began.
    async read() {
      reads++;
      const messages = [...history];
      const at = messages.findIndex(({ id }) => id === current?.id);
      if (at >= 0) {
        const characters = [...texts.get(current!.id)!];
        messages[at] = { ...messages[at]!, text: characters.slice(0, Math.floor(characters.length * listed)).join("") };
      }
      const entries = messages.map((message): AppServerThreadMessageEntry => ({ ...message, type: "message" }));
      await new Promise<void>(answer => { waiting.push(answer); });
      return { replay: { messages, entries, pagination: { supportsPagination: true, hasPreviousPage: false } } };
    },
    index: async () => ({ directories: [], threads: [{ id: thread.id, source: "codex", title: "T", linkedDirectories: [],
      inbox: { inInbox: false }, prs: [], threadStatus: working ? "active" : "idle" }] }) as never,
  };
  const id = routed ? ownerIds[0] : gatewayId;
  const t = await topology(gatewayId, [ownerIds[0]], owner => owner === id ? { ...provider, live: new ConnectLive(listener => {
    const send = emit;
    emit = (method, params) => {
      send(method, params);
      listener({ backend: "codex", notification: { method, params: { threadId: thread.id, turnId: "turn", ...params } } } as AgentEvent);
    };
    return () => {};
  }) } : {});
  t.gateway.grants.set(ownerIds[0], 7);
  t.owners[0]!.grants.set(gatewayId, 7);
  const hop = await link(t.gateway, t.owners[0]!, 14);
  const phone = await connectPhone(t.gateway, t.reads, 15n);
  const change = () => {
    disruptions++;
    if (routed) t.owners[0]!.state.changed();
    else t.reads.invalidate(new Set([JSON.stringify([thread.backend, thread.id])]));
  };

  // The page of client.ts: one read at a time, and one more for whatever came meanwhile.
  let rows = new Map<string, { origin: unknown; text: string }>(), loading = false, dirty = false;
  let update: NodeJS.Timeout | undefined;
  let failure: unknown;
  const check = (key: string, text: string) => {
    // Long thinking fills several rows, and the phone shows the last one.
    const [, part = "0", item] = /^(?:thinking-(\d+)-)?(.*)$/.exec(key)!;
    const truth = (texts.get(item!) ?? "").toWellFormed();
    if (part === "0" ? !truth.startsWith(text) : !truth.includes(text)) failure ??= new Error(`${key} shows ${text} of ${truth}`);
  };
  const apply = (change: LiveChange) => {
    if (change.kind === "turn") return true;
    const row = rows.get(change.id);
    if (change.fresh === !!row) return false;
    if (change.fresh) for (const [key, { origin }] of rows) if (origin === "thinking") rows.delete(key);
    rows.set(change.id, { origin: change.origin, text: (row?.text ?? "") + change.text });
    check(change.id, rows.get(change.id)!.text);
    return true;
  };
  const load = async () => {
    if (loading) return void (dirty = true);
    loading = true;
    dirty = false;
    try {
      const page = await readHistory(phone.viewer, { ...thread, ...(routed && { remote: id }) }, undefined, "name", true, true);
      rows = new Map();
      for (const row of transcriptItems(page.get(1))) {
        rows.set(String(row.get(1)), { origin: row.get(4), text: String(row.get(3)) });
        check(String(row.get(1)), String(row.get(3)));
      }
      if (!dirty) phone.viewer.followThread(page, apply);
    } catch (error) { failure ??= error; }
    finally {
      loading = false;
      if (dirty) changed();
    }
  };
  function changed() {
    if (loading) return void (dirty = true);
    update ??= setTimeout(() => {
      update = undefined;
      void load();
    }, 400);
  }
  phone.changed.mockImplementation(changed);
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    // Real encryption takes as long as the machine needs. Wait for all of it.
    for (let quiet = 0; quiet < 6; quiet = encrypting ? 0 : quiet + 1) await new Promise<void>(resolve => { setImmediate(resolve); });
  };
  const finish = () => {
    if (!current) return;
    emit("item/completed", { item: { id: current.id, type: current.what === "message" ? "agentMessage" : "reasoning" } });
    const at = history.findIndex(message => message.id === current!.id);
    if (at >= 0) history[at] = { ...history[at]!, text: texts.get(current.id)! };
    current = undefined;
    change();
  };
  const write = (what: "message" | "thinking", text: string, unseen = false) => {
    if (current?.what !== what) {
      finish();
      current = { id: "item-" + ++items, what, missed: unseen };
      texts.set(current.id, unseen ? "Unseen. " : "");
      if (what === "message") history.push({ id: current.id, role: "assistant", text: "" });
    }
    texts.set(current!.id, texts.get(current!.id)! + text);
    emit(what === "message" ? "item/agentMessage/delta" : "item/reasoning/textDelta", { itemId: current!.id, delta: text, contentIndex: 0 });
  };
  try {
    if (missed) write("message", "seen", true);
    else emit("turn/started", { turn: { id: "turn" } });
    void load();
    for (const op of ops) {
      if (op.kind === "write") {
        if (working) write(op.what, op.text);
      } else if (op.kind === "finish") finish();
      else if (op.kind === "tool") {
        disruptions++;
        emit("item/started", { item: { id: "tool-" + ++items, type: "commandExecution", command: "ls" } });
      } else if (op.kind === "steer") {
        texts.set("steer-" + ++items, "Also this");
        history.push({ id: "steer-" + items, role: "user", text: "Also this" });
        change();
      } else if (op.kind === "refresh") {
        disruptions++;
        void load();
      } else if (op.kind === "sibling") {
        // Producer truth includes a prefix. The observer either joined late or
        // receives a queued delta after the producer finished. History still lags.
        const id = siblings++ ? "sibling-" + siblings : "sibling";
        const turnId = "writer-" + id;
        texts.set(id, "Unseen. tail");
        if (op.producer !== "active") {
          emit("turn/started", { turnId });
          emit("item/agentMessage/delta", { turnId, itemId: id, delta: "Unseen. " });
          emit("turn/" + op.producer, { turnId });
        }
        emit("item/agentMessage/delta", { turnId: op.named ? turnId : undefined, itemId: id, delta: "tail" });
      } else if (op.kind === "review") {
        if (review) continue;
        review = reviews++ ? "review-" + reviews : "review";
        emit("turn/started", { turnId: review, turn: { id: review } });
        change();
      } else if (op.kind === "reviewItem") {
        if (!review) continue;
        const id = notes++ ? "r:note-" + notes : "r:note";
        const params = { turnId: review, item: { id, type: op.type } };
        emit("item/started", params);
        if (op.text) {
          texts.set(id, op.text);
          const message = op.type === "agentMessage";
          emit(message ? "item/agentMessage/delta" : "item/reasoning/textDelta",
            { turnId: review, itemId: id, delta: op.text, contentIndex: 0 });
          if (message) history.push({ id, role: "assistant", text: op.text });
        }
        emit("item/completed", params);
        if (op.text) change();
      } else if (op.kind === "reviewed" || op.kind === "cancelReview") {
        if (!review) continue;
        emit(op.kind === "reviewed" ? "turn/completed" : "turn/cancelled", { turnId: review, turn: { id: review } });
        review = undefined;
        change();
      } else if (op.kind === "change") change();
      else if (op.kind === "answer") waiting.shift()?.();
      else if (op.kind === "wait") await pass(op.ms);
      else if (working) {
        finish();
        working = false;
        emit("turn/completed", { turn: { id: "turn", status: "completed" } });
        change();
      }
      await pass(0);
      if (failure) throw failure;
    }
    // Whatever came between, the phone ends with the newest text of the thread.
    const newest = () => [...history.slice(-3).map(({ id }) => id), ...(current?.what === "thinking" && !current.missed ? [current.id] : [])]
      .filter(key => key !== current?.id || !current.missed);
    const held = () => newest().map(key => {
      const [row, { text = undefined } = {}] = [...rows].findLast(([id]) => id === key || id.startsWith("thinking-") && id.endsWith("-" + key)) ?? [];
      const whole = texts.get(key)!;
      return text && row !== key && !row!.startsWith("thinking-0-") && whole.endsWith(text) ? whole : text;
    });
    const truth = () => newest().map(key => texts.get(key));
    const settle = async () => {
      for (let i = 0; i < 60 && (loading || update || JSON.stringify(held()) !== JSON.stringify(truth())); i++) {
        for (const answer of waiting.splice(0)) answer();
        await pass(150);
      }
      if (failure) throw failure;
      expect(held()).toEqual(truth());
    };
    await settle();
    expect(reads).toBeLessThanOrEqual(2 * (disruptions + 1));
    // Changes made just now can still be on their way.
    await pass(1000);
    await settle();
    if (!working) return;
    // Text alone never costs a page.
    const more = () => write(current?.what ?? "message", " more");
    let settled = reads;
    for (let i = 0; i < 2; i++) {
      more();
      await pass(600);
    }
    expect([reads, waiting.length]).toEqual([settled, 0]);
    await settle();
    // A refresh costs one, though text arrives while the provider answers.
    settled = reads;
    void load();
    await pass(0);
    more();
    await pass(600);
    await settle();
    await pass(600);
    expect(reads).toBe(settled + 1);
    await settle();
  } finally {
    clearTimeout(update);
    for (const cipher of ciphers) cipher.mockRestore();
    phone.close();
    hop.close();
    vi.useRealTimers();
  }
}

it("pushes the rest of an answer that a steer already follows", () => follow([{ routed: true, listed: 0.5, missed: false }, [
  { kind: "write", what: "message", text: " word" }, { kind: "steer" },
]]));

it("ends with the text of its thread, whatever order reads, pushes and refreshes finish in", async () => {
  await fc.assert(fc.asyncProperty(scenario, follow), { numRuns: dstRunCount(4) });
}, 20_000);

// Cover both routes at each listing depth, alternating the two item types.
it.each([
  ["reasoning", false, 0], ["agentMessage", true, 0],
  ["agentMessage", false, 0.5], ["reasoning", true, 0.5],
  ["reasoning", false, 1], ["agentMessage", true, 1],
] as const)("continues an answer after a parallel %s completion (routed=%s, listed=%s)", (type, routed, listed) =>
  follow([{ routed, listed, missed: false }, [
    { kind: "write", what: "message", text: "Alpha " }, { kind: "answer" }, { kind: "wait", ms: 600 },
    { kind: "review" }, { kind: "reviewItem", type }, { kind: "reviewed" },
    { kind: "write", what: "message", text: "Omega" }, { kind: "wait", ms: 600 },
    { kind: "answer" }, { kind: "refresh" }, { kind: "answer" },
  ]]));

it("keeps the answer on the phone when a missed sibling sends an untagged tail", () =>
  follow([{ routed: true, listed: 0.5, missed: false }, [
    { kind: "write", what: "message", text: "Alpha 🎯 " }, { kind: "answer" }, { kind: "wait", ms: 600 },
    { kind: "sibling", producer: "active", named: false },
    { kind: "write", what: "message", text: "Omega" }, { kind: "wait", ms: 600 },
    { kind: "refresh" }, { kind: "answer" },
  ]]));

it.each([false, true])("rejects a missed sibling's tail on an idle phone (between items=%s)", between =>
  follow([{ routed: between, listed: between ? 1 : 0, missed: false }, [
    { kind: "answer" }, { kind: "wait", ms: 600 },
    ...between ? [{ kind: "write", what: "message", text: "First" }, { kind: "finish" }] as const : [],
    { kind: "sibling", producer: "active", named: false }, { kind: "wait", ms: 600 },
    { kind: "write", what: "message", text: "Omega" }, { kind: "wait", ms: 600 },
    { kind: "refresh" }, { kind: "answer" },
  ]]));
