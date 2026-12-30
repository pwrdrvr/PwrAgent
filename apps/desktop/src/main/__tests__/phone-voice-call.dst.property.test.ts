import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InboxReply, VoiceAsk, VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneVoiceCall, UnansweredError, type PhoneReach } from "../native-voice/phone-voice-call";
import { dstRunCount } from "./helpers/dst-kit";

beforeEach(() => { vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] }); });
afterEach(() => { vi.useRealTimers(); });

const mini = "00000000-0000-4000-8000-000000000002";
const owners = [undefined, mini] as const;
const commands = ["npm test", "npm run build", "npm run lint"];
type Waiting = { key: string; version: number; open: boolean };

/**
 * The computers, and a network that delivers when the test says so. Each
 * request can arrive late, out of order, or run while its answer gets lost.
 * As in the product, a repeated request ID repeats its first outcome.
 */
class World {
  readonly events: VoiceEvent[] = [];
  readonly spoken: string[] = [];
  /** What each computer really did, whatever anybody was told. */
  readonly ran: { owner?: string; key: string; choice: string; command: string }[] = [];
  readonly items = new Map(owners.map(owner => [owner, [0, 1].map(i => ({ key: `k${i}`, version: 1, open: true }))] as [string | undefined, Waiting[]]));
  readonly net: { go(): void; lose?(): void }[] = [];
  readonly results: { ok: boolean; value: { say?: string; needsTap?: boolean; message?: string } }[] = [];
  readonly receipts = new Map<string, "answered">();
  access = 15;
  /** Access ended at some point, so asking again may have been refused here. */
  revoked = false;
  lost = 0;
  decisions = 0;
  ownerRevision = 1;
  ended = false;
  afterEnd = 0;
  readonly call: PhoneVoiceCall;

  constructor() {
    const hop = (lose?: () => void) => new Promise<void>((resolve, reject) => {
      this.net.push({ go: resolve, ...(lose ? { lose: () => { lose(); reject(new UnansweredError("That computer took too long to answer.")); } } : {}) });
    });
    const reach: PhoneReach = {
      local: () => "gateway", computers: () => [{ label: "Studio" }, { owner: mini, label: "Mini" }],
      access: () => this.access, shares: async () => true, todo: async () => {},
      inboxCurrent: owner => {
        const version = this.ownerRevision;
        return () => !owner || this.ownerRevision === version;
      },
      inbox: (async (owner: string | undefined, request: Parameters<PhoneReach["inbox"]>[1]) => {
        if (request.tag === "list") throw new Error("Unexpected listing");
        const call = request.tag === "item" ? request : { tag: request.tag, ...request.answer, requestId: request.attempt.id };
        if (call.tag === "decide") {
          this.decisions++;
          if (this.ended) this.afterEnd++;
        }
        await hop();
        const item = this.items.get(owner)!.find(({ key }) => key === call.key)!;
        if (call.tag === "item") {
          const reply = item.open ? this.detail(item) : undefined;
          await hop(() => {});
          if (!reply) throw new Error("This was already answered, or its thread stopped waiting.");
          return reply;
        }
        const known = this.receipts.get(call.requestId);
        const refusal = known ? undefined : !item.open ? "This was already answered, or its thread stopped waiting."
          : call.digest[0] !== item.version ? "This request changed. Review it again before you answer." : undefined;
        if (!known && !refusal) {
          this.receipts.set(call.requestId, "answered");
          this.ran.push({ owner, key: item.key, choice: call.choice, command: this.command(item) });
          item.open = false;
        }
        // A refusal that got lost may leave the outcome open: the second one could be about anything.
        await hop(() => { this.lost += refusal ? 2 : 1; });
        if (refusal) throw new Error(refusal);
        return { outcome: "answered" };
      }) as unknown as PhoneReach["inbox"],
    };
    this.call = new PhoneVoiceCall(reach, {
      emit: event => { this.events.push(event); }, speak: async text => { this.spoken.push(text); }, acts: true, approvals: true, device: "phone",
    });
    this.call.phone({ visible: true });
  }

  private command({ key, version }: Waiting) { return commands[(Number(key[1]) + version) % commands.length]!; }
  private detail(item: Waiting): InboxReply<"item"> {
    const { key, version } = item, text = this.command(item);
    return { digest: new Uint8Array(32).fill(version), item: { key, kind: "approval", label: "Approval", title: "Run", openedAtMs: 1, backend: "codex", threadId: key, threadTitle: "Thread " + key },
      request: { title: "Codex wants to run a command", fields: [], sections: [{ kind: "code", label: "Command", text }], choices: [
        { id: "accept", label: "Approve once", effect: "allow", role: "primary" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }] } };
  }

  asks(): VoiceAsk[] { return this.events.flatMap(event => event.kind === "ask" ? [event.ask] : []); }
  ask(owner: string | undefined, key: string) {
    void this.call.director().call({ own: true, tool: "ask_for_approval", arguments: { key, ...(owner ? { instanceId: owner } : {}) } }, async () => { throw new Error("Not forwarded."); })
      .then(result => {
        const { success, contentItems } = result as { success: boolean; contentItems: { text: string }[] };
        this.results.push({ ok: success, value: JSON.parse(contentItems[0]!.text) });
      });
  }
}

type Step =
  | { kind: "ask"; owner: 0 | 1; key: 0 | 1 } | { kind: "net"; pick: number; lose: boolean }
  | { kind: "read" } | { kind: "answer"; text: string } | { kind: "changes" | "elsewhere"; owner: 0 | 1; key: 0 | 1 }
  | { kind: "dismiss" | "end" | "reconnect" | "replace" | "lock" | "unlock" | "read-only" | "granted" } | { kind: "wait"; ms: number };
const which = { owner: fc.constantFrom(0 as const, 0 as const, 1 as const), key: fc.constantFrom(0 as const, 1 as const) };
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("ask" as const), ...which }) },
  { weight: 9, arbitrary: fc.record({ kind: fc.constant("net" as const), pick: fc.nat(5), lose: fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }) }) },
  { weight: 5, arbitrary: fc.constant({ kind: "read" as const }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("answer" as const), text: fc.constantFrom("Yes.", "Yes.", "Yes.", "Decline it.", "No.") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("changes" as const, "elsewhere" as const), ...which }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("dismiss" as const, "end" as const, "lock" as const, "unlock" as const, "read-only" as const, "granted" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(300, 4_200, 21_000) }) },
) as fc.Arbitrary<Step>;

const settled = (state: VoiceAsk["state"]) => state === "allowed" || state === "declined" || state === "closed";
const flush = () => vi.advanceTimersByTimeAsync(0);

/** The oracle: what the person is told about a request agrees with what its computer did. */
function check(world: World) {
  let open: number | undefined, highest = 0;
  const last = new Map<number, VoiceAsk>();
  for (const ask of world.asks()) {
    if (last.has(ask.ask)) expect(settled(last.get(ask.ask)!.state), `ask ${ask.ask} spoke after its end`).toBe(false);
    // One request at a time, and never an older one again.
    if (open !== undefined && open !== ask.ask) throw new Error("Two requests were open at once.");
    expect(ask.ask).toBeGreaterThanOrEqual(highest);
    highest = ask.ask;
    last.set(ask.ask, ask);
    open = settled(ask.state) ? undefined : ask.ask;
  }
  return last;
}

async function replay(steps: Step[]) {
  // A run that failed leaves its call behind.
  vi.clearAllTimers();
  const world = new World(), { call } = world;
  for (const value of steps) {
    if (value.kind === "ask") world.ask(owners[value.owner], "k" + value.key);
    else if (value.kind === "net") {
      const [message] = world.net.length ? world.net.splice(value.pick % world.net.length, 1) : [];
      if (value.lose && message?.lose) message.lose();
      else message?.go();
    } else if (value.kind === "read") {
      // The voice reads the last question in full, and the speaker falls quiet.
      const question = world.asks().at(-1)?.question;
      if (question) {
        call.phone({ speaking: true });
        call.assistant(question);
        await vi.advanceTimersByTimeAsync(9_000);
        call.phone({ speaking: false });
      }
    } else if (value.kind === "answer") {
      call.phone({ hearing: true });
      call.phone({ hearing: false });
      call.person(value.text);
    } else if (value.kind === "changes") {
      const item = world.items.get(owners[value.owner])![value.key]!;
      if (item.open) item.version++;
    } else if (value.kind === "elsewhere") world.items.get(owners[value.owner])![value.key]!.open = false;
    else if (value.kind === "dismiss") call.dismiss(world.asks().at(-1)?.ask ?? 0);
    else if (value.kind === "end") { call.end(); world.ended = true; }
    else if (value.kind === "reconnect") call.reconnect();
    else if (value.kind === "replace") world.ownerRevision++;
    else if (value.kind === "lock" || value.kind === "unlock") call.phone({ visible: value.kind === "unlock" });
    else if (value.kind === "read-only" || value.kind === "granted") { world.access = value.kind === "granted" ? 15 : 3; world.revoked ||= value.kind === "read-only"; }
    else if (value.kind === "wait") await vi.advanceTimersByTimeAsync(value.ms);
    await flush();
    check(world);
  }
  // Everything still on its way arrives.
  for (let i = 0; i < 200 && (world.net.length || i < 5); i++) {
    world.net.shift()?.go();
    await flush();
  }
  return world;
}

function truthful(world: World) {
  const last = check(world);
  const deciding = world.asks().filter(({ state }) => state === "deciding").map(({ ask }) => ask);
  // Each decision ran at most once, on the computer and for the command that was read out.
  expect(world.ran.length).toBeLessThanOrEqual(deciding.length);
  for (const { owner, key, command } of world.ran) {
    expect([...last.values()].some(ask => deciding.includes(ask.ask) && ask.owner === owner && ask.key === key && ask.question.includes(command))).toBe(true);
  }
  for (const [ask, { state, owner, key, note, question }] of last) {
    // Only the command that was read out counts. The request may have changed since.
    const ran = world.ran.filter(entry => entry.owner === owner && entry.key === key && question.includes(entry.command));
    if (state === "allowed") expect(ran.map(({ choice }) => choice)).toContain("accept");
    if (state === "declined") expect(ran.map(({ choice }) => choice)).toContain("decline");
    // A request that ran is never said to be unanswered.
    if (state === "closed" && deciding.includes(ask) && ran.length && !world.ended) expect(note, `ask ${ask}`).toMatch(/may have|already answered/u);
  }
  // One lost answer is asked for again. Only a second one leaves the outcome open.
  const unknown = world.spoken.filter(text => text.startsWith("I don’t know")).length;
  if (!world.revoked) expect(unknown * 2).toBeLessThanOrEqual(world.lost);
  // Whoever says yes hears what came of it.
  if (!world.ended) expect(world.spoken.filter(text => /^(?:Approved|Declined|That did not|I don’t know)/u.test(text)).length).toBe(deciding.length);
  expect(world.afterEnd).toBe(0);
  const uses = world.events.flatMap(event => event.kind === "tool" ? [event] : []);
  expect(uses.filter(({ state }) => state !== "running").map(({ use }) => use).sort()).toEqual(uses.filter(({ state }) => state === "running").map(({ use }) => use).sort());
}

const arrives: Step = { kind: "net", pick: 0, lose: false }, lost: Step = { kind: "net", pick: 0, lose: true };
// While it is read out, the call looks once whether the request still waits.
const asksYes: Step[] = [{ kind: "ask", owner: 1, key: 0 }, arrives, arrives, { kind: "read" }, arrives, arrives, { kind: "answer", text: "Yes." }];

it("asks once more when the answer to a yes got lost, and approves once", async () => {
  // It said “That did not go through”, though the computer had run the command.
  const world = await replay([...asksYes, arrives, lost, arrives, arrives]);
  truthful(world);
  expect([world.asks().at(-1)!.state, world.ran.length, world.spoken.at(-1)]).toEqual(["allowed", 1, "Approved."]);
});

it("requires fresh consent if a different route now reaches the same computer", async () => {
  const world = await replay([...asksYes.slice(0, -1), { kind: "replace" }, asksYes.at(-1)!]);
  truthful(world);
  expect(world.decisions).toBe(0);
  expect(world.asks().at(-1)!.state).toBe("closed");
});

it.each([
  ["reconnect", false], ["reconnect", true], ["replace", false], ["replace", true],
] as const)("keeps an in-flight decision on its original line through %s, lost reply %s", async (kind, lose) => {
  const world = await replay([...asksYes, arrives, { kind }, lose ? lost : arrives]);
  check(world);
  expect(world.ran).toHaveLength(1);
  expect(world.decisions).toBe(1);
  expect(world.asks().at(-1)!.state).toBe(lose ? "closed" : "allowed");
  expect(world.spoken.at(-1)).toMatch(lose ? /^I don’t know whether/u : /^Approved\./u);
  if (lose) expect(world.asks().at(-1)!.note).toMatch(/may have gone through/u);
});

it("does not claim to know when the second answer got lost too", async () => {
  const world = await replay([...asksYes, arrives, lost, arrives, lost]);
  truthful(world);
  expect(world.ran).toHaveLength(1);
  expect(world.spoken.at(-1)).toMatch(/^I don’t know whether/u);
  expect(world.asks().at(-1)!.note).toMatch(/may have gone through/u);
});

it("tells the truth about every request, whatever order the computers answer in", async () => {
  let ran = 0, unknown = 0;
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 6, maxLength: 40, size: "max" }), fc.boolean(), async (steps, led) => {
    const world = await replay([...led ? asksYes : [], ...steps]);
    ran += world.ran.length;
    unknown += world.spoken.filter(text => text.startsWith("I don’t know")).length;
    truthful(world);
    world.call.end();
    expect(vi.getTimerCount()).toBe(0);
  }), { numRuns: dstRunCount(15) });
  if (process.env.MBT_RUNS) console.warn({ ran, unknown });
  expect(ran).toBeGreaterThan(0);
}, process.env.MBT_RUNS ? 120_000 : undefined);
