import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { FORGE_TRANSFER_IDLE_MS, FORGE_TRANSFER_TOTAL_MS } from "../pr-status/forge-transfer-deadline";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { dstRunCount } from "./helpers/dst-kit";

/*
 * GitHub answers a log read with a redirect to separate storage. Whatever the
 * order of answers, chunks, failures and cancellations:
 *
 *   1. A download never delays or refuses a GitHub request, and its failure
 *      starts no GitHub cooldown.
 *   2. At most three GitHub requests and three downloads run at once.
 *   3. A download that keeps arriving completes; a silent one ends 30 seconds
 *      after its last chunk, and any one ends at five minutes.
 *   4. A signed URL is used as soon as GitHub issues it, never after a wait.
 *   5. Every call settles once, and every slot comes back.
 */
const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
const STORAGE = "https://storage.example.test/log?signature=fixture-secret";

/** `silent` storage accepts the request and never answers it. */
type Ending = "complete" | "stall" | "drop" | "silent";
type Transfer = { gaps: number[]; ending: Ending };
type Command =
  | { kind: "read" }
  | { kind: "merge-read" }
  | { kind: "log"; transfer: Transfer }
  | { kind: "answer" }
  | { kind: "advance"; ms: number }
  | { kind: "cancel"; pick: number };
type Call = { kind: "api" | "log"; controller: AbortController; cancelled: boolean; dispatched: boolean; issuedAt?: number; transfer?: Transfer; result?: { value?: unknown; error?: Error & { code?: string } } };

const gap = fc.constantFrom(0, 1_000, 20_000, FORGE_TRANSFER_IDLE_MS - 1, FORGE_TRANSFER_IDLE_MS + 1);
const transfer: fc.Arbitrary<Transfer> = fc.oneof(
  fc.record({ gaps: fc.array(gap, { maxLength: 5 }), ending: fc.constantFrom<Ending>("complete", "stall", "drop", "silent") }),
  // Long and steady: only the total limit can end these.
  fc.record({ gaps: fc.array(fc.constant(24_000), { minLength: 11, maxLength: 14 }), ending: fc.constant<Ending>("complete") }),
);
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant<Command>({ kind: "read" }),
  fc.constant<Command>({ kind: "merge-read" }),
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("log" as const), transfer }) },
  { weight: 3, arbitrary: fc.constant<Command>({ kind: "answer" }) },
  fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(1, 5_000, 40_000) }),
  fc.record({ kind: fc.constant("cancel" as const), pick: fc.nat(20) }),
);

/** Independent of the client: what the published limits say about one transfer. */
function expectedOutcome({ gaps, ending }: Transfer): string | RegExp {
  if (ending === "silent") return /no data for 30 seconds/;
  let at = 0;
  for (const wait of gaps) {
    if (wait > FORGE_TRANSFER_IDLE_MS && at + FORGE_TRANSFER_IDLE_MS < FORGE_TRANSFER_TOTAL_MS) return /no data for 30 seconds/;
    at += wait;
    if (at >= FORGE_TRANSFER_TOTAL_MS) return /within 5 minutes/;
  }
  return ending === "stall" ? /no data for 30 seconds/ : ending === "drop" ? /connection to GitHub's download server dropped/ : "x".repeat(gaps.length);
}

const flush = async () => { for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setImmediate(resolve)); };

async function replay(scheduler: fc.Scheduler, commands: readonly Command[]): Promise<void> {
  vi.clearAllTimers();
  const calls: Call[] = [];
  const warn = vi.fn();
  let api = 0;
  let downloads = 0;
  const stream = ({ gaps, ending }: Transfer, signal: AbortSignal) => {
    let next = 0;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; downloads--; } };
    return new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => { finish(); controller.error(signal.reason); }, { once: true });
      },
      async pull(controller) {
        const wait = gaps[next++];
        if (wait !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, wait));
          if (!finished) controller.enqueue(new TextEncoder().encode("x"));
        } else if (ending === "stall") {
          await new Promise(() => {});
        } else {
          finish();
          if (ending === "complete") controller.close();
          else controller.error(Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("closed"), { code: "UND_ERR_SOCKET" }) }));
        }
      },
      cancel: finish,
    }, { highWaterMark: 0 });
  };
  const client = new ForgeCiClient({
    githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken: () => true, logger: { warn },
    fetch: async (input, init) => {
      const url = String(input);
      const id = Number(/[?&]call=(\d+)/.exec(url)?.[1]);
      if (url.startsWith(STORAGE)) {
        downloads++;
        expect(downloads).toBeLessThanOrEqual(3);
        expect(Date.now()).toBe(calls[id]!.issuedAt);
        const script = calls[id]!.transfer!;
        if (script.ending !== "silent") return new Response(stream(script, init!.signal!));
        return await new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => {
          downloads--;
          reject(init!.signal!.reason as Error);
        }, { once: true }));
      }
      api++;
      expect(api).toBeLessThanOrEqual(3);
      if (calls[id]) calls[id].dispatched = true;
      try {
        await Promise.race([
          scheduler.schedule(Promise.resolve(), `github ${id}`),
          new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error), { once: true })),
        ]);
      } finally {
        api--;
      }
      if (calls[id]) calls[id].issuedAt = Date.now();
      return calls[id]?.kind === "log"
        ? new Response(null, { status: 302, headers: { location: `${STORAGE}&call=${id}` } })
        : Response.json({ id });
    },
  });
  const start = (kind: Call["kind"], merge = false, script?: Transfer) => {
    const id = calls.length;
    const call: Call = { kind, controller: new AbortController(), cancelled: false, dispatched: false, ...(script ? { transfer: script } : {}) };
    calls.push(call);
    const request = { path: `repos/fixture/project/${kind === "log" ? "jobs/1/logs" : "item"}?call=${id}`, ...(kind === "log" ? { raw: true } : {}) };
    (merge ? client.requestGithubForOperatorMergePreflight(REPO, request, call.controller.signal) : client.requestGithub(REPO, request, call.controller.signal))
      .then((value) => { call.result = { value }; }, (error: Error) => { call.result = { error }; });
  };
  const check = async () => {
    await flush();
    // Only GitHub requests may make a GitHub request wait, and only downloads a download.
    const waiting = calls.filter((call) => !call.dispatched && !call.result);
    const downloading = calls.filter((call) => call.kind === "log" && call.dispatched && !call.result).length;
    if (api < 3) expect(waiting.filter((call) => call.kind === "api" || downloading < 3)).toEqual([]);
  };

  for (const step of commands) {
    if (step.kind === "read" || step.kind === "merge-read") start("api", step.kind === "merge-read");
    else if (step.kind === "log") start("log", false, step.transfer);
    else if (step.kind === "answer") { if (scheduler.count()) await scheduler.waitOne(); }
    else if (step.kind === "advance") await vi.advanceTimersByTimeAsync(step.ms);
    else {
      const call = calls[step.pick % Math.max(1, calls.length)];
      if (call && !call.result) {
        call.cancelled = true;
        call.controller.abort();
      }
    }
    await check();
  }
  for (let turn = 0; turn < 4_000 && calls.some((call) => !call.result); turn++) {
    if (scheduler.count()) await scheduler.waitOne();
    else await vi.advanceTimersByTimeAsync(20_000);
    await check();
  }

  for (const [id, call] of calls.entries()) {
    expect(call.result).toBeDefined();
    const { value, error } = call.result!;
    if (call.cancelled) expect(error).toMatchObject({ code: "cancelled" });
    else if (call.kind === "api") expect({ value, error }).toEqual({ value: { id }, error: undefined });
    else {
      const expected = expectedOutcome(call.transfer!);
      if (typeof expected === "string") expect({ value, error }).toEqual({ value: expected, error: undefined });
      else expect(error).toMatchObject({ code: "provider_error", message: expect.stringMatching(expected) });
      expect(error?.message ?? "").not.toMatch(/fixture-secret|storage\.example/);
    }
  }
  expect(warn.mock.calls.filter(([message]) => message === "forge provider cooldown armed")).toEqual([]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-secret");
  expect({ api, downloads }).toEqual({ api: 0, downloads: 0 });
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const run = (commands: Command[]) => fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scheduler, commands)), { numRuns: 1 });
const log = (gaps: number[], ending: Ending = "complete"): Command => ({ kind: "log", transfer: { gaps, ending } });
const answer: Command = { kind: "answer" };

it("finishes a log that takes longer than 30 seconds while data keeps arriving", () =>
  run([log([20_000, 20_000, 20_000]), answer]));

it("ends a silent download without pausing GitHub reads", () =>
  run([log([1_000], "stall"), answer, { kind: "advance", ms: 40_000 }, { kind: "read" }, answer]));

it("ends a download whose storage never answers", () => run([log([], "silent"), answer]));

it("sends an operator merge read while three slow downloads run", () =>
  run([log([], "stall"), log([], "stall"), log([], "stall"), answer, answer, answer, { kind: "merge-read" }, answer]));

it("asks for a queued download's signed URL only once its slot opens", () =>
  // All four are slow, so one has to queue whichever order GitHub answers in.
  run([...Array.from({ length: 4 }, () => log([20_000, 20_000])), answer, answer, answer, answer]));

it("reads a pull request's diff while three slow downloads run", async () => {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => String(input).endsWith("/logs")
    ? new Response(null, { status: 302, headers: { location: STORAGE } })
    : String(input) === STORAGE
      ? await new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error), { once: true }))
      : new Response("diff --git"));
  const client = new ForgeCiClient({ githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken: () => true, fetch: fetcher });
  const controller = new AbortController();
  const logs = [1, 2, 3].map((id) => client.requestGithub(REPO, { path: `repos/fixture/project/actions/jobs/${id}/logs`, raw: true }, controller.signal).catch((error: Error) => error));
  await flush();
  await expect(client.requestGithub(REPO, { path: "repos/fixture/project/pulls/1", accept: "application/vnd.github.diff", raw: true })).resolves.toBe("diff --git");
  controller.abort();
  expect(await Promise.all(logs)).toMatchObject([{ code: "cancelled" }, { code: "cancelled" }, { code: "cancelled" }]);
});

it("keeps downloads and GitHub requests independent across orders, failures and cancellations", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(command, { minLength: 1, maxLength: 24, size: "max" }), replay), { numRuns: dstRunCount(25) });
});
