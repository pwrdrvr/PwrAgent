import { describe, expect, it } from "vitest";
import { assistantTextWithoutVisualizations, stripCodexGitActionDirectives } from "../codex-git-action-directives";

it("keeps paths off text-only surfaces throughout streaming, preserving fenced examples", () => {
  for (const prefix of ["\ue200visualize\ue202", "::visualize"]) {
    const line = prefix + '{"path":"/work/chart.html"}' + (prefix.startsWith(":") ? "" : "\ue201");
    for (let end = 1; end <= line.length; end += 1) {
      expect(assistantTextWithoutVisualizations(line.slice(0, end))).not.toContain("/work");
    }
    const span = "```code```\n\n";
    expect(assistantTextWithoutVisualizations(span + line)).toBe(span + assistantTextWithoutVisualizations(line));
    const example = "~~~\n" + line + "\n~~~";
    expect(assistantTextWithoutVisualizations(example)).toBe(example);
    expect(assistantTextWithoutVisualizations(line)).toContain("Interactive visualization");
  }
});

describe("stripCodexGitActionDirectives", () => {
  it("removes every Codex Desktop git action directive", () => {
    expect(stripCodexGitActionDirectives(`Finished the work.

::git-stage{cwd="/workspace"}
::git-commit{cwd="/workspace"}
::git-create-branch{cwd="/workspace" branch="agent/fix"}
::git-push{cwd="/workspace" branch="agent/fix"}
::git-create-pr{cwd="/workspace" branch="agent/fix" url="https://github.com/acme/repo/pull/1" isDraft=true}`))
      .toBe("Finished the work.");
  });

  it("removes directives between visible paragraphs without leaving extra whitespace", () => {
    expect(stripCodexGitActionDirectives(`Before.

::git-commit{cwd="/workspace"}

After.`)).toBe(`Before.

After.`);
  });

  it("hides an incomplete trailing directive during streaming", () => {
    expect(stripCodexGitActionDirectives(`Finished.

::git-push{cwd="/work`)).toBe("Finished.");
  });

  it("preserves directive examples inside fenced and indented code", () => {
    const markdown = `These are literal examples:

\`\`\`text
::git-stage{cwd="/workspace"}
\`\`\`

    ::git-commit{cwd="/workspace"}`;

    expect(stripCodexGitActionDirectives(markdown)).toBe(markdown);
  });

  it("does not close a fenced block when the fence run has an info suffix", () => {
    const markdown = `\`\`\`text
\`\`\`js
::git-stage{cwd="/workspace"}
\`\`\``;

    expect(stripCodexGitActionDirectives(markdown)).toBe(markdown);
  });

  it("leaves unrelated double-colon syntax untouched", () => {
    const text = "Rust uses `std::io`, and ::custom{value=1} is ordinary text.";
    expect(stripCodexGitActionDirectives(text)).toBe(text);
  });
});
