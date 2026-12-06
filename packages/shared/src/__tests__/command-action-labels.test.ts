import { describe, expect, it } from "vitest";
import {
  commandTitleMatchesInvocation,
  formatCommandLabel,
  formatSearchCommandActionLabel,
  unwrapAutomaticTokenMiserCommand,
  unwrapCommandText,
} from "../command-action-labels";

describe("formatSearchCommandActionLabel", () => {
  it("prefers the search query over its root path", () => {
    expect(
      formatSearchCommandActionLabel({
        query: "grok",
        path: ".",
      }),
    ).toBe('Searched "grok"');
  });

  it("keeps slashes in search queries", () => {
    expect(
      formatSearchCommandActionLabel({
        query: "src/main.rs",
        path: ".",
      }),
    ).toBe('Searched "src/main.rs"');
  });

  it("falls back to a meaningful path basename", () => {
    expect(
      formatSearchCommandActionLabel({
        query: null,
        path: "apps/desktop/src",
      }),
    ).toBe("Searched src");
  });

  it("omits unhelpful root-only paths", () => {
    expect(formatSearchCommandActionLabel({ query: null, path: "." })).toBe(
      "Searched",
    );
    expect(formatSearchCommandActionLabel({ query: null, path: "/" })).toBe(
      "Searched",
    );
  });
});

describe("unwrapCommandText", () => {
  it("keeps line breaks and indentation when unwrapping a plain sh -c script", () => {
    expect(unwrapCommandText('sh -c "pwd\n  pwd"')).toBe("pwd\n  pwd");
  });

  it.each(['sh -c "pwd" _', `bash -c 'echo "$1"' _ 'hello'`])(
    "keeps the script and its positional arguments in %j",
    (command) => {
      expect(unwrapCommandText(command)).toBe(command);
    },
  );

  it.each(["sh -C ./build.sh", "/bin/bash -C ./build.sh"])(
    "keeps the invocation for noclobber in %j",
    (command) => {
      expect(unwrapCommandText(command)).toBe(command);
    },
  );

  it("unwraps a script containing escaped double quotes", () => {
    const script = String.raw`printf \"ready\"`;
    expect(unwrapCommandText(`/bin/bash -c "${script}"`)).toBe(script);
  });

  it.each([
    [String.raw`bash -c 'printf %s '"\"a b\""`, 'printf %s "a b"'],
    [String.raw`sh -c 'printf '"\$value"'first'`, "printf $valuefirst"],
  ])("decodes outer escapes when joining the script fragments in %j", (command, script) => {
    expect(unwrapCommandText(command)).toBe(script);
  });

  it.each([
    String.raw`bash -c $'\n'`,
    "bash -c $\\\n'\\n'",
    String.raw`bash -c 'echo one'$'\n''echo two'`,
    'sh -c "pwd\n  pwd',
  ])("keeps the full invocation when the script cannot be decoded in %j", (command) => {
    expect(unwrapCommandText(command)).toBe(command);
  });
});

it("matches a joined script title that retains its outer double-quote escapes", () => {
  const command = String.raw`sh -c 'printf %s '"\"a b\""`;
  expect(commandTitleMatchesInvocation(String.raw`printf %s \"a b\"`, command)).toBe(true);
});

describe("unwrapAutomaticTokenMiserCommand", () => {
  it("extracts the original command from a Codex shlex-quoted subshell Token Miser wrapper", () => {
    const exactCodexRaw = `/bin/zsh -lc "__tm_w=0\nif ( : >> '/tmp/pwragent-tm-1-a.out' && : >> '/tmp/pwragent-tm-1-a.done' ) 2>/dev/null; then\n  __tm_w=1\nfi\n( if [ \\""'$__tm_w" -eq 1 ]; then exec >| '"'/tmp/pwragent-tm-1-a.out' 2>&1; fi\nnode --test noisy.test.mjs\n)\n__tm_rc="'$?\nif [ "$__tm_w" -eq 1 ]; then\n  __tm_sz=$(command wc -c < '"'/tmp/pwragent-tm-1-a.out' 2>/dev/null | command tr -d '[:space:]')\n  if [ -n \\""'$__tm_sz" ] && [ "$__tm_sz" -gt 5000 ]; then\n    printf '"'%s\\n' \\""'$__tm_rc" >| '"'/tmp/pwragent-tm-1-a.done'\n    __tm_i=0\n    while [ "'! -s '"'/tmp/pwragent-tm-1-a.ready' ] && [ \\""'$__tm_i" -lt 1440 ]; do\n      command sleep 0.025 2>/dev/null || command sleep 1\n      __tm_i=$((__tm_i + 1))\n    done\n    if [ -s '"'/tmp/pwragent-tm-1-a.resp' ]; then\n      command cat '/tmp/pwragent-tm-1-a.resp'\n    else\n      command cat '/tmp/pwragent-tm-1-a.out'\n    fi\n  else\n    command cat '/tmp/pwragent-tm-1-a.out'\n  fi\nfi\n(exit \\""'$__tm_rc")'`;
    expect(unwrapAutomaticTokenMiserCommand(exactCodexRaw)).toBe("node --test noisy.test.mjs");
    expect(unwrapCommandText(exactCodexRaw)).toBe("node --test noisy.test.mjs");
    expect(formatCommandLabel(exactCodexRaw)).toBe("node --test noisy.test.mjs");
  });

  it("returns undefined for ordinary commands", () => {
    expect(unwrapAutomaticTokenMiserCommand("node --test noisy.test.mjs")).toBeUndefined();
    expect(unwrapAutomaticTokenMiserCommand("/bin/zsh -lc 'echo __tm_rc=$?'")).toBeUndefined();
  });
});
