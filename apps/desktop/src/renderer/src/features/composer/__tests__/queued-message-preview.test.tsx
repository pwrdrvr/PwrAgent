// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  formatQueuedMessagePreviewPlainText,
  parseQueuedMessagePreview,
} from "../queued-message-preview";
import { QueuedMessagePreview } from "../QueuedMessageInspector";

describe("queued-message-preview", () => {
  it("renders skills and project/file refs as inline chips without raw paths", () => {
    const text =
      "[$model-based-bug-hunt](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/model-based-bug-hunt/SKILL.md) / [$pwragent-scaling-audit](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/pwragent-scaling-audit/SKILL.md) in [@PwrAgnt](~/src/PwrAgnt)";

    const { container } = render(<QueuedMessagePreview text={text} />);
    const skillChips = container.querySelectorAll(".queued-preview__chip--skill");
    const refChips = container.querySelectorAll(".queued-preview__chip--ref");

    expect(Array.from(skillChips).map((el) => el.textContent)).toEqual([
      "$model-based-bug-hunt",
      "$pwragent-scaling-audit",
    ]);
    expect(Array.from(refChips).map((el) => el.textContent)).toEqual([
      "@PwrAgnt",
    ]);
    expect(container.textContent).not.toContain("/Users/huntharo");
    expect(container.textContent).not.toContain("SKILL.md");
    expect(container.textContent).not.toContain("~/src/PwrAgnt");
  });

  it("renders inline code and fenced code blocks without raw backticks", () => {
    const text = [
      "Check `parseQueuedMessagePreview()` against:",
      "```ts",
      "const x = 1;",
      "const y = 2;",
      "```",
    ].join("\n");

    const { container } = render(<QueuedMessagePreview text={text} />);
    const inlineCode = container.querySelector(
      ".queued-preview__code:not(.queued-preview__code--block)",
    );
    const blockCode = container.querySelector(".queued-preview__code--block");

    expect(inlineCode?.textContent).toBe("parseQueuedMessagePreview()");
    expect(blockCode?.querySelector(".queued-preview__code-lang")?.textContent).toBe("ts");
    expect(blockCode?.textContent).toContain("const x = 1;");
    expect(blockCode?.textContent).toContain("\u2026");
    expect(container.textContent).not.toContain("```");
    expect(container.textContent).not.toContain("`");
  });

  it("renders quote blocks cleanly and preserves nested chips and inline code", () => {
    const text = [
      "> Run [$release](/Users/me/skills/release/SKILL.md) on `main`",
      "> in [@PwrAgnt](~/src/PwrAgnt)",
      "",
      "after CI passes",
    ].join("\n");

    const { container } = render(<QueuedMessagePreview text={text} />);
    const quote = container.querySelector(".queued-preview__quote");

    expect(quote).not.toBeNull();
    expect(quote?.querySelector(".queued-preview__chip--skill")?.textContent).toBe("$release");
    expect(quote?.querySelector(".queued-preview__code")?.textContent).toBe("main");
    expect(quote?.querySelector(".queued-preview__chip--ref")?.textContent).toBe("@PwrAgnt");
    expect(container.textContent).not.toContain(">");
    expect(container.textContent).toContain("after CI passes");
  });

  it("renders instance refs, PR refs, regular links, and truncated legacy mention links cleanly", () => {
    const text =
      "Ask [@mac-mini](pwragent://instance/inst-1) about [#42](https://github.com/pwrdrvr/PwrAgnt/pull/42) and [the docs](https://example.com/docs)";
    const { container } = render(<QueuedMessagePreview text={text} />);

    const refs = Array.from(
      container.querySelectorAll(".queued-preview__chip--ref"),
    ).map((el) => el.textContent);
    expect(refs).toEqual(["@mac-mini", "#42"]);
    expect(container.textContent).toContain("the docs");
    expect(container.textContent).not.toContain("https://example.com");
    expect(container.textContent).not.toContain("pwragent://instance");

    const legacyTruncated =
      "[$model-based-bug-hunt](/Users/huntharo/.pwragent/worktrees/mx26bh0z/PwrAgnt/.agents/skills/model-based-bug-hunt/SKILL.md) / [$pwragent-scaling-audit](/Users/huntharo/.pwragent/work\u2026";
    const legacyRendered = render(<QueuedMessagePreview text={legacyTruncated} />);
    const legacySkills = Array.from(
      legacyRendered.container.querySelectorAll(".queued-preview__chip--skill"),
    ).map((el) => el.textContent);
    expect(legacySkills).toEqual([
      "$model-based-bug-hunt",
      "$pwragent-scaling-audit",
    ]);
    expect(legacyRendered.container.textContent).not.toContain("/Users/huntharo");
  });

  it("produces clean single-line plain text for accessible labels", () => {
    const text = [
      "> Quoted line",
      "",
      "Run [$model-based-bug-hunt](/Users/me/SKILL.md) in [@PwrAgnt](~/PwrAgnt) with `pnpm test`",
    ].join("\n");

    const plain = formatQueuedMessagePreviewPlainText(text);
    expect(plain).toBe("Quoted line Run $model-based-bug-hunt in @PwrAgnt with pnpm test");
  });

  it("handles legacy truncated mention links whose paths contain underscores or asterisks", () => {
    const legacyWithEmphasisChars =
      "[$model-based-bug-hunt](/Users/me/my_work_tree/*skills*/model_based\u2026";
    const { container } = render(<QueuedMessagePreview text={legacyWithEmphasisChars} />);
    expect(
      container.querySelector(".queued-preview__chip--skill")?.textContent,
    ).toBe("$model-based-bug-hunt");
    expect(container.textContent).not.toContain("/Users/me");
    expect(container.textContent).not.toContain("my_work_tree");
  });

  it("keeps truncated mention-like syntax literal inside an unclosed fenced code block", () => {
    const fenced = "```md\n[$not-a-skill](/Users/me/path\u2026";
    const { container } = render(<QueuedMessagePreview text={fenced} />);
    expect(container.querySelector(".queued-preview__chip--skill")).toBeNull();
    expect(container.querySelector(".queued-preview__code--block")?.textContent).toContain(
      "[$not-a-skill]",
    );
  });

  it("bounds work on huge local queued messages before Markdown parsing", () => {
    const huge = [
      "```ts",
      "const head = 1;",
      "const body = 2;\n".repeat(10_000),
      "```",
      "",
      "TRAILING_MARKER_SHOULD_NOT_BE_PARSED",
    ].join("\n");
    const nodes = parseQueuedMessagePreview(huge);
    const plain = formatQueuedMessagePreviewPlainText(huge);
    expect(nodes).toEqual([
      { type: "codeBlock", lang: "ts", preview: "const head = 1;", multiline: true },
    ]);
    expect(plain).not.toContain("TRAILING_MARKER_SHOULD_NOT_BE_PARSED");
  });
});
