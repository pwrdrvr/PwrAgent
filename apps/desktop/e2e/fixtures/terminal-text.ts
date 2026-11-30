import { expect, type Locator, type Page } from "./electron-test";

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
  const poll = expect.poll(
    () => readTerminalText(target),
    options?.timeout !== undefined ? { timeout: options.timeout } : undefined,
  );
  if (options?.negated) {
    await poll.not.toContain(expected);
  } else {
    await poll.toContain(expected);
  }
}
