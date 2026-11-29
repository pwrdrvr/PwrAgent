import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test, type BrowserContext, type Page } from "@playwright/test";

const prefix = "[ci-image-boundary] ";

/** Installed only in the branch-scoped Linux experiment. */
export function observeImageBoundary(context: BrowserContext, launch: string, output: string | undefined) {
  if (!output) return undefined;
  let current;
  try {
    current = test.info();
  } catch {
    // Playwright's global preflight does not run a replay test.
    return undefined;
  }
  const { testId, retry } = current;
  const write = (event: Record<string, unknown>) => {
    mkdirSync(path.dirname(output), { recursive: true });
    appendFileSync(output, JSON.stringify({ testId, retry, launch, ...event }) + "\n");
  };
  write({ event: "launch" });
  const canary = "[ci-image-boundary-canary] " + launch;
  let delivered: () => void = () => {};
  const receipt = new Promise<boolean>((resolve) => { delivered = () => resolve(true); });
  context.on("console", (message) => {
    if (message.type() !== "debug") return;
    if (message.text() === canary) {
      delivered();
      return;
    }
    if (!message.text().startsWith(prefix)) return;
    try {
      const [caller, stage, mime] = JSON.parse(message.text().slice(prefix.length));
      write({ event: "image", caller, stage, mime });
    } catch {
      write({ event: "invalid" });
    }
  });
  return async (page: Page) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const installed = await page.evaluate((message) => {
        console.debug(message);
        return performance.getEntriesByName("pwragent-ci-image-boundary-installed", "mark").length > 0;
      }, canary);
      const delivered = await Promise.race([receipt,
        new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), 1_000); })]);
      write({ event: "ready", installed: installed && delivered });
    } catch {
      write({ event: "invalid" });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
}
