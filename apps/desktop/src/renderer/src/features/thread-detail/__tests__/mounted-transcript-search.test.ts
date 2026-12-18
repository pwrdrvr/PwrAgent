// @vitest-environment jsdom
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { appendRenderedText, MountedTranscriptSearch } from "../mounted-transcript-search";

type Edit = { kind: "append" | "replace" | "move" | "query"; first: boolean; text: string };

async function replay(edits: readonly Edit[]) {
  const host = document.createElement("p");
  const nodes = [document.createTextNode("aaa"), document.createTextNode("Kk")];
  host.append(...nodes);
  let query = "aaa";
  const overlay = new Set<Range>();
  const search = () => new MountedTranscriptSearch(host, query, overlay, () => "", () => {});
  let mounted = search();
  try {
    for (const edit of edits) {
      const node = nodes[edit.first ? 0 : 1]!;
      switch (edit.kind) {
        case "append": appendRenderedText(node, edit.text); break;
        case "replace": node.data = edit.text; break;
        case "move": host.prepend(node); break;
        case "query":
          mounted.disconnect();
          expect(overlay.size).toBe(0);
          query = edit.text;
          mounted = search();
          break;
      }
      await Promise.resolve();
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const expected = Array.from(host.childNodes).flatMap(child =>
        Array.from(child.textContent!.matchAll(pattern), hit => [child, hit.index, hit.index + hit[0].length]));
      expect(mounted.count("")).toBe(expected.length);
      expect(overlay.size).toBe(expected.length);
      expect(expected.map((_hit, index) => {
        const range = mounted.range("", index)!;
        expect(overlay.has(range)).toBe(true);
        expect(range.endContainer).toBe(range.startContainer);
        return [range.startContainer, range.startOffset, range.endOffset];
      })).toEqual(expected);
    }
  } finally {
    mounted.disconnect();
  }
}

it("invalidates an old lone-surrogate hit when an append completes the code point", () => replay([
  { kind: "replace", first: true, text: "aa\uD801" },
  { kind: "query", first: true, text: "\uD801" },
  { kind: "append", first: true, text: "\uDC28" },
  { kind: "query", first: true, text: "𐐀" },
  { kind: "replace", first: true, text: "prefix𐐀𐐨" },
  { kind: "append", first: false, text: "𐐨" },
  { kind: "move", first: false, text: "" },
]));

it("agrees with fresh rendered offsets after edits, moves and query restarts", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    kind: fc.constantFrom<Edit["kind"]>("append", "replace", "move", "query"),
    first: fc.boolean(),
    text: fc.constantFrom("a", "aaa", "aaaaa", "k", "KK", "İk", ".*", "\uD801", "\uDC28", "𐐨"),
  }), { minLength: 4, maxLength: 25, size: "max" }), replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("treats an unreported replacement between two certified appends as a new leaf", async () => {
  const host = document.createElement("p");
  const stable = document.createTextNode("aba");
  const changing = document.createTextNode("aba");
  host.append(stable, changing);
  const overlay = new Set<Range>();
  const search = new MountedTranscriptSearch(host, "aba", overlay, () => "", () => {});
  try {
    const retained = search.range("", 0);
    appendRenderedText(changing, "aba");
    changing.data = "earlier edit ab";
    appendRenderedText(changing, "a");
    await Promise.resolve();
    expect(search.count("")).toBe(2);
    expect(search.range("", 0)).toBe(retained);
    expect(search.range("", 1)?.startOffset).toBe("earlier edit ".length);
    expect(Array.from(overlay, range => range.toString())).toEqual(["aba", "aba"]);
  } finally {
    search.disconnect();
  }
});

it("paints a newly mounted text node once when its writer appends during the same commit", async () => {
  const host = document.createElement("p");
  const overlay = new Set<Range>();
  const add = vi.spyOn(overlay, "add");
  const search = new MountedTranscriptSearch(host, "aba", overlay, () => "", () => {});
  try {
    const node = host.appendChild(document.createTextNode("ab"));
    appendRenderedText(node, "a");
    await Promise.resolve();
    expect(add).toHaveBeenCalledTimes(1);
    expect(search.range("", 0)?.toString()).toBe("aba");
  } finally {
    search.disconnect();
  }
});

it("keeps the selected occurrence in order when later matching text is reparented", async () => {
  const host = document.createElement("p");
  host.append("match", document.createElement("br"), "selected match");
  const search = new MountedTranscriptSearch(host, "match", new Set(), () => "", () => {});
  const selected = search.range("", 1)!;
  const compare = vi.spyOn(Node.prototype, "compareDocumentPosition");
  try {
    for (let i = 1; i <= 8; i++) {
      const text = host.appendChild(document.createTextNode("match"));
      await Promise.resolve();
      expect(search.range("", 1)).toBe(selected);
      host.appendChild(document.createElement("strong")).append(text);
      await Promise.resolve();
      expect(search.count("")).toBe(i + 2);
      expect(search.range("", 1)).toBe(selected);
      expect(compare.mock.calls.length).toBeLessThanOrEqual(2 * i);
    }
    host.firstChild!.remove();
    await Promise.resolve();
    expect(search.range("", 0)).toBe(selected);
    expect(search.range("", 1)?.startContainer.parentElement?.tagName).toBe("STRONG");
  } finally {
    compare.mockRestore();
    search.disconnect();
  }
});
