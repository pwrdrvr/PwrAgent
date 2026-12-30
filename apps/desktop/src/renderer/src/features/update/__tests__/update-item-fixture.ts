import { vi } from "vitest";
import type { UpdateItem, UpdateItemKey } from "../updates-store";

export const PRODUCTS: Record<UpdateItemKey, string> = {
  pwragent: "PwrAgent",
  codex: "Codex",
  grok: "Grok Build",
  antigravity: "Antigravity",
};

/** An offer as its producer would publish it. Every callback is a spy. */
export function offerItem(key: UpdateItemKey, patch: Partial<UpdateItem> = {}) {
  const product = PRODUCTS[key];
  const run = vi.fn();
  const dismiss = vi.fn();
  const item: UpdateItem = {
    key,
    product,
    state: "offer",
    title: `${product} 2.0.0`,
    fact: "You have 1.0.0",
    link: { kind: "settings", run: vi.fn() },
    action: key === "pwragent"
      ? { kind: "restart", label: "Restart", name: `Restart to update ${product} to 2.0.0`, run }
      : { kind: "update", label: "Update", name: `Update ${product} to 2.0.0`, run },
    dismiss,
    announcement: `${product} 2.0.0 is available`,
    ...patch,
  };
  return { item, run, dismiss };
}

export function runningItem(key: UpdateItemKey, percent?: number): UpdateItem {
  const product = PRODUCTS[key];
  return {
    key,
    product,
    state: "running",
    title: product,
    strip: {
      tone: "busy",
      eyebrow: `Updating ${product}`,
      tag: "2.0.0",
      line: "Downloading…",
      reservedLines: [],
      track: { percent, label: `Updating ${product}` },
    },
  };
}

export function failedItem(key: UpdateItemKey, patch: Partial<UpdateItem> = {}): UpdateItem {
  const product = PRODUCTS[key];
  return {
    key,
    product,
    state: "failed",
    title: product,
    strip: { tone: "error", eyebrow: `${product} update failed`, line: "The download stopped.", reservedLines: [] },
    action: { kind: "retry", label: "Try again", name: `Try again to update ${product}`, run: vi.fn() },
    dismiss: vi.fn(),
    announcement: `${product} update failed`,
    ...patch,
  };
}

export function succeededItem(key: UpdateItemKey, patch: Partial<UpdateItem> = {}): UpdateItem {
  const product = PRODUCTS[key];
  return {
    key,
    product,
    state: "succeeded",
    title: product,
    strip: { tone: "ok", eyebrow: `${product} updated`, tag: "2.0.0", line: "New threads use it.", reservedLines: [] },
    dismiss: vi.fn(),
    announcement: `${product} updated to 2.0.0`,
    ...patch,
  };
}
