import { describe, expect, it } from "vitest";
import {
  codexAssistantMarkdown, renderCodexInlineDirectives, type CodexFileCitationStyle,
} from "../codex-inline-directives";

/** Text with nothing cut off reads the same while it streams and once it is complete. */
function rendered(text: string, citations?: CodexFileCitationStyle): string {
  const complete = renderCodexInlineDirectives(text, { complete: true, citations });
  expect(renderCodexInlineDirectives(text, { complete: false, citations })).toBe(complete);
  return complete;
}

const cite = (path: string, rest = "") => `:codex-file-citation{path="${path}"${rest}}`;

describe("renderCodexInlineDirectives", () => {
  it("links the output file Codex reported", () => {
    expect(rendered(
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
    expect(rendered(text)).toBe(expected);
  });

  it("keeps surrounding text and never turns a link into an image", () => {
    expect(rendered(`- Done!${cite("/w/a.md")}, then ${cite("/w/b.md")}.`))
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
    expect(rendered(text)).toBe(text);
  });

  it("shows only the file name in chat apps", () => {
    const text = `See ${cite("/Users/someone/work/a`b_c.pdf")} and ${cite("/w/x.rs", " line_range_start=3")}.`;
    expect(rendered(text, "name")).toBe("See `` a`b_c.pdf `` and `x.rs:3`.");
  });

  it("removes git directives in the same pass", () => {
    expect(codexAssistantMarkdown(`${cite("/w/a.md")}\n\n::git-push{cwd="/w"}`, { complete: true })).toBe("[a.md](</w/a.md>)");
  });
});

describe("follow-ups", () => {
  const suggest = (label: string, rest = "prompt=\"secret\"") => `:codex-followup[${label}]{${rest}}`;

  it.each([
    ["styled text", `- ${suggest("Add **revenue charts**")}`, "- Add **revenue charts**"],
    ["nested brackets", suggest("Inspect [nested [labels]]"), "Inspect [nested [labels]]"],
    ["escaped brackets", suggest("Inspect \\] and \\[ it"), "Inspect \\] and \\[ it"],
    ["a bracket in code", suggest("Inspect ``items[`key`]]``"), "Inspect ``items[`key`]]``"],
    ["a bracket and brace in code", suggest("Fix `a]{b`"), "Fix `a]{b`"],
    ["an escaped space", `${suggest("Open C:\\ ")}*now*`, "Open C:\\ *now*"],
    ["a lone backtick", `${suggest("Type a ` character")} or \`x\``, "Type a \\` character or `x`"],
    ["a backtick pair across the prompt", suggest("Type `", "prompt=\"Use `x`\""), "Type \\`"],
    ["a quoted prompt", suggest("Go", "prompt=\"Say \\\"hi}\\\" now\""), "Go"],
    ["a prompt ending in a backslash", `${suggest("List", "prompt=\"C:\\\"")}\n`, "List\n"],
    ["a prompt that quotes a directive", suggest("Go", "prompt=\"Use :codex-file-citation{path=\\\"/w/a\\\"}\""), "Go"],
    ["no prompt", suggest("Go", ""), "Go"],
    ["an indented label", suggest("    Go "), "Go"],
    ["a heading", suggest("# Go"), "\\# Go"],
    ["a numbered list", `> ${suggest("1. Go")}`, "> 1\\. Go"],
    ["a heading that ends in #", `# ${suggest("Learn C #")}`, "# Learn C \\#"],
    ["an email", suggest("<a@b.co>"), "<a@b.co>"],
    ["a table cell", `| ${suggest("x | `y|z`")} | c |`, "| x \\| `y\\|z` | c |"],
    [
      "a neighbor after a lone backtick",
      `${suggest("Type a ` char")} or ${suggest("Format `Sheet1`")}`,
      "Type a \\` char or Format `Sheet1`",
    ],
    [
      "a neighbor after a prompt with a lone backtick",
      `${suggest("One", "prompt=\"use `\"")} or ${suggest("Two", "prompt=\"use `\"")}`,
      "One or Two",
    ],
    ["neighbors", `${suggest("One")}, ${suggest("Two")} ${cite("/w/a.md")}`, "One, Two [a.md](</w/a.md>)"],
  ])("shows the label of %s", (_name, text, expected) => {
    expect(rendered(text)).toBe(expected);
    expect(codexAssistantMarkdown(text.replace(cite("/w/a.md"), "."), { complete: true, citations: "name" }))
      .toBe(expected.replace("[a.md](</w/a.md>)", "."));
  });

  it.each([
    ["an escaped quote", ":codex-followup[Go]{prompt=\"Type \\\"}", "Go"],
    ["a bracket in unfinished code", ":codex-followup[Inspect `items] x", undefined],
    ["an unbalanced bracket", ":codex-followup[fix [x]{prompt=\"a\"} and then read the last paragraph", undefined],
    ["a name", ":codex-foll", undefined],
    ["a citation", ":codex-file-citation{path=\"/w/a", undefined],
  ])("hides a directive cut off after %s only while it can still finish", (_name, text, label) => {
    expect(renderCodexInlineDirectives(`Next: ${text}`, { complete: false })).toBe("Next: ");
    expect(renderCodexInlineDirectives(`Next: ${text}`, { complete: true })).toBe(`Next: ${label ?? text}`);
  });

  it("keeps an unfinished git directive in a complete message", () => {
    expect(codexAssistantMarkdown("Done.\n::git-push{cwd=", { complete: false })).toBe("Done.");
    expect(codexAssistantMarkdown("Done.\n::git-push{cwd=", { complete: true })).toBe("Done.\n::git-push{cwd=");
  });

  it("keeps an unfinished citation in a finished label", () => {
    expect(rendered(suggest("Cite :codex-file-citation{path="))).toBe("Cite :codex-file-citation{path=");
  });

  it("reads a prompt, a label and a path of any length", () => {
    const long = "word ".repeat(10_000).trim();
    expect(rendered(suggest("Go", `prompt="${long}"`))).toBe("Go");
    expect(rendered(suggest(long))).toBe(long);
    expect(rendered(cite(`/w/${long}/a.md`))).toBe(`[a.md](</w/${long}/a.md>)`);
    expect(renderCodexInlineDirectives(`:codex-followup[Go]{prompt="${long}`, { complete: false })).toBe("");
  });

  it("reads every one of many follow-ups on a line", () => {
    const label = "Use `a`, `b`, `c`, `d`, `e` and `f`";
    const line = Array<string>(500).fill(suggest(label, "prompt=\"C:\\\"")).join(" ");
    expect(rendered(`${line}\n`)).toBe(`${Array<string>(500).fill(label).join(" ")}\n`);
  });

  it("renders a file cited in a label, and keeps its path out of chat apps", () => {
    const text = suggest(`Open ${cite("/Users/me/a.pdf")}`);
    expect(rendered(text)).toBe("Open [a.pdf](</Users/me/a.pdf>)");
    expect(rendered(text, "name")).toBe("Open `a.pdf`");
  });

  it.each([
    ["a blank label", suggest(" ")],
    ["no label", ":codex-followup{prompt=\"x\"}"],
    ["no attributes", ":codex-followup[x] continues"],
    ["a duplicate prompt", suggest("x", "prompt=a prompt=b")],
    ["a broken label", ":codex-followup[x\ny]{prompt=a}"],
    ["a doubled marker", `:${suggest("x")}`],
    ["another name", ":codex-followups[x]{prompt=a}"],
  ])("leaves %s as written", (_name, text) => {
    expect(rendered(text)).toBe(text);
  });

  it.each([
    ["citations", ":codex-file-citation{path=\"".repeat(8_000)],
    ["labels", ":codex-followup[".repeat(8_000)],
    ["nested labels", ":codex-followup[a] ".repeat(8_000)],
    ["finished follow-ups", ":codex-followup[a `b`]{prompt=\"x\"} ".repeat(40_000)],
    ["code", `${":codex-followup[` ``".repeat(4_000)}\n`.repeat(4)],
    ["code before a distant line", ":codex-followup[`a] b\n\n".repeat(5_000) + "x".repeat(500_000)],
    ["prompts", ":codex-followup[a]{prompt=\"".repeat(8_000)],
    ["escaped prompts", ":codex-followup[a]{prompt=\"\\\" ".repeat(8_000)],
    ["keys", ":codex-followup[a]{b ".repeat(8_000)],
    ["spaces in a label", `:codex-followup[a${" ".repeat(200_000)}b]{}`],
    ["slashes in a path", cite(`/w${"/".repeat(200_000)}b`)],
  ])("stays linear on repeated %s", (_name, text) => {
    for (const complete of [false, true]) {
      const started = performance.now();
      renderCodexInlineDirectives(text, { complete });
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});
