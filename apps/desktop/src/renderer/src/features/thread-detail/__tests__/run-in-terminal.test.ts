import { describe, expect, it } from "vitest";
import {
  extractRunnableShellCommand,
  formatCommandForTerminalWrite,
  formatTerminalSnippetForComposer,
  isRunnableShellLanguage,
  readTerminalBufferTail,
  sanitizeCommandForTerminalInput,
  sanitizeTerminalSnippetText,
  stripUnsafeTerminalControls,
  TERMINAL_COMPOSER_SNIPPET_MAX_CHARS,
} from "../run-in-terminal";

describe("run-in-terminal helpers", () => {
  it("recognizes runnable shell languages and rejects non-shell code blocks", () => {
    for (const lang of ["bash", "sh", "zsh", "shell", "language-bash", "language-pwsh", "console", "shellsession", "fish", "cmd"]) {
      expect(isRunnableShellLanguage(lang)).toBe(true);
    }
    for (const lang of [undefined, "", "typescript", "language-ts", "json", "python", "markdown", "diff"]) {
      expect(isRunnableShellLanguage(lang)).toBe(false);
    }
  });

  it("extracts runnable commands and strips shell prompts cleanly", () => {
    expect(extractRunnableShellCommand("   \n\n  ", "bash")).toBeUndefined();
    expect(extractRunnableShellCommand("pnpm test\n", "bash")).toBe("pnpm test");
    expect(extractRunnableShellCommand("$ git status\n$ git diff\n", "bash")).toBe("git status\ngit diff");
    expect(
      extractRunnableShellCommand("$ pnpm test\nPASS 3 tests\n$ pnpm lint\n", "console"),
    ).toBe("pnpm test\npnpm lint");
  });

  it("wraps commands with bracketed paste when supported and neutralizes escape injection", () => {
    // Attempted bracketed-paste breakout + OSC title spoof + C0 control bytes.
    const malicious = "echo hi\x1b[201~\x1b]0;pwn\x07\x00; rm -rf /\nwhoami";
    const sanitized = sanitizeCommandForTerminalInput(malicious);
    expect(sanitized).not.toContain("\x1b");
    expect(sanitized).not.toContain("\x00");
    expect(sanitized).not.toContain("\x07");

    const bracketed = formatCommandForTerminalWrite(malicious, { bracketedPaste: true });
    expect(bracketed?.startsWith("\x1b[200~")).toBe(true);
    expect(bracketed?.endsWith("\x1b[201~\r")).toBe(true);
    // Ensure the inner payload contains zero bracketed-paste end sequences or raw ESC.
    const inner = bracketed!.slice("\x1b[200~".length, -"\x1b[201~\r".length);
    expect(inner).not.toContain("\x1b");

    // Non-bracketed multiline falls back to \r line separators.
    const plainMulti = formatCommandForTerminalWrite("echo a\necho b", { bracketedPaste: false });
    expect(plainMulti).toBe("echo a\recho b\r");
  });

  it("sanitizes and bounds terminal snippets for opt-in composer attachment with safe fences", () => {
    const raw = "\x1b[31mFAIL\x1b[0m ```ts\nconsole.log(1)\n```\x07";
    const formatted = formatTerminalSnippetForComposer(raw, {
      label: "zsh`bad\nname",
      selection: true,
    });
    expect(formatted).toBeDefined();
    expect(formatted).toContain("Terminal selection (`zshbadname`):");
    expect(formatted).toContain("````text\n");
    expect(formatted).toContain("FAIL ```ts\nconsole.log(1)\n```");
    expect(formatted).not.toContain("\x1b");
    expect(formatted).not.toContain("\x07");

    // Oversized output truncates to tail without splitting a surrogate pair.
    const emojiTail = `${"x".repeat(TERMINAL_COMPOSER_SNIPPET_MAX_CHARS)}🚀end`;
    const bounded = sanitizeTerminalSnippetText(emojiTail);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(TERMINAL_COMPOSER_SNIPPET_MAX_CHARS);
    expect(/^[\uDC00-\uDFFF]/.test(bounded.text)).toBe(false);
    expect(bounded.text.endsWith("🚀end")).toBe(true);

    // Control stripping leaves tabs and newlines intact.
    expect(stripUnsafeTerminalControls("a\tb\nc\x00\x1b[32md\x1b[0m")).toBe("a\tb\ncd");
  });

  it("reads terminal scrollback tails backwards in O(min(scrollback, maxLines)) getLine calls and reassembles wrapped lines", () => {
    const totalRows = 4_000;
    const trailingBlanks = 5;
    let getLineCalls = 0;
    const buffer = {
      length: totalRows + trailingBlanks,
      getLine: (index: number) => {
        getLineCalls += 1;
        if (index >= totalRows) {
          return { isWrapped: false, translateToString: () => "" };
        }
        // Row 3999 is a wrapped continuation of row 3998.
        if (index === totalRows - 1) {
          return { isWrapped: true, translateToString: () => "-wrapped-part" };
        }
        return { isWrapped: false, translateToString: () => `line-${index}` };
      },
    };

    const tail = readTerminalBufferTail(buffer, 120);
    const lines = tail.split("\n");
    expect(lines).toHaveLength(120);
    expect(lines.at(-1)).toBe("line-3998-wrapped-part");
    expect(lines[0]).toBe("line-3879");
    // Must not scan all 4,005 scrollback rows: only trailing blanks + 120 logical lines (+ 1 wrapped row).
    expect(getLineCalls).toBeLessThanOrEqual(135);
  });

  it("preserves trailing spaces on preceding physical rows of a soft-wrapped logical line", () => {
    const rows = [
      { isWrapped: false, raw: "git commit -m " },
      { isWrapped: true, raw: "\"fix\"      " },
    ];
    const buffer = {
      length: rows.length,
      getLine: (index: number) => {
        const row = rows[index]!;
        return {
          isWrapped: row.isWrapped,
          translateToString: (trimRight?: boolean) => (trimRight ? row.raw.trimEnd() : row.raw),
        };
      },
    };

    expect(readTerminalBufferTail(buffer, 10)).toBe("git commit -m \"fix\"");
  });
});
