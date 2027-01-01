import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
// Collection owns the cold Vite SSR transform and evaluation of the real
// federation, state, runtime, and lazily-loaded controller graphs. Loading
// them dynamically inside `beforeEach` bills a multi-second graph transform to
// the 10 s hook timeout and times out intermittently under load. Each test
// file's top-level `vi.mock` calls hoist before this helper is evaluated.
import { initializeDesktopFederationRuntime } from "../../federation/federation-runtime";
import type { MessagingBackendBridge } from "../../messaging/core/messaging-adapter";
import "../../messaging/core/messaging-controller";
import { resetDesktopMessagingStoreForTests } from "../../messaging/desktop-messaging-store";
import type { DesktopMessagingConfig } from "../../messaging/messaging-config";
import "../../messaging/messaging-runtime";
import { initializeAppState, resetAppStateForTests } from "../../state/app-state";

// Shared setup for tests that drive the real DesktopMessagingRuntime with fake
// adapters. Each test file still declares its own `vi.mock` calls (log, state
// migration, an in-memory state.db), because vitest hoists them per file.

export function createBackendBridge(): MessagingBackendBridge {
  return {
    getNavigationSnapshot: vi.fn(async () => {
      throw new Error("not used");
    }),
    onEvent: () => () => {},
  } as unknown as MessagingBackendBridge;
}

export function telegramConfig(inputDebounceMs: number): DesktopMessagingConfig {
  return {
    inputDebounceMs,
    telegram: {
      channel: "telegram",
      botToken: "telegram-token",
      authorizedActorIds: [{ id: "user-1", displayName: "" }],
    },
  } as DesktopMessagingConfig;
}

const tempDirs: string[] = [];

/** A fresh PwrAgent root, app state and messaging store for one case. */
export async function prepareMessagingRuntimeStore(prefix: string): Promise<void> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(tempDir);
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  resetAppStateForTests();
  initializeAppState();
  resetDesktopMessagingStoreForTests();
}

export async function initializeFederationForMessagingTests(): Promise<void> {
  initializeDesktopFederationRuntime();
}

export async function cleanupMessagingRuntimeStores(): Promise<void> {
  vi.useRealTimers();
  resetAppStateForTests();
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs.splice(0).map(async (tempDir) => {
      await rm(tempDir, { recursive: true, force: true });
    }),
  );
}
