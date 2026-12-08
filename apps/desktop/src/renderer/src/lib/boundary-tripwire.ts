import {
  BoundaryTripwireRegistry,
  type BoundaryTripwireSnapshot,
} from "@pwragent/shared/boundary-tripwire";

function isDevConsoleLoggingEnabled(): boolean {
  try {
    const env = (import.meta as unknown as { env?: { DEV?: boolean; MODE?: string } }).env;
    return Boolean(env?.DEV && env.MODE !== "test");
  } catch {
    return false;
  }
}

export const rendererBoundaryTripwire = new BoundaryTripwireRegistry({
  onWarn: (formatted) => {
    if (!isDevConsoleLoggingEnabled()) return;
    // Pass a single formatted string so Electron's console-message forwarder
    // does not stringify a trailing object argument into "[object Object]".
    console.warn(formatted);
  },
});

const BOUNDARY_TRIPWIRE_GLOBAL_KEY = "__pwragentBoundaryTripwires";

const boundaryTripwireConsoleView = Object.freeze({
  snapshot: (): BoundaryTripwireSnapshot => rendererBoundaryTripwire.snapshot(),
  clear: (): void => {
    rendererBoundaryTripwire.clear();
  },
});

// Fixed diagnostic-only surface; exposes only content-free boundary telemetry.
if (typeof globalThis !== "undefined") {
  Object.defineProperty(globalThis, BOUNDARY_TRIPWIRE_GLOBAL_KEY, {
    value: boundaryTripwireConsoleView,
    configurable: true,
    writable: false,
  });
}
