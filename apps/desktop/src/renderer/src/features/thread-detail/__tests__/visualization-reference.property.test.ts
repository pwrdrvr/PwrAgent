import { describe, expect, it } from "vitest";
import { visualizationCopyText, visualizationLines } from "../visualization-reference";

const path = "/work/result.html";
const native = `\ue200visualize\ue202${JSON.stringify({ path })}\ue201`;
const portable = `::visualize${JSON.stringify({ path })}`;
const parse = (text: string, streaming = false) => [...visualizationLines(text, text.split("\n"), streaming)];

describe("visualization line grammar", () => {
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

  it("preserves the owner's path and escaped JSON, rejects non-files and bounds frame count", () => {
    const windows = "C:\\repo\\my chart.html";
    const ref = "::visualize" + JSON.stringify({ path: windows, title: "A \"quoted\" #15", mode: "wide" });
    expect(parse(ref)).toEqual([[0, { kind: "file", path: windows, title: 'A "quoted" #15', wide: true }]]);
    for (const bad of ["relative.html", "https://site/a.html", "/a/../b.html", "/tmp/foo.js", "//host/foo.html", null]) {
      expect(parse("::visualize" + JSON.stringify({ path: bad }))).toEqual([[0, { kind: "invalid" }]]);
    }
    expect(parse(native.slice(0, -1))).toEqual([[0, { kind: "invalid" }]]);
    expect(parse(Array(5).fill(native).join("\n")).at(-1)).toEqual([4, { kind: "limit" }]);
  });
});
