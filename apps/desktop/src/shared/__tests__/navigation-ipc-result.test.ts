import { expect, it } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { expectedNavigationReadFailure, isNavigationBusy, unwrapNavigationRead } from "../navigation-ipc-result";

it("transports an offline peer without a stack and restores the renderer rejection", () => {
  const error = Object.assign(new Error("Federation peer peer-1 is not connected."), {
    code: "FEDERATION_PEER_UNAVAILABLE", instanceId: "peer-1",
  });
  const payload = expectedNavigationReadFailure(error);
  expect(payload).toEqual({ navigationReadFailure: true, code: error.code, message: error.message, instanceId: "peer-1" });
  expect(JSON.stringify(payload)).not.toContain("stack");
  expect(() => unwrapNavigationRead(structuredClone(payload))).toThrow(expect.objectContaining({
    message: error.message, code: error.code, instanceId: "peer-1", name: "FederationPeerUnavailableError",
  }));
});

it("does not suppress unexpected failures or change successful responses", () => {
  expect(expectedNavigationReadFailure(new Error("broken projection"))).toBeUndefined();
  expect(expectedNavigationReadFailure(Object.assign(new Error("invalid query"), { code: "navigation_invalid_request" }))).toBeUndefined();
  const page = { protocol: 2, entries: [] };
  expect(unwrapNavigationRead(page)).toBe(page);
});

it("carries normal navigation cancellation without an Electron handler exception", () => {
  const error = Object.assign(new Error("Navigation read cancelled or its deadline expired."), { code: "navigation_busy" });
  const result = expectedNavigationReadFailure(error);
  expect(result).toEqual({ navigationReadFailure: true, code: "navigation_busy", message: error.message });
  expect(() => unwrapNavigationRead(result)).toThrow(expect.objectContaining({ name: "NavigationQueryError", code: "navigation_busy" }));
});

it("restores expected busy state wrapped by a remote Federation handler", () => {
  const error = Object.assign(new Error("handler_failed: [navigation_busy] Navigation changed during its owner read. Refresh the retained range."), {
    code: "handler_failed",
  });
  const result = expectedNavigationReadFailure(error);
  expect(result).toEqual({ navigationReadFailure: true, code: "navigation_busy", message: error.message });
  expect(() => unwrapNavigationRead(structuredClone(result))).toThrow(expect.objectContaining({
    name: "NavigationQueryError", code: "navigation_busy", message: error.message,
  }));
});

it.each([
  ["handler_failed", "handler_failed: Unexpected projection failure"],
  ["handler_failed", "handler_failed: [navigation_invalid_request] Invalid query"],
  ["handler_failed", "handler_failed: Unexpected failure mentioning [navigation_busy]"],
  ["transport_failed", "handler_failed: [navigation_busy] Busy"],
])("keeps unexpected wrapped failures actionable: %s / %s", (code, message) => {
  expect(expectedNavigationReadFailure(Object.assign(new Error(message), { code }))).toBeUndefined();
});

it("recognizes only the restored busy rejection as owner contention", () => {
  const busy = () => unwrapNavigationRead({ navigationReadFailure: true, code: "navigation_busy", message: "Busy" });
  expect(busy).toThrow();
  try { busy(); } catch (error) { expect(isNavigationBusy(error)).toBe(true); }
  expect(isNavigationBusy(Object.assign(new Error("Offline"), { code: "FEDERATION_PEER_UNAVAILABLE" }))).toBe(false);
  expect(isNavigationBusy(new Error("[navigation_busy] Busy"))).toBe(false);
  expect(isNavigationBusy({ code: "navigation_busy" })).toBe(false);
});

it("maps only expected PWF3 offline, disconnect, and busy wire codes to navigation read failures", () => {
  for (const code of Object.values(WireErrorCode)) {
    const error = Object.assign(new Error(`PWF3 request failed (${code})`), { code });
    const result = expectedNavigationReadFailure(error);
    if (code === WireErrorCode.ERR_PEER_OFFLINE || code === WireErrorCode.ERR_PEER_DISCONNECTED) {
      expect(result).toEqual({
        navigationReadFailure: true,
        code: "FEDERATION_PEER_UNAVAILABLE",
        message: error.message,
      });
    } else if (code === WireErrorCode.ERR_OVERLOADED_BUSY) {
      expect(result).toEqual({
        navigationReadFailure: true,
        code: "navigation_busy",
        message: error.message,
      });
    } else {
      expect(result, `WireErrorCode ${code}`).toBeUndefined();
    }
  }
});
