import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let dom, surface, messageArticle, ReplyFiles, life;
beforeEach(async () => {
  dom = new JSDOM("<main></main>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  surface = dom.window.document.querySelector("main");
  life = new AbortController();
  ({ messageArticle } = await import("../apps/ios/transcript"));
  ({ ReplyFiles } = await import("../apps/ios/files"));
});
afterEach(() => {
  life.abort();
  dom.window.close();
  vi.unstubAllGlobals();
});

const settle = () => new Promise(resolve => setTimeout(resolve));

function thread(source = {}) {
  const said = [], native = [], reads = [], heard = [];
  let clock = 0;
  const files = new ReplyFiles({
    blocked: () => undefined, reason: error => error.detail, announce: text => said.push(text),
    hear: text => heard.push(text), now: () => clock += 1000,
    read: (path, signal, progress) => new Promise((done, fail) => {
      reads.push({ path, signal, progress, done, fail });
      signal.addEventListener("abort", () => fail(signal.reason));
    }),
    swift: async (action, id, extra = {}) => { native.push({ action, id, ...extra }); return ""; },
    base64: bytes => Buffer.from(bytes).toString("base64"), textScale: () => 1.15, ...source,
  }, surface, life.signal);
  const say = (role, text) => {
    const article = messageArticle(role, "local", text, false, () => {}, body => { if (role === "assistant") files.dress(body); });
    surface.replaceChildren(article);
    return [...surface.querySelectorAll("button[data-file]")];
  };
  return { say, said, heard, native, reads };
}

it("reads the file a reply links and hands Swift exactly its bytes", async () => {
  const { say, native, reads, said } = thread();
  const [link] = say("assistant", 'Done. :codex-file-citation{path="/w/out/play test.pdf" purpose="output"}');
  expect(link.textContent).toBe("play test.pdf");
  link.click();
  expect(reads[0].path).toBe("/w/out/play test.pdf");
  expect(link.getAttribute("aria-label")).toBe("Stop opening play test.pdf");
  reads[0].progress(.4);
  expect(link.style.getPropertyValue("--share")).toBe("45%");
  // The reply is drawn again while the file loads.
  const [again] = say("assistant", "[play test.pdf](</w/out/play test.pdf>)");
  expect(again.hasAttribute("data-opening")).toBe(true);
  const bytes = Uint8Array.from({ length: 2_000_000 }, (_, i) => i % 251);
  reads[0].done(bytes);
  await vi.waitFor(() => expect(native.at(-1).action).toBe("show"));
  expect(native[0]).toMatchObject({ action: "begin", name: "play test.pdf" });
  const sent = Buffer.concat(native.filter(({ action }) => action === "write").map(({ data }) => Buffer.from(data, "base64")));
  expect(sent.equals(Buffer.from(bytes))).toBe(true);
  expect(new Set(native.map(({ id }) => id)).size).toBe(1);
  await settle();
  expect(again.getAttribute("aria-label")).toBe("Open file: play test.pdf");
  expect(said).toEqual([]);
});

it("offers nothing to open in what anyone else wrote, in code, or for a web address", () => {
  const { say } = thread();
  expect(say("user", "[a.ts](/w/a.ts)")).toEqual([]);
  expect(say("assistant", "`[a.ts](/w/a.ts)` and [site](https://example.com/a.ts) and /w/a.ts")).toEqual([]);
});

it("stops on a second tap, and when another file or screen takes over", async () => {
  const { say, native, reads, said } = thread();
  const [one, two] = say("assistant", "[a](/w/a.ts) [b](/w/b.ts)");
  one.click();
  one.click();
  expect(reads[0].signal.aborted).toBe(true);
  expect(one.hasAttribute("data-opening")).toBe(false);
  one.click();
  two.click();
  expect([reads[1].signal.aborted, reads[2].signal.aborted]).toEqual([true, false]);
  expect([one, two].map(link => link.hasAttribute("data-opening"))).toEqual([false, true]);
  life.abort();
  expect(reads[2].signal.aborted).toBe(true);
  await settle();
  expect([native, said]).toEqual([[], []]);
});

it("opens a file at the line its link names, and asks the computer only for the file", async () => {
  const { say, native, reads, heard } = thread();
  const [second, ninth, whole] = say("assistant", "[a](/w/a.rs:2) [a again](/w/a.rs#L9-L12) [all](/w/a.rs)");
  second.click();
  // Another line of the same file is another link, not a second tap.
  ninth.click();
  expect(reads.map(({ path, signal }) => [path, signal.aborted])).toEqual([["/w/a.rs", true], ["/w/a.rs", false]]);
  expect([second, ninth, whole].map(link => link.hasAttribute("data-opening"))).toEqual([false, true, false]);
  reads[1].done(Uint8Array.of(1));
  await vi.waitFor(() => expect(native.at(-1)).toMatchObject({ action: "show", line: "9", scale: "1.15" }));
  await settle();
  whole.click();
  reads[2].done(Uint8Array.of(1));
  await vi.waitFor(() => expect(native.filter(({ action }) => action === "show")).toHaveLength(2));
  expect(native.at(-1)).not.toHaveProperty("line");
  expect(heard).toEqual([]);
});

it("takes a double tap for one, and tells VoiceOver about a slow file and a stop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let at = 0;
    const { say, heard, reads } = thread({ now: () => at });
    const [link] = say("assistant", "[a](/w/a.ts)");
    link.click();
    at = 399;
    link.click();
    expect(reads.map(({ signal }) => signal.aborted)).toEqual([false]);
    vi.advanceTimersByTime(499);
    expect(heard).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(heard).toEqual(["Opening a.ts"]);
    at = 400;
    link.click();
    expect([reads[0].signal.aborted, heard]).toEqual([true, ["Opening a.ts", "Stopped"]]);
  } finally { vi.useRealTimers(); }
});

it("says why a file does not open, and lets go of it", async () => {
  let blocked = "Update PwrAgent on Studio to open files on this iPhone.";
  const { say, reads, said, native } = thread({ blocked: () => blocked });
  const [link] = say("assistant", "[a](/w/a.ts)");
  link.click();
  expect(reads).toEqual([]);
  blocked = undefined;
  link.click();
  reads[0].fail(Object.assign(new Error(), { detail: "This file is empty." }));
  await settle();
  link.click();
  reads[1].fail(new Error("internal"));
  await settle();
  expect(said).toEqual(["Update PwrAgent on Studio to open files on this iPhone.", "Couldn’t open a.ts. This file is empty.", "Couldn’t open a.ts."]);
  expect([link.hasAttribute("data-opening"), native]).toEqual([false, []]);
});

it("drops what Swift holds when it cannot show the file", async () => {
  const native = [];
  const { say, reads, said } = thread({ swift: async (action, id) => {
    native.push(action);
    if (action === "show") throw new Error("no");
    return id;
  } });
  const [link] = say("assistant", "[a](/w/a.ts)");
  link.click();
  reads[0].done(Uint8Array.of(1));
  await vi.waitFor(() => expect(native).toEqual(["begin", "write", "show", "drop"]));
  expect(said).toEqual(["Couldn’t open a.ts."]);
});

it("offers only links that the computer finds in the same reply", async () => {
  const { repliesLink } = await import("../apps/desktop/src/main/federation/connect-reply-files");
  const { say } = thread();
  const folders = ["/w/", "./", "src/", "../", "~/", "C:\\out\\", "C:/out/", "file:///w/", "file:///C:/out/", "https://a.test/"];
  const names = ["a.ts", "play test.pdf", "a%20b.md", "100%.md", "_r.csv", "r&d.txt", "a (1).csv", "x[1].tsx", "é.md", "a*b*.md", "Makefile"];
  const ends = { "": undefined, ":12": "12", "#L3": "3", ":4:2": "4", "#L7-L9": "7" };
  const wraps = [target => `[it](<${target}>)`, target => `[it](${target})`, target => `**[\`it\`](<${target}>)**`, target => `[it](${target} "why")`,
    target => `:codex-file-citation{path="${target}" purpose="output"}`, target => `\`[it](<${target}>)\``, target => `[i*t](<${target}>)`];
  const places = [text => text, text => `- ${text}\n- done`, text => `> ${text}`, text => `# ${text}`, text => `| a |\n| - |\n| ${text} |`, text => `1. one\n\n   ${text}`];
  let offered = 0;
  fc.assert(fc.property(fc.array(fc.record({
    folder: fc.constantFrom(...folders), name: fc.constantFrom(...names), end: fc.constantFrom(...Object.keys(ends)),
    wrap: fc.constantFrom(...wraps), place: fc.constantFrom(...places),
  }), { minLength: 1, maxLength: 3 }), links => {
    const text = links.map(({ folder, name, end, wrap, place }) => place("See " + wrap(folder + name + end) + ".")).join("\n\n");
    const lines = links.map(({ end }) => ends[end]);
    for (const { dataset } of say("assistant", text)) {
      offered++;
      expect(lines, text).toContain(dataset.line);
      if (links.length === 1) expect(dataset.file, text).not.toMatch(/[:#]L?\d+$/);
      expect(repliesLink([{ role: "assistant", text }], dataset.file), text + "\n" + dataset.file).toBe(true);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  expect(offered).toBeGreaterThan(20);
});

it("shows the last file tapped, whole, in every order of reads and Swift's answers", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(0, 1, 2), { minLength: 1, maxLength: 5 }), async (schedule, taps) => {
    surface.replaceChildren();
    // Two writes to Swift each, without their real weight. The scheduler prints what it is given.
    const shown = [], said = [], bytes = [1, 2, 3].map(n => ({ length: 900_000, subarray: from => Uint8Array.of(n, from ? 1 : 0) }));
    // Files.swift: one file at a time, and only its own ID may write or show it.
    let held, tapped, clock = 0;
    const files = new ReplyFiles({
      blocked: () => undefined, reason: () => undefined, announce: text => said.push(text), hear() {}, now: () => clock += 1000,
      base64: piece => Buffer.from(piece).toString("base64"), textScale: () => 1,
      read: (path, signal) => schedule.schedule(Promise.resolve(), "read " + path).then(() => { signal.throwIfAborted(); return bytes[+path[3]]; }),
      swift: (action, id, { name, data, line } = {}) => {
        // The bridge delivers messages in order. Only its answers wait.
        let failed = false;
        if (action === "begin") held = { id, name, data: [] };
        else if (held?.id !== id) failed = action !== "drop";
        else if (action === "write") held.data.push(Buffer.from(data, "base64"));
        else if (action === "drop") held = undefined;
        else shown.push({ name: held.name, line, data: [...Buffer.concat(held.data)] });
        return schedule.schedule(Promise.resolve(), action).then(() => { if (failed) throw new Error("invalid"); return ""; });
      },
    }, surface, life.signal);
    const article = messageArticle("assistant", "local", "[a](/w/0.a:1) [b](/w/0.a:2) [c](/w/2.a)", false, () => {}, body => files.dress(body));
    surface.replaceChildren(article);
    const links = [...surface.querySelectorAll("button[data-file]")];
    // The last tap's file, or nothing when that tap stopped the one loading.
    const clicks = schedule.scheduleSequence(taps.map(n => async () => {
      // Once the viewer covers the thread, no link can be tapped.
      if (shown.length) return;
      tapped = tapped === n ? undefined : n;
      links[n].click();
    }));
    await schedule.waitIdle();
    await clicks.task;
    expect(links.some(link => link.hasAttribute("data-opening"))).toBe(false);
    expect(said).toEqual([]);
    expect(shown.map(({ name, line }) => [name, line])).toEqual(
      tapped === undefined ? [] : [[["0.a", "1"], ["0.a", "2"], ["2.a", undefined]][tapped]]);
    for (const { name, data } of shown) expect(data).toEqual([+name[0] + 1, 0, +name[0] + 1, 1]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 15) });
});
