import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import * as git from "../app-server/git-executable";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { equivalentLaunchChange } from "../factory/factory-launch-change";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

const source = { baseOid: "a".repeat(40), headOid: "b".repeat(40) };
const target = { baseOid: "c".repeat(40), headOid: "d".repeat(40), worktreePath: "/fixture" };
const compare = () => equivalentLaunchChange(target, source);
const raw = ({ baseOid, headOid }: typeof source) => `:100644 100644 ${baseOid} ${headOid} M\0file\0`;
const patch = (from: string, to: string, line: number, body: string) =>
  `diff --git a/file b/file\nindex ${from}..${to} 100644\n--- a/file\n+++ b/file\n`
  + `@@ -${line},2 +${line},2 @@\n${body}\n`;
const branch = patch(source.baseOid, source.headOid, 12, " context\n-old\n+new");
const rebased = patch(target.baseOid, target.headOid, 13, " context\n-old\n+new");
const upstream = patch(source.baseOid, target.baseOid, 1, " first\n-before\n+after");
const carried = patch(source.headOid, target.headOid, 1, " first\n-before\n+after");

afterEach(() => vi.restoreAllMocks());

function fixture(after: string | Error = raw(target)) {
  const read = vi.spyOn(git, "runGitCommand").mockImplementation(async (_, args) => {
    if (args[0] === "merge-base") return { stdout: args[2]!, stderr: "" };
    if (!args.includes("--raw")) throw new Error("Patch went through the buffered runner");
    const stdout = args.at(-2) === source.headOid ? raw(source) : after;
    if (stdout instanceof Error) throw stdout;
    return { stdout, stderr: "" };
  });
  const stream = vi.spyOn(git, "streamGitCommand").mockRejectedValue(new Error("Unexpected patch read"));
  function send(text: string, width = 65_536, stopped = false) {
    stream.mockImplementationOnce(async (_, __, { onStdout }) => {
      for (let i = 0; i < text.length; i += width) {
        if (!onStdout(text.slice(i, i + width))) return { stopped: true };
      }
      return { stopped };
    });
  }
  return { read, stream, send };
}

it("ignores only blob IDs and hunk positions across arbitrary stream boundaries", async () => {
  const { send } = fixture();
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 128 }), fc.integer({ min: 1, max: 9999 }),
    fc.string(), fc.boolean(), async (width, line, payload, change) => {
      const body = " context\n-old\n+" + payload;
      send(patch(source.baseOid, source.headOid, 12, body));
      send(patch(target.baseOid, target.headOid, line, body + (change ? " " : "")), width);
      if (!change) {
        send(upstream, width);
        send(carried);
      }
      expect(await compare()).toBe(!change);
    },
  ));
});

it("checks the last bytes of both upstream patches with a constant number of Git calls", async () => {
  const { read, stream, send } = fixture();
  const longLine = "x".repeat(2_862_277);
  send(branch);
  send(rebased);
  send(upstream.slice(0, -1) + longLine + "\n");
  send(carried.slice(0, -1) + longLine + "\t\n");
  expect(await compare()).toBe(false);
  expect(read).toHaveBeenCalledTimes(4);
  expect(stream.mock.calls.map(([, args]) => args.slice(-3))).toEqual([
    [source.baseOid, source.headOid, "--"], [target.baseOid, target.headOid, "--"],
    [source.baseOid, target.baseOid, "--"], [source.headOid, target.headOid, "--"],
  ]);
  for (const [, args, options] of stream.mock.calls) {
    expect(args).toEqual(expect.arrayContaining([
      "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "--full-index", "--unified=3", "--ignore-submodules=none",
    ]));
    expect(options).toMatchObject({ timeout: 10_000, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } });
  }
});

it.each([
  ["context", rebased.replace(" context", " different")],
  ["hunk length", rebased.replace(",2", ",3")],
  ["whitespace", rebased.replace("+new", "+new ")],
  ["line ending", rebased.replace("+new", "+new\r")],
])("rejects changed %s", async (_, changed) => {
  const { send } = fixture();
  send(branch);
  send(changed, 1);
  expect(await compare()).toBe(false);
});

it("keeps index-like payload after an embedded CR even at a chunk boundary", async () => {
  const { send } = fixture();
  send(branch.slice(0, -1) + "\rindex a..b\n");
  send(rebased.slice(0, -1) + "\rindex c..d\n", 1);
  expect(await compare()).toBe(false);
});

it.each([
  ["a mode change", raw(target).replace(" 100644 ", " 100755 ")],
  ["a path change", raw(target).replace("file", "other")],
  ["an extra file", raw(target) + raw(target).replace("file", "extra")],
  ["raw overflow", Object.assign(new RangeError("overflow"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })],
] as const)("does not start patch comparison after %s", async (_, after) => {
  const { stream } = fixture(after);
  expect(await compare()).toBe(false);
  expect(stream).not.toHaveBeenCalled();
});

it.each([
  ["empty", ""], ["invalid UTF-8", branch + "+\ufffd\n"], ["binary", branch + "GIT binary patch\n"],
  ["unfinished payload", branch.slice(0, -1)], ["unfinished header", branch + "index "],
  ["oversized header", branch + "@@ " + "a".repeat(4096) + "\n"],
])("stops after the first patch on %s input", async (_, text) => {
  const { stream, send } = fixture();
  send(text, 1);
  expect(await compare()).toBe(false);
  expect(stream).toHaveBeenCalledOnce();
});

it.each(["", "diff --git", rebased])("propagates a Git deadline regardless of how much output arrived (%#)", async text => {
  const { send } = fixture();
  send(branch);
  send(text, 7, true);
  await expect(compare()).rejects.toThrow(/timed out/i);
});

it("keeps paid receipts and starts no replacement work when the last upstream diff times out", async () => {
  const { send } = fixture();
  const { ports, checkout, git: state, item, events } = automaticFixture("ask");
  ports.owner.reuse = equivalentLaunchChange;
  const scheduler = createFactoryAutomaticScheduler(ports);
  try {
    checkout.headOid = source.headOid;
    state.baseTipCommit = source.baseOid;
    scheduler.request();
    await scheduler.drain();
    const receipts = item().run?.done;
    expect(receipts?.map(row => row.stepId)).toEqual(expect.arrayContaining(["investigate", "review"]));
    const started = events.length;

    checkout.headOid = target.headOid;
    state.baseTipCommit = target.baseOid;
    send(branch);
    send(rebased);
    send(upstream);
    send(carried, 7, true);
    scheduler.request();
    await scheduler.drain();
    expect(events).toHaveLength(started);
    expect(item().run?.done).toEqual(receipts);
    expect(item().run?.failed?.reason).toMatch(/timed out/i);
  } finally {
    scheduler.dispose();
  }
});

it("propagates a Git failure after a newline-aligned prefix", async () => {
  const { send, stream } = fixture();
  send(branch);
  stream.mockImplementationOnce(async (_, __, { onStdout }) => {
    onStdout(rebased);
    throw new Error("git exited with code 128");
  });
  await expect(compare()).rejects.toThrow("git exited with code 128");
});

it("propagates raw Git failures unrelated to the buffer limit", async () => {
  fixture(new Error("missing tree"));
  await expect(compare()).rejects.toThrow("missing tree");
});

it("stops at the patch byte limit even on a complete line", async () => {
  const { stream } = fixture();
  stream.mockImplementationOnce(async (_, __, { onStdout }) => {
    const block = "+" + "é".repeat(32_767) + "\n";
    for (let i = 0; i < 256; i++) expect(onStdout(block)).toBe(true);
    expect(onStdout("\n")).toBe(false);
    return { stopped: true };
  });
  expect(await compare()).toBe(false);
  expect(stream).toHaveBeenCalledOnce();
});
