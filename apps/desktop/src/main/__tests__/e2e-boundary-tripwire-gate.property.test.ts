import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOUNDARY_TRIPWIRE_KINDS,
  BoundaryTripwireRegistry,
  mainBoundaryTripwire,
  type BoundaryTripwireKind,
  type BoundaryTripwireSnapshot,
} from "@pwragent/shared/boundary-tripwire";
import {
  BoundaryTripwireGateError,
  ElectronBoundaryTripwireGate,
  assertNoUnexpectedBoundaryTripwires,
  collectUnexpectedBoundaryTripwires,
  resolveBoundaryTripwireGateOptions,
} from "../../../e2e/fixtures/boundary-tripwire-gate";

const app = vi.hoisted(() => ({ isPackaged: false }));
vi.mock("electron", () => ({ app }));

import { createReplayClientsFromEnv } from "../shell/testing/replay-runtime";

const tempDirs: string[] = [];

function writeMinimalFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-replay-tripwire-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "fixture.json");
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      metadata: { backend: "codex", scenario: "tripwire-global" },
      steps: [],
    }),
  );
  return filePath;
}

describe("E2E boundary tripwire teardown gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    app.isPackaged = false;
    mainBoundaryTripwire.clear();
    delete globalThis.__PWRAGENT_REPLAY_DRIVER__;
    delete globalThis.__PWRAGENT_E2E_MAIN_PROCESS_TIMING__;
    delete globalThis.__PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces by default only for replay launches and respects explicit config overrides", () => {
    expect(resolveBoundaryTripwireGateOptions(undefined, true).enabled).toBe(true);
    expect(resolveBoundaryTripwireGateOptions(undefined, false).enabled).toBe(false);
    expect(resolveBoundaryTripwireGateOptions("ignore", true).enabled).toBe(false);
    expect(resolveBoundaryTripwireGateOptions("enforce", false).enabled).toBe(true);

    const allowed = resolveBoundaryTripwireGateOptions(
      { allowedKinds: ["markdown-image-literal-fallback"] },
      false,
    );
    expect(allowed.enabled).toBe(true);
    expect(allowed.allowedKinds.has("markdown-image-literal-fallback")).toBe(true);
    expect(allowed.allowedKinds.has("stale-read-overwrite")).toBe(false);
  });

  it("flags any disallowed kind across main and multiple renderer windows, including ring-buffer overflow", () => {
    fc.assert(
      fc.property(
        fc.subarray([...BOUNDARY_TRIPWIRE_KINDS]),
        fc.array(fc.constantFrom<BoundaryTripwireKind>(...BOUNDARY_TRIPWIRE_KINDS), { minLength: 0, maxLength: 10 }),
        fc.array(fc.constantFrom<BoundaryTripwireKind>(...BOUNDARY_TRIPWIRE_KINDS), { minLength: 0, maxLength: 10 }),
        (allowedList, mainKinds, rendererKinds) => {
          const mainReg = new BoundaryTripwireRegistry({ capacity: 4 });
          const rendererReg = new BoundaryTripwireRegistry({ capacity: 4 });
          for (const kind of mainKinds) {
            mainReg.record({ kind, surface: "main", reason: "stale-page-regression" });
          }
          for (const kind of rendererKinds) {
            rendererReg.record({ kind, surface: "renderer", reason: "malformed-protocol-url" });
          }
          const snapshots = {
            main: mainReg.snapshot(),
            renderers: [rendererReg.snapshot()],
          };
          const allowed = new Set<BoundaryTripwireKind>(allowedList);
          const expectedDisallowed = [...mainKinds, ...rendererKinds].filter((k) => !allowed.has(k)).length;
          const summary = collectUnexpectedBoundaryTripwires(snapshots, allowed);
          const totalDetected =
            summary.events.length
            + summary.overflowCounts.reduce((acc, item) => acc + item.count, 0);

          expect(totalDetected).toBe(expectedDisallowed);
          if (expectedDisallowed > 0) {
            expect(() =>
              assertNoUnexpectedBoundaryTripwires(snapshots, { enabled: true, allowedKinds: allowed }),
            ).toThrow(BoundaryTripwireGateError);
          } else {
            expect(() =>
              assertNoUnexpectedBoundaryTripwires(snapshots, { enabled: true, allowedKinds: allowed }),
            ).not.toThrow();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("fails passing Playwright attempts with BoundaryTripwireGateError and attaches diagnostics without masking already-failed attempts", async () => {
    const rendererReg = new BoundaryTripwireRegistry();
    rendererReg.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: "federated",
    });
    const dirtySnapshot: BoundaryTripwireSnapshot = rendererReg.snapshot();

    // 1. Passing attempt -> attaches JSON and throws BoundaryTripwireGateError.
    const passingGate = new ElectronBoundaryTripwireGate();
    const capturePassing = passingGate.register(
      async () => ({ renderers: [dirtySnapshot] }),
      { enabled: true, allowedKinds: new Set() },
    );
    await capturePassing();
    const attachPassing = vi.fn(async () => undefined);
    await expect(
      passingGate.finalize({ status: "passed", attach: attachPassing }),
    ).rejects.toBeInstanceOf(BoundaryTripwireGateError);
    expect(attachPassing).toHaveBeenCalledWith(
      "boundary-tripwires-1.json",
      expect.objectContaining({ contentType: "application/json" }),
    );

    // 2. Already-failed attempt -> attaches JSON but does NOT throw (preserves primary failure).
    const failedGate = new ElectronBoundaryTripwireGate();
    const captureFailed = failedGate.register(
      async () => ({ renderers: [dirtySnapshot] }),
      { enabled: true, allowedKinds: new Set() },
    );
    await captureFailed();
    const attachFailed = vi.fn(async () => undefined);
    await expect(
      failedGate.finalize({ status: "failed", attach: attachFailed }),
    ).resolves.toBeUndefined();
    expect(attachFailed).toHaveBeenCalledTimes(1);
  });

  it("includes ring-buffer overflow counts in BoundaryTripwireGateError header count when disallowed events were evicted", () => {
    const reg = new BoundaryTripwireRegistry({ capacity: 2 });
    reg.record({ kind: "stale-read-overwrite", surface: "renderer", reason: "stale-page-regression" });
    reg.record({ kind: "stale-read-overwrite", surface: "renderer", reason: "stale-page-regression" });
    reg.record({ kind: "markdown-image-literal-fallback", surface: "renderer", reason: "protocol-url-unmatched" });
    reg.record({ kind: "markdown-image-literal-fallback", surface: "renderer", reason: "protocol-url-unmatched" });

    let caught: unknown;
    try {
      assertNoUnexpectedBoundaryTripwires(
        { renderers: [reg.snapshot()] },
        { enabled: true, allowedKinds: new Set(["markdown-image-literal-fallback"]) },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BoundaryTripwireGateError);
    const message = (caught as BoundaryTripwireGateError).message;
    expect(message).toContain("(2 event(s)):");
    expect(message).toContain("[ring-overflow] surface=renderer kind=stale-read-overwrite count=2");
  });

  it("exposes __PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__ in both replay and non-replay unpackaged E2E launches", () => {
    const readGetter = () => globalThis.__PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__;

    // Non-replay E2E launch (PWRAGENT_E2E=1 without fixturePath or timing env):
    // packaged build must still ignore it.
    app.isPackaged = true;
    vi.stubEnv("PWRAGENT_E2E", "1");
    createReplayClientsFromEnv();
    expect(readGetter()).toBeUndefined();

    // Unpackaged non-replay E2E exposes mainBoundaryTripwire.snapshot().
    app.isPackaged = false;
    expect(createReplayClientsFromEnv()).toBeUndefined();
    expect(typeof readGetter()).toBe("function");

    delete globalThis.__PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__;
    const fixturePath = writeMinimalFixture();

    // Packaged replay build must ignore E2E diagnostic globals.
    app.isPackaged = true;
    vi.stubEnv("PWRAGENT_REPLAY_FIXTURE_PATH", fixturePath);
    createReplayClientsFromEnv();
    expect(readGetter()).toBeUndefined();

    // Unpackaged replay E2E exposes mainBoundaryTripwire.snapshot().
    app.isPackaged = false;
    createReplayClientsFromEnv();
    expect(typeof readGetter()).toBe("function");
    mainBoundaryTripwire.record({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "missing-renderer-image-parts",
      detailCode: "image-view",
    });
    const snap = readGetter()?.();
    expect(snap?.countsByKind["federated-image-parts-dropped"]).toBe(1);
  });
});
