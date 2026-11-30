import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  openCreatedProfile,
  type ProfileHandoffApi,
} from "../profile-handoff";

type AliveBehavior = "alive" | "not-alive" | "throws" | "missing";
type ActivationBehavior =
  | "activated"
  | "focused-existing"
  | "not-bootstrap-mode"
  | "throws"
  | "missing";

function makeApi(params: {
  activation?: ActivationBehavior;
  alive: AliveBehavior;
  openThrows: boolean;
}) {
  const calls: string[] = [];
  const activation = params.activation ?? "missing";
  const api: ProfileHandoffApi = {
    ...(activation === "missing"
      ? {}
      : {
          activateGraduatedBootstrapProfile: vi.fn(async () => {
            calls.push("activate");
            if (activation === "throws") throw new Error("graduation failed");
            return { profile: "work", status: activation };
          }),
        }),
    openPwrAgentProfile: vi.fn(async () => {
      calls.push("open");
      if (params.openThrows) throw new Error("spawn failed");
      return undefined as never;
    }),
    quitApp: vi.fn(async () => {
      calls.push("quit");
    }),
    shutdownMessagingRuntime: vi.fn(async () => {
      calls.push("shutdown-messaging");
    }),
    ...(params.alive === "missing"
      ? {}
      : {
          waitForProfileAlive: vi.fn(async () => {
            calls.push("wait");
            if (params.alive === "throws") throw new Error("no marker");
            return {
              profile: "work",
              alive: params.alive === "alive",
              rendererReady: params.alive === "alive",
              waitedMs: 12,
            };
          }),
        }),
  };
  return { api, calls };
}

describe("opening a created profile", () => {
  it("graduates in-process without quitting or spawning in both dev and packaged builds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ActivationBehavior>(
          "activated",
          "focused-existing",
          "not-bootstrap-mode",
          "throws",
        ),
        fc.boolean(),
        fc.boolean(),
        async (activation, isDev, openThrows) => {
          const { api, calls } = makeApi({
            activation,
            alive: "not-alive",
            openThrows,
          });
          const outcome = await openCreatedProfile({
            api,
            profile: "work",
            bootMode: "bootstrap",
            isDev,
            warn: () => undefined,
          });
          expect(calls[0]).toBe("activate");
          expect(calls).not.toContain("wait");
          expect(calls).not.toContain("shutdown-messaging");
          if (activation === "activated") {
            expect(outcome.kind).toBe("handed-off");
            expect(calls).not.toContain("open");
            expect(calls).not.toContain("quit");
          } else if (activation === "focused-existing") {
            expect(outcome.kind).toBe("handed-off");
            expect(calls).not.toContain("open");
            expect(calls).toContain("quit");
          } else if (activation === "not-bootstrap-mode") {
            // Main authoritatively reported this instance is already active:
            // open the new profile in its own window without stopping
            // messaging or quitting the active profile (even in dev).
            expect(calls).toContain("open");
            expect(calls).not.toContain("quit");
            expect(outcome.kind).toBe(openThrows ? "open-failed" : "opened");
          } else {
            expect(outcome.kind).toBe("open-failed");
            expect(calls).not.toContain("open");
            expect(calls).not.toContain("quit");
          }
        },
      ),
    );
  });

  it("quits the bootstrap window only after the fallback replacement reports renderer-ready", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<AliveBehavior>("alive", "not-alive", "throws", "missing"),
        fc.boolean(),
        async (alive, openThrows) => {
          const { api, calls } = makeApi({ alive, openThrows });
          const outcome = await openCreatedProfile({
            api,
            profile: "work",
            bootMode: "bootstrap",
            isDev: false,
            warn: () => undefined,
          });
          // The bootstrap window is the fallback: it stays unless the new
          // window opened and nothing said it failed to come up.
          const shouldQuit = !openThrows && (alive === "alive" || alive === "missing");
          expect(calls.includes("quit")).toBe(shouldQuit);
          if (shouldQuit) {
            expect(outcome.kind).toBe("handed-off");
            expect(calls.indexOf("open")).toBeLessThan(calls.indexOf("quit"));
            if (alive === "alive") {
              expect(api.waitForProfileAlive).toHaveBeenCalledWith({
                profile: "work",
                timeoutMs: 10_000,
                waitForRendererReady: true,
              });
            }
          } else if (openThrows) {
            expect(outcome.kind).toBe("open-failed");
          } else {
            expect(outcome.kind).toBe("kept-bootstrap");
          }
          // Adapters are released before the new instance starts.
          expect(calls[0]).toBe("shutdown-messaging");
        },
      ),
    );
  });

  it("never quits, graduates in-process, or stops messaging in an active profile", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<ActivationBehavior>("activated", "not-bootstrap-mode", "missing"),
        fc.constantFrom<AliveBehavior>("alive", "not-alive", "throws", "missing"),
        fc.boolean(),
        fc.boolean(),
        async (activation, alive, openThrows, isDev) => {
          const { api, calls } = makeApi({ activation, alive, openThrows });
          const outcome = await openCreatedProfile({
            api,
            profile: "work",
            bootMode: "active-profile",
            isDev,
            warn: () => undefined,
          });
          expect(calls).not.toContain("activate");
          expect(calls).not.toContain("quit");
          expect(calls).not.toContain("shutdown-messaging");
          expect(calls).toContain("open");
          expect(outcome.kind).toBe(openThrows ? "open-failed" : "opened");
        },
      ),
    );
  });

  it("reports when this build can't open another profile", async () => {
    expect(
      await openCreatedProfile({
        api: {},
        profile: "work",
        bootMode: "active-profile",
        isDev: false,
      }),
    ).toEqual({ kind: "unavailable" });
  });
});
