import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { evacuateDialogLayoutViolations } from "./fixtures/evacuate-dialog-layout-oracle";
import { retryTransientRpcCall } from "./fixtures/transient-rpc-poll";
import { sizeWindowAtZoom, type WindowZoomSize } from "./fixtures/window-zoom";
import {
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
} from "../src/shared/ipc";

/**
 * Move Work to Another Machine in real layout, with the names other
 * machines and agents send it at their longest: one unbroken word. The
 * rules are in `evacuate-dialog-layout-oracle.ts`.
 *
 * A generated search over rendered markup found what these cases pin. Its
 * first version kept the buttons in a fixed footer, but a long machine name
 * in "Move 3 Threads to …" widened the footer past the dialog, so Cancel and
 * Move left the window (R3, R4), and the machine list scrolled sideways
 * (R4). In a finished move, the same name wrapped the title over four lines
 * and pushed the buttons out of a short window (R3). Before that version the
 * title and buttons scrolled away with a long machine list (R3).
 */
const UNBROKEN = "buildfarm_macstudio_m4ultra_rack07_internal_example_corp_lan_spare";
const LONG_TITLE = "Investigate_why_the_federation_inventory_drops_peers_after_the_owner_rotated_its_signing_key";
const LAUNCH_SIZE = { width: 1440, height: 900 };

const PEER_CAPABILITIES = [
  "thread_handoff", "thread_handoff_continuation_v1", "turn_control", "environment_actions", "file_push",
];
const PEERS = [
  { id: "pwr_fixture_long", label: UNBROKEN, status: "connected" },
  { id: "pwr_fixture_studio", label: "Studio Mac", status: "connected" },
  // Offline, and connected but unable to take a continuation.
  ...Array.from({ length: 9 }, (_, index) => ({
    id: `pwr_fixture_unavailable_${index}`,
    label: index % 3 === 0 ? `${UNBROKEN}_${index}` : `Unavailable machine ${index}`,
    status: index % 2 ? "connected" : "disconnected",
    ...(index % 2 ? { capabilities: ["thread_handoff", "file_push"] } : {}),
  })),
].map((peer) => ({
  role: "client", capabilities: PEER_CAPABILITIES, receiverPermissions: { filePush: true }, ...peer,
}));

/** A move as main reports it, every thread moved or, from `failedEvery`, failing. */
function finishedRun(revision: number, failedEvery?: number): ThreadEvacuationSnapshot {
  const failed = (index: number) => failedEvery !== undefined && index % failedEvery === 1;
  return {
    evacuationId: "fixture-run",
    revision,
    targetInstanceId: "pwr_fixture_long",
    targetLabel: UNBROKEN,
    phase: failedEvery === undefined ? "done" : "partial",
    quitWhenDone: false,
    startedAt: 1,
    threads: Array.from({ length: 12 }, (_, index) => ({
      backend: "codex" as const,
      threadId: `run-${index}`,
      title: index % 2 ? `Thread ${index}` : `${LONG_TITLE}_${index}`,
      handoffId: `handoff-${index}`,
      ...(failed(index)
        ? { status: "failed" as const, error: `${UNBROKEN}_refused_the_bundle_because_its_disk_is_full_${index}` }
        : { status: "moved" as const, result: {
          handoffId: `handoff-${index}`, sourceThreadId: `run-${index}`, instanceId: "pwr_fixture_long", backend: "codex" as const,
          threadId: `moved-${index}`, directoryPath: `/Users/someone/${UNBROKEN}`, sourceArchived: false, warnings: [],
        } }),
    })),
  };
}

test("keeps Move Work usable with unbroken names at every window size and zoom", async () => {
  test.setTimeout(240_000);
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-evacuate-layout-"));
  const projectPath = path.join(root, UNBROKEN);
  await mkdir(projectPath);
  const linkedDirectories = [{ id: projectPath, path: projectPath, label: UNBROKEN, kind: "local" as const }];
  const threads = Array.from({ length: 40 }, (_, index) => ({
    id: `thread-${index}`,
    title: index % 3 === 0 ? `${LONG_TITLE}_${index}` : `Thread ${index}`,
    linkedDirectories, titleSource: "explicit", source: "codex", executionMode: "default", updatedAt: 10_000 - index,
  }));
  const fixturePath = path.join(root, "evacuate-layout.fixture.json");
  await writeFile(fixturePath, JSON.stringify({
    metadata: { backend: "codex", scenario: "evacuate-dialog-layout", threadId: "thread-0" },
    steps: [
      { id: "initialize", kind: "response", method: "initialize", result: {
        serverInfo: { name: "Replay Codex", version: "1.0.0" }, methods: ["thread/list", "thread/read"],
      } },
      { id: "list", kind: "response", method: "thread/list", result: threads },
      ...threads.map((thread) => ({ id: `read-${thread.id}`, kind: "response", method: "thread/read", threadId: thread.id,
        result: { entries: [{ type: "message", id: `message-${thread.id}`, role: "assistant", text: "Layout fixture." }],
          messages: [{ id: `message-${thread.id}`, role: "assistant", text: "Layout fixture." }],
          pagination: { supportsPagination: false, hasPreviousPage: false } },
      })),
    ],
  }, null, 2));

  const app = await launchElectronApp({ fixturePath, windowSize: LAUNCH_SIZE });
  const sizeWindow = (size: WindowZoomSize) => sizeWindowAtZoom(app.electronApp, app.window, size);
  try {
    // No fixture can connect a real peer, so main serves these machines over
    // the real health channel, as the accessibility audit does.
    await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, peers) => {
      ipcMain.removeHandler("federation:get-health");
      ipcMain.handle("federation:get-health", () => ({
        health: {
          enabled: true, role: "dual", status: "connected", instanceId: "pwr_fixture_local",
          localLabel: "Travel laptop", peers, activeConnections: [],
        },
      }));
    }, PEERS));
    await app.window.reload();
    await app.window.emulateMedia({ reducedMotion: "reduce" });
    await expect(app.window.getByRole("button", { name: /^Thread 1\b/ }).first()).toBeVisible();

    const dialog = app.window.getByRole("dialog", { name: "Move Work to Another Machine" });
    const open = () => app.electronApp.evaluate(({ BrowserWindow }, channel) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, {});
    }, WINDOW_OPEN_EVACUATION_CHANNEL);
    await open();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: new RegExp(`^${UNBROKEN}$`) }).click();
    await dialog.getByRole("checkbox", { name: /threads selected$/ }).click();
    await expect(dialog.getByRole("button", { name: new RegExp(`^Move \\d+ Threads to ${UNBROKEN}$`) })).toBeEnabled();

    const check = async (label: string, size: WindowZoomSize) => {
      const viewport = await sizeWindow(size);
      // The picker and a run carry different names; both are this element.
      await app.window.locator(".evacuate-dialog").evaluate((element) => {
        for (const scroller of [element, ...element.querySelectorAll("*")]) {
          scroller.scrollTop = 0;
          scroller.scrollLeft = 0;
        }
      });
      const violations = await evacuateDialogLayoutViolations(app.window);
      expect(violations, `${label} in a ${viewport.width}x${viewport.height} CSS viewport`).toEqual([]);
    };
    const sweep = async (label: string) => {
      // The minimum window at 100% and at 300%, then a sweep from the
      // minimum window to a laptop screen and from 100% to 320% zoom.
      await fc.assert(fc.asyncProperty(fc.record({
        width: fc.integer({ min: 960, max: 1440 }),
        height: fc.integer({ min: 640, max: 900 }),
        zoom: fc.integer({ min: 100, max: 320 }),
      }), (size) => check(label, size)), { numRuns: 8, examples: [
        [{ width: 960, height: 640, zoom: 100 }],
        [{ width: 960, height: 640, zoom: 300 }],
        // Shrunk from the first fixed-footer version: at 585x390 the long
        // machine name made the machine list scroll sideways (R4).
        [{ width: 960, height: 640, zoom: 164 }],
      ] });
    };

    await sweep("the picker with offline machines folded");
    await sizeWindow({ ...LAUNCH_SIZE, zoom: 100 });
    await dialog.getByRole("button", { name: /^\d+ unavailable machines$/ }).click();
    await dialog.getByRole("button", { name: /^Handoff options/ }).click();
    await sweep("the picker with every section open");

    // Finished moves, pushed over the real update event as main sends them.
    const broadcast = (snapshot: ThreadEvacuationSnapshot) => app.electronApp.evaluate(({ BrowserWindow }, next) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(next.channel, next.snapshot);
    }, { channel: FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL, snapshot });
    await sizeWindow({ ...LAUNCH_SIZE, zoom: 100 });
    await broadcast(finishedRun(1));
    await expect(app.window.getByRole("dialog", { name: `Moved 12 threads to ${UNBROKEN}` })).toBeVisible();
    await expect(app.window.getByRole("button", { name: `Open on ${UNBROKEN}` })).toHaveCount(12);
    await sweep("a move that finished");
    await sizeWindow({ ...LAUNCH_SIZE, zoom: 100 });
    await broadcast(finishedRun(2, 4));
    await expect(app.window.getByRole("dialog", { name: "Moved 9 of 12 threads" })).toBeVisible();
    await sweep("a move with failures");
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
