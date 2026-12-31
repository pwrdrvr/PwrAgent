import { describe, expect, it } from "vitest";
import { codexAssistantMarkdown, renderCodexFileCitations } from "../codex-file-citations";

const cite = (path: string, rest = "") => `:codex-file-citation{path="${path}"${rest}}`;

describe("renderCodexFileCitations", () => {
  it("links the output file Codex reported", () => {
    expect(renderCodexFileCitations(
      `I also made a summary.\n\n${cite("/work/output/pdf/playtest.pdf", " purpose=\"output\"")}`,
    )).toBe("I also made a summary.\n\n[playtest.pdf](</work/output/pdf/playtest.pdf>)");
  });

  it.each([
    ["spaces", cite("/work/Q1 plan.pdf"), "[Q1 plan.pdf](</work/Q1 plan.pdf>)"],
    ["literal URL characters", cite("/w/50% #1?.md"), "[50% #1?.md](</w/50%25 %231%3F.md>)"],
    ["Windows separators", cite("C:\\out\\a.pdf"), "[a.pdf](<C:%5Cout%5Ca.pdf>)"],
    ["a trailing separator", cite("C:\\out\\"), "[out](<C:%5Cout%5C>)"],
    ["an encoded file URL", cite("file:///w/a%20b.md"), "[a b.md](<file:///w/a%20b.md>)"],
    ["a relative path", cite("src/app.rs"), "[app.rs](<src/app.rs>)"],
    ["a line", cite("/w/a.rs", " line_range_start=\"12\""), "[a.rs:12](</w/a.rs#L12>)"],
    ["lines", cite("/w/a.rs", " line_range_start=12 line_range_end=20"), "[a.rs:12-20](</w/a.rs#L12-L20>)"],
    ["an invalid line", cite("/w/a.rs", " line_range_start=\"0\""), "[a.rs](</w/a.rs>)"],
    ["Markdown in the name", cite("/w/__init__[*].py"), "[\\_\\_init\\_\\_\\[\\*\\].py](</w/__init__[*].py>)"],
    ["other quoting", ":codex-file-citation{artifact_kind=pdf path = '/w/a.pdf'}", "[a.pdf](</w/a.pdf>)"],
    ["an escaped quote", cite("/w/a\\\"b.md"), "[a\"b.md](</w/a\"b.md>)"],
    ["a doubled marker", `:${cite("/w/a.md")}`, "[a.md](</w/a.md>)"],
    [
      "a web document",
      cite("https://docs.example.com/d/x/edit?tab=Q1%20Plan&copy;=1#gid=1"),
      "[docs.example.com/d/x/edit](<https://docs.example.com/d/x/edit?tab=Q1%20Plan\\&copy;=1#gid=1>)",
    ],
  ])("handles %s", (_name, text, expected) => {
    expect(renderCodexFileCitations(text)).toBe(expected);
  });

  it("keeps surrounding text and never turns a link into an image", () => {
    expect(renderCodexFileCitations(`- Done!${cite("/w/a.md")}, then ${cite("/w/b.md")}.`))
      .toBe("- Done\\![a.md](</w/a.md>), then [b.md](</w/b.md>).");
  });

  it.each([
    ["no path", ":codex-file-citation{purpose=\"output\"}"],
    ["a blank path", cite(" ")],
    ["a duplicate path", ":codex-file-citation{path=a path=b}"],
    ["a broken line", ":codex-file-citation{path=\"/w/a\nb.md\"}"],
    ["a label", ":codex-file-citation[x]{path=a}"],
    ["another directive", ":codex-file-citations{path=a} :codex-other{path=a}"],
    ["prose that ends in a colon", "Files: a:c"],
  ])("leaves %s as written", (_name, text) => {
    expect(renderCodexFileCitations(text)).toBe(text);
  });

  it("shows only the file name in chat apps", () => {
    const text = `See ${cite("/Users/someone/work/a`b_c.pdf")} and ${cite("/w/x.rs", " line_range_start=3")}.`;
    expect(renderCodexFileCitations(text, "name")).toBe("See `` a`b_c.pdf `` and `x.rs:3`.");
  });

  it("removes git directives in the same pass", () => {
    expect(codexAssistantMarkdown(`${cite("/w/a.md")}\n\n::git-push{cwd="/w"}`)).toBe("[a.md](</w/a.md>)");
  });

  it("stays linear on repeated unfinished directives", () => {
    const text = ":codex-file-citation{path=\"".repeat(4_000);
    const started = performance.now();
    renderCodexFileCitations(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
