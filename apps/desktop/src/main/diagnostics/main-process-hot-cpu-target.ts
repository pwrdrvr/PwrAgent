// HotCpuTarget adapter for the Electron main process itself.
//
// node:inspector speaks the same Chrome DevTools Protocol Profiler
// domain the renderer path drives through webContents.debugger, so the
// whole trigger/profile machinery in hot-cpu-profiler.ts works
// unchanged: attach() connects an in-process inspector session,
// sendCommand() posts CDP methods to it, and Profiler.stop returns a
// .cpuprofile-shaped object for the main thread.

import { acpReplayDiagnostics } from "./acp-replay-diagnostics";
import { listingDiagnostics } from "./listing-diagnostics";
import { Session } from "node:inspector";
import { directoryEnrichmentDiagnostics } from "./directory-enrichment-diagnostics";
import { gitSubprocessDiagnostics } from "./git-subprocess-diagnostics";
import type { HotCpuTarget } from "./hot-cpu-target";

// The rolling main-thread profile is serialized on the thread it observes.
// Sample at 250 Hz to reduce that payload while retaining stacks for CPU bursts.
const MAIN_CPU_PROFILE_SAMPLING_INTERVAL_US = 4_000;

export function createMainProcessHotCpuTarget(): HotCpuTarget {
  let session: Session | null = null;

  return {
    debugger: {
      attach: () => {
        if (session !== null) {
          throw new Error("main-process inspector session already attached");
        }
        const next = new Session();
        next.connect();
        session = next;
      },
      detach: () => {
        const current = session;
        session = null;
        current?.disconnect();
      },
      isAttached: () => session !== null,
      sendCommand: (method, params) =>
        new Promise((resolve, reject) => {
          if (session === null) {
            reject(new Error("main-process inspector session not attached"));
            return;
          }
          session.post(method, params ?? {}, (error, result) => {
            if (error) reject(error);
            else resolve(result);
          });
        }),
      // An in-process inspector session never detaches spontaneously
      // (there is no remote peer to drop it), so the detach listener
      // contract is a no-op here.
      on: () => {},
      off: () => {},
    },
    cpuProfileSamplingIntervalUs: MAIN_CPU_PROFILE_SAMPLING_INTERVAL_US,
    readProfilerThreadCpuMicros: () => {
      const { user, system } = process.threadCpuUsage();
      return user + system;
    },
    getOSProcessId: () => process.pid,
    setListingDiagnosticsEnabled: (enabled) => listingDiagnostics.setEnabled(enabled),
    readDiagnostics: () => ({
      acpReplay: acpReplayDiagnostics.snapshot(),
      directoryEnrichment: directoryEnrichmentDiagnostics.snapshot(),
      listings: listingDiagnostics.snapshot(),
      gitSubprocesses: gitSubprocessDiagnostics.snapshot(),
    }),
    readHeapUsage: () => {
      const { heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
      return { heapUsed, heapTotal, external, arrayBuffers };
    },
    // Automatic main snapshots block all windows. Keep the hot-CPU path
    // to cheap heap readings; explicit heap capture remains available.
  };
}
