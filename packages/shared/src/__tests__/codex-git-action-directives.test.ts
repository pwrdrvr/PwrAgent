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

/** Text with nothing cut off reads the same while it streams and once it is complete. */
function stripped(text: string): string {
  const complete = stripCodexGitActionDirectives(text, true);
  expect(stripCodexGitActionDirectives(text, false)).toBe(complete);
  return complete;
}

describe("stripCodexGitActionDirectives", () => {
  it("removes every Codex Desktop git action directive", () => {
    expect(stripped(`Finished the work.

::git-stage{cwd="/workspace"}
::git-commit{cwd="/workspace"}
::git-create-branch{cwd="/workspace" branch="agent/fix"}
::git-push{cwd="/workspace" branch="agent/fix"}
::git-create-pr{cwd="/workspace" branch="agent/fix" url="https://github.com/acme/repo/pull/1" isDraft=true}`))
      .toBe("Finished the work.");
  });

  it("removes directives between visible paragraphs without leaving extra whitespace", () => {
    expect(stripped(`Before.

::git-commit{cwd="/workspace"}

After.`)).toBe(`Before.

After.`);
  });

  it("hides an incomplete trailing directive only during streaming", () => {
    const text = `Finished.

::git-push{cwd="/work`;
    expect(stripCodexGitActionDirectives(text, false)).toBe("Finished.");
    expect(stripCodexGitActionDirectives(text, true)).toBe(text);
  });

  it("preserves directive examples inside fenced and indented code", () => {
    const markdown = `These are literal examples:

\`\`\`text
::git-stage{cwd="/workspace"}
\`\`\`

    ::git-commit{cwd="/workspace"}`;

    expect(stripped(markdown)).toBe(markdown);
  });

  it("does not close a fenced block when the fence run has an info suffix", () => {
    const markdown = `\`\`\`text
\`\`\`js
::git-stage{cwd="/workspace"}
\`\`\``;

    expect(stripped(markdown)).toBe(markdown);
  });

  it("leaves unrelated double-colon syntax untouched", () => {
    const text = "Rust uses `std::io`, and ::custom{value=1} is ordinary text.";
    expect(stripped(text)).toBe(text);
  });
});
