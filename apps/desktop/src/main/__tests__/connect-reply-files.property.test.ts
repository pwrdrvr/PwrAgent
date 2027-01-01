import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { connectImagePiece, maxReplyFileBytes } from "@pwragent/shared/contracts/pwf3-registry";
import { ConnectPictures, type PictureThread, type Replies } from "../federation/connect-pictures";
import { readReplyFile } from "../federation/connect-reply-files";
import { readConnectPicture, type ConnectCaller, type ConnectThreadOwner } from "../federation/connect-threads";

const one: PictureThread = { backend: "codex", threadId: "one" };
type Message = { role: "user" | "assistant"; text: string };
const ask = (file: string, offset = 0) => tuple("file", tuple(one.threadId, one.backend), file, offset);
const allowed = async (thread: PictureThread) => thread;
const pages = (...list: Message[][]): Replies => async function* () { yield* list; };

function store(read: (file: string) => Promise<Buffer>) {
  const file = vi.fn(async (_thread: PictureThread, name: string) => read(name));
  return { file, pictures: new ConnectPictures({
    describe: async (_thread, messages) => messages, read: async () => { throw new Error("unused"); }, file,
  }) };
}

const paths = ["/w/a b.pdf", "/w/100%.md", "src/app.rs", "~/out/x (1).csv", "C:\\out\\_r.pdf"] as const;
/** Ways to write a file in Markdown, and whether that gives a phone something to open. */
const ways: [(file: string) => string, boolean][] = [
  [file => `See [it](<${file.replaceAll("%", "%25")}>).`, true],
  [file => `- **[\`it\`](<${file.replaceAll("%", "%25")}:12>)**`, true],
  [file => `:codex-file-citation{path="${file}" purpose="output"}`, true],
  [file => `I wrote ${file}.`, false],
  [file => `\`[it](<${file}>)\``, false],
  [file => `\`\`\`\n[it](<${file}>)\n\`\`\``, false],
  [file => `\`:codex-file-citation{path="${file}"}\``, false],
  // A follow-up that never finished reads as written.
  [file => `Try :codex-followup[fix [x]{prompt="a"} or see [it](<${file.replaceAll("%", "%25")}>).`, true],
  // A follow-up reads as its label. Nobody sees what its prompt links.
  [file => `:codex-followup[Open it]{prompt="Read [it](<${file}>)"}`, false],
];

it("opens exactly the files that an assistant's reply links", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.array(fc.record({
      role: fc.constantFrom<Message["role"]>("assistant", "user"), file: fc.constantFrom(...paths), way: fc.constantFrom(...ways),
    }), { maxLength: 3 }), { maxLength: 3 }),
    fc.constantFrom(...paths, "/etc/hosts"),
    async (written, wanted) => {
      const { pictures, file } = store(async name => Buffer.from("bytes of " + name));
      const call = pictures.callFile(ask(wanted), allowed,
        pages(...written.map(page => page.map(({ role, file: name, way: [write] }) => ({ role, text: write(name) })))));
      const linked = written.flat().some(({ role, file: name, way: [, opens] }) => role === "assistant" && name === wanted && opens);
      if (linked) {
        expect(Buffer.from((await call).get(3) as Uint8Array).toString()).toBe("bytes of " + wanted);
      } else {
        await expect(call).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
        expect(file).not.toHaveBeenCalled();
      }
    },
  ));
});

it("looks for the link and reads the file once for all its pieces", async () => {
  const bytes = Buffer.alloc(connectImagePiece * 2 + 5, 7);
  const { pictures, file } = store(async () => bytes);
  const replies = vi.fn(pages([], [{ role: "assistant", text: "[x](/w/x.bin)" }], [{ role: "assistant", text: "never read" }]));
  const pieces = [await pictures.callFile(ask("/w/x.bin"), allowed, replies),
    ...await Promise.all([1, 2].map(i => pictures.callFile(ask("/w/x.bin", i * connectImagePiece), allowed, replies)))];
  expect(Buffer.concat(pieces.map(piece => piece.get(3) as Uint8Array)).equals(bytes)).toBe(true);
  for (const piece of pieces) {
    expect(piece.get(1)).toEqual(createHash("sha256").update(bytes).digest());
    expect(piece.get(2)).toBe(bytes.length);
  }
  expect(file).toHaveBeenCalledTimes(1);
  await expect(pictures.callFile(ask("/w/x.bin", 3 * connectImagePiece), allowed, replies)).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
  pictures.dispose();
});

it("finds a link in one thread only for that thread", async () => {
  const { pictures, file } = store(async () => Buffer.from("x"));
  const other = tuple("file", tuple("two", one.backend), "/w/x", 0);
  await pictures.callFile(ask("/w/x"), allowed, pages([{ role: "assistant", text: "[x](/w/x)" }]));
  await expect(pictures.callFile(other, allowed, pages([{ role: "assistant", text: "nothing" }])))
    .rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(file).toHaveBeenCalledTimes(1);
  pictures.dispose();
});

describe("where the owner looks for a link", () => {
  const open = (history: string[][], live: { kind: string; text: string }[] = []) => {
    const { pictures } = store(async () => Buffer.from("x"));
    onTestFinished(() => pictures.dispose());
    const read = vi.fn(async ({ before }: { before?: string }) => {
      const at = Number(before ?? 0);
      return { replay: { entries: [], messages: history[at]!.map((text, i) => ({ id: at + "-" + i, role: "assistant", text })),
        pagination: { hasPreviousPage: at + 1 < history.length, previousCursor: String(at + 1) } } };
    });
    const owner = {
      read, live: { read: () => ({ texts: live }) },
      index: async () => ({ directories: [], threads: [{ id: one.threadId, source: one.backend, linkedDirectories: [] }] }),
    } as unknown as ConnectThreadOwner;
    const caller = { allows: () => true } as unknown as ConnectCaller;
    return { read, call: readConnectPicture(owner, pictures, ask("/w/x"), caller, new AbortController().signal) };
  };

  it("reads older pages only until it finds the link, and stops after a bounded number", async () => {
    const found = open([["new"], ["older"], ["[x](/w/x)"], ["oldest"]]);
    expect((await found.call).get(2)).toBe(1);
    expect(found.read.mock.calls.map(([{ before }]) => before)).toEqual([undefined, "1", "2"]);
    const far = open([...Array.from({ length: 30 }, () => ["none"]), ["[x](/w/x)"]]);
    await expect(far.call).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect(far.read).toHaveBeenCalledTimes(21);
  });

  it("finds a link in the reply that is still being written, but not in its reasoning", async () => {
    const live = open([["none"]], [{ kind: "message", text: "Wrote [x](/w/x)" }]);
    expect((await live.call).get(2)).toBe(1);
    expect(live.read).not.toHaveBeenCalled();
    await expect(open([["none"]], [{ kind: "thinking", text: "[x](/w/x)" }]).call).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    // A prompt is hidden before it is finished too. The history holds what is finished.
    const prompt = ":codex-followup[Open it]{prompt=\"Read [it](/w/x)";
    await expect(open([["none"]], [{ kind: "message", text: prompt }]).call).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect((await open([[prompt]]).call).get(2)).toBe(1);
  });
});

it("delivers nothing when access ends while the file is read", async () => {
  const held = Promise.withResolvers<Buffer>();
  const { pictures } = store(() => held.promise);
  let access = true;
  const call = pictures.callFile(ask("/w/x"), async thread => {
    if (!access) throw Object.assign(new Error("refused"), { code: E.ERR_SCOPE_DENIED });
    return thread;
  }, pages([{ role: "assistant", text: "[x](/w/x)" }]));
  access = false;
  held.resolve(Buffer.from("secret"));
  await expect(call).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  pictures.dispose();
});

it("never tells the phone why a read failed in the computer's own words", async () => {
  const { pictures } = store(async () => { throw new Error("EACCES: /Users/someone/private"); });
  await expect(pictures.callFile(ask("/w/x"), allowed, pages([{ role: "assistant", text: "[x](/w/x)" }])))
    .rejects.toThrow(/^It may have moved, or PwrAgent can’t read it\.$/);
});

describe("files on this computer", () => {
  let root: string, work: string;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), "reply-files-")));
    work = path.join(root, "work");
    await mkdir(path.join(work, "src"), { recursive: true });
    await writeFile(path.join(work, "src", "app.rs"), "fn main() {}");
    await writeFile(path.join(root, "report.pdf"), "%PDF");
    await writeFile(path.join(root, "empty"), "");
    await writeFile(path.join(root, "large"), "x");
    await truncate(path.join(root, "large"), maxReplyFileBytes + 1);
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("reads a linked file in the thread's folder and one an agent saved elsewhere", async () => {
    expect((await readReplyFile("src/app.rs", work, [work])).toString()).toBe("fn main() {}");
    expect((await readReplyFile("../report.pdf", work, [work])).toString()).toBe("%PDF");
    expect((await readReplyFile(path.join(root, "report.pdf"), undefined, [])).toString()).toBe("%PDF");
  });

  it.each([
    ["a missing file", "gone.txt", "It may have moved, or PwrAgent can’t read it."],
    ["a folder", "src", "This link opens a folder, not a file."],
    ["an empty file", "../empty", "This file is empty."],
    ["a file over the limit", "../large", "This file is over 32 MB. Open it on the computer."],
    ["another computer's share", "//server/share/a.txt", "It may have moved, or PwrAgent can’t read it."],
  ])("refuses %s", async (_name, link, reason) => {
    await expect(readReplyFile(link, work, [work])).rejects.toThrow(reason);
  });

  it("refuses a relative link in a thread without a folder", async () => {
    await expect(readReplyFile("src/app.rs", undefined, [])).rejects.toThrow("It may have moved");
  });

  it("refuses PwrAgent's own state, also behind a link in the thread's folder", async () => {
    const home = path.join(root, "pwragent");
    const state = path.join(home, "profiles", "default", "state", "state.db");
    await mkdir(path.dirname(state), { recursive: true });
    await writeFile(state, "private");
    vi.stubEnv("PWRAGENT_HOME", home);
    try {
      await expect(readReplyFile(state, work, [work])).rejects.toThrow("It may have moved");
      if (process.platform !== "win32") {
        await symlink(state, path.join(work, "notes.md"));
        await expect(readReplyFile("notes.md", work, [work])).rejects.toThrow("It may have moved");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
