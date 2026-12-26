import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDesktopMessagingStore, resetDesktopMessagingStoreForTests, setDesktopMessagingStoreForTests } from "../messaging/desktop-messaging-store";
import { initializeAppState, resetAppStateForTests } from "../state/app-state";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("desktop messaging store", () => {
  const workspaceHome = process.env.PWRAGENT_HOME;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-msg-store-test-"));
    vi.stubEnv("PWRAGENT_HOME", tmpDir);
    initializeAppState();
  });

  afterEach(() => {
    resetDesktopMessagingStoreForTests();
    resetAppStateForTests();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    // The next owner-host setup runs before this suite's beforeEach.
    expect(process.env.PWRAGENT_HOME).toBe(workspaceHome);
  });

  it("returns the app messaging store by default", () => {
    const store = getDesktopMessagingStore();
    expect(store).toBeDefined();
    expect(store).toBe(getDesktopMessagingStore());
  });

  it("allows overriding with setDesktopMessagingStoreForTests", () => {
    const original = getDesktopMessagingStore();
    const fake = {} as ReturnType<typeof getDesktopMessagingStore>;
    setDesktopMessagingStoreForTests(fake);
    expect(getDesktopMessagingStore()).toBe(fake);
    resetDesktopMessagingStoreForTests();
    expect(getDesktopMessagingStore()).toBe(original);
  });
});
