import { expect, type Locator, type Page } from "./electron-test";
import { tolerateTransientRpcFailure } from "./transient-rpc-poll";

type TerminalViewportElement = HTMLElement & {
  __pwragentReadTerminalBuffer?: () => { text: string };
};

/**
 * Reads visible terminal text regardless of whether xterm is painting through
 * `@xterm/addon-webgl` (canvas) or the DOM `.xterm-rows` fallback.
 */
export async function readTerminalText(target: Page | Locator): Promise<string> {
  const viewport = target.locator(".integrated-terminal__viewport").first();
  if ((await viewport.count()) === 0) return "";
  return viewport.evaluate((node) => {
    const rows = node.querySelector<HTMLElement>(".xterm-rows");
    if (rows) return rows.textContent ?? "";
    const reader = (node as TerminalViewportElement).__pwragentReadTerminalBuffer;
    return reader ? reader().text : "";
  });
}

export async function expectTerminalText(
  target: Page | Locator,
  expected: string,
  options?: { timeout?: number; negated?: boolean },
): Promise<void> {
  const pollOptions = options?.timeout !== undefined ? { timeout: options.timeout } : undefined;
  if (options?.negated) {
    // Poll a boolean matched against `true` so a transient RPC failure
    // returning `undefined` keeps polling instead of satisfying `.not.toContain`.
    const absent = tolerateTransientRpcFailure(
      async () => !(await readTerminalText(target)).includes(expected),
    );
    await expect
      .poll(absent.read, pollOptions)
      .toBe(true)
      .catch(absent.rethrowWithLastFailure);
    return;
  }
  const terminalText = tolerateTransientRpcFailure(() => readTerminalText(target));
  await expect
    .poll(terminalText.read, pollOptions)
    .toContain(expected)
    .catch(terminalText.rethrowWithLastFailure);
}
