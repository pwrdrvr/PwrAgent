import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { appendAssistantText, assistantTextStream } from "../../../lib/assistant-text-stream";
import { visualizationCopyText, visualizationLines } from "../visualization-reference";

const path = "/work/result.html";
const native = `\ue200visualize\ue202${JSON.stringify({ path })}\ue201`;
const portable = `::visualize${JSON.stringify({ path })}`;
const parse = (text: string, streaming = false) => [...visualizationLines(text, text.split("\n"), streaming)];

describe("visualization line grammar", () => {
  it("matches a cold parse across chunk boundaries, replay and forks", () => {
    const base = { id: "reply", type: "message", role: "assistant" } as const;
    fc.assert(fc.property(
      fc.array(fc.constantFrom(native, portable, "text", "~~~", "\n", "\n\n", "\r\n", "`", ":", "::visualize{"),
        { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 1, max: 32 }),
      (parts, width) => {
        const body = parts.join("\n");
        let live = appendAssistantText(base, undefined, "Start\n\n");
        const first = live;
        for (let i = 0; i < body.length; i += width) {
          live = appendAssistantText(base, live, body.slice(i, i + width));
          const { text } = live;
          expect([...visualizationLines(text, text.split("\n"), true, assistantTextStream(live))]).toEqual(parse(text, true));
        }
        const fork = appendAssistantText(base, first, portable);
        expect([...visualizationLines(fork.text, fork.text.split("\n"), true, assistantTextStream(fork))])
          .toEqual(parse(fork.text, true));
      },
    ), { numRuns: 5 });
  });

  it("rechecks Markdown delimiters that change an earlier chart line", () => {
    const base = { id: "reply", type: "message", role: "assistant" } as const;
    for (const chunks of [
      [portable + "\n", "Next", "\n=", "==", " text"],
      [portable + "\n---", " and more"],
      ["`code\n" + native + "\n", "end", "`"],
    ]) {
      let live = appendAssistantText(base, undefined, "");
      for (const chunk of chunks) {
        live = appendAssistantText(base, live, chunk);
        const { text } = live;
        expect([...visualizationLines(text, text.split("\n"), true, assistantTextStream(live))]).toEqual(parse(text, true));
      }
    }
  });

  it("copies a Markdown link where the chart appeared, leaving examples intact", () => {
    expect(visualizationCopyText(`Before\n${native}\nAfter`)).toBe("Before\n[result.html](</work/result.html>)\nAfter");
    expect(visualizationCopyText("~~~\n" + portable + "\n~~~")).toBe("~~~\n" + portable + "\n~~~");
  });

  it("reserves every proper streaming prefix without admitting a read until the closing token", () => {
    for (const line of [native, portable]) {
      for (let i = 1; i < line.length; i += 1) {
        expect(parse("Before\n" + line.slice(0, i), true)).toEqual([[1, { kind: "pending" }]]);
      }
      expect(parse(line, true)).toEqual(parse(line));
      expect(parse(line)).toEqual([[0, { kind: "file", path, title: "result.html", wide: false }]]);
    }
  });

  it("matches only whole top-level prose lines, outside literal examples", () => {
    for (const line of [native, portable]) {
      for (const text of [
        "    " + line, "> " + line, "- " + line, "Here " + line, "`" + line + "`",
        "```text\n" + line + "\n```", "~~~\n" + line + "\n~~~", "`code\n" + line + "\nmore`",
        "<pre>\n" + line + "\n</pre>",
      ]) expect(parse(text)).toEqual([]);
      expect(parse("Before\n  " + line + "\r\nAfter")[0]?.[0]).toBe(1);
    }
  });

  it("preserves the owner's path and escaped JSON and rejects non-files", () => {
    const windows = "C:\\repo\\my chart.html";
    const ref = "::visualize" + JSON.stringify({ path: windows, title: "A \"quoted\" #15", mode: "wide" });
    expect(parse(ref)).toEqual([[0, { kind: "file", path: windows, title: 'A "quoted" #15', wide: true }]]);
    for (const bad of ["relative.html", "https://site/a.html", "/a/../b.html", "/tmp/foo.js", "//host/foo.html", null]) {
      expect(parse("::visualize" + JSON.stringify({ path: bad }))).toEqual([[0, { kind: "invalid" }]]);
    }
    expect(parse(native.slice(0, -1))).toEqual([[0, { kind: "invalid" }]]);
  });
});
