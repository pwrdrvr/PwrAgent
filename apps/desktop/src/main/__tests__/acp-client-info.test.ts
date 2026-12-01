import { expect, it, vi } from "vitest";
import { buildAcpInitializeParams } from "../acp/acp-protocol-schemas";
import { readAcpClientInfo } from "../acp/acp-client-info";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";

function setApplicationVersion(isPackaged: boolean, version: string) {
  const host = getOwnerHostServices();
  installOwnerHostServices({ ...host, application: { ...host.application, isPackaged, getVersion: () => version } });
}

// The running release, rather than the provider's identity or an invented
// version, identifies both ACP generations. Development keeps its sentinel.
it.each([false, true])("identifies PwrAgent truthfully (packaged: %s)", (packaged) => {
  setApplicationVersion(packaged, "1.6.0-prerelease.4");
  const expected = { name: "pwragent", title: "PwrAgent", version: packaged ? "1.6.0-prerelease.4" : "0.0.0" };
  expect(readAcpClientInfo()).toEqual(expected);
  for (const protocolVersion of [1, 2] as const) {
    const params = buildAcpInitializeParams({ protocolVersion });
    expect(params.clientInfo).toEqual(expected);
    if (protocolVersion === 2) expect(params.info).toEqual(expected);
  }
});

it.each(["", "   ", "0.0.0"])("fails closed when a packaged build has invalid ACP client version %j", (invalidVersion) => {
  setApplicationVersion(true, invalidVersion);
  expect(() => readAcpClientInfo()).toThrow(/missing its release version for ACP/i);

  // Unpackaged development builds still return the 0.0.0 sentinel.
  setApplicationVersion(false, invalidVersion);
  expect(readAcpClientInfo()).toEqual({ name: "pwragent", title: "PwrAgent", version: "0.0.0" });
});

it("uses the dev sentinel before owner startup and reads the version after startup", async () => {
  const fixture = getOwnerHostServices();
  vi.resetModules();
  const freshHost = await import("../owner-host");
  const { buildAcpInitializeParams: initialize } = await import("../acp/acp-protocol-schemas");
  const identity = { name: "pwragent", title: "PwrAgent" };
  expect(initialize().clientInfo).toEqual({ ...identity, version: "0.0.0" });

  const version = "93.7.1-rc.2+fixture";
  freshHost.installOwnerHostServices({ ...fixture, application: { ...fixture.application, isPackaged: true, getVersion: () => version } });
  expect(initialize().clientInfo).toEqual({ ...identity, version });
});
