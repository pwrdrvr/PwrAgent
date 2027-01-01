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
  const said = [], native = [], reads = [];
  const files = new ReplyFiles({
    blocked: () => undefined, reason: error => error.detail, announce: text => said.push(text),
    read: (path, signal, progress) => new Promise((done, fail) => {
      reads.push({ path, signal, progress, done, fail });
      signal.addEventListener("abort", () => fail(signal.reason));
    }),
    swift: async (action, id, extra = {}) => { native.push({ action, id, ...extra }); return ""; },
    base64: bytes => Buffer.from(bytes).toString("base64"), ...source,
  }, surface, life.signal);
  const say = (role, text) => {
    const article = messageArticle(role, "local", text, false, () => {}, body => { if (role === "assistant") files.dress(body); });
    surface.replaceChildren(article);
    return [...surface.querySelectorAll("button[data-file]")];
  };
  return { say, said, native, reads };
}

it("reads the file a reply links and hands Swift exactly its bytes", async () => {
  const { say, native, reads, said } = thread();
  const [link] = say("assistant", 'Done. :codex-file-citation{path="/w/out/play test.pdf" purpose="output"}');
  expect(link.textContent).toBe("play test.pdf");
  link.click();
  expect(reads[0].path).toBe("/w/out/play test.pdf");
  expect(link.getAttribute("aria-label")).toBe("Stop opening play test.pdf");
  reads[0].progress(.4);
  expect(link.style.getPropertyValue("--share")).toBe("40%");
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
  expect(said).toEqual(["Update PwrAgent on Studio to open files on this iPhone.", "This file is empty.", "Couldn’t open a.ts."]);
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
