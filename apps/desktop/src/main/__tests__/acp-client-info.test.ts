import { expect, it, vi } from "vitest";
import { buildAcpInitializeParams } from "../acp/acp-protocol-schemas";
import { readAcpClientInfo } from "../acp/acp-client-info";

const host = vi.hoisted(() => ({ isPackaged: false, getVersion: (): string => "1.6.0-prerelease.4" }));
vi.mock("../owner-host.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../owner-host.js")>(),
  applicationHost: host,
}));

// The running release, rather than the provider's identity or an invented
// version, identifies both ACP generations. Development keeps its sentinel.
it.each([false, true])("identifies PwrAgent truthfully (packaged: %s)", (packaged) => {
  host.isPackaged = packaged;
  host.getVersion = () => "1.6.0-prerelease.4";
  const expected = { name: "pwragent", title: "PwrAgent", version: packaged ? "1.6.0-prerelease.4" : "0.0.0" };
  expect(readAcpClientInfo()).toEqual(expected);
  for (const protocolVersion of [1, 2] as const) {
    const params = buildAcpInitializeParams({ protocolVersion });
    expect(params.clientInfo).toEqual(expected);
    if (protocolVersion === 2) expect(params.info).toEqual(expected);
  }
});

it.each(["", "   ", "0.0.0"])("fails closed when a packaged build has invalid ACP client version %j", (invalidVersion) => {
  host.isPackaged = true;
  host.getVersion = () => invalidVersion;
  expect(() => readAcpClientInfo()).toThrow(/missing its release version for ACP/i);

  // Unpackaged development builds still return the 0.0.0 sentinel.
  host.isPackaged = false;
  expect(readAcpClientInfo()).toEqual({ name: "pwragent", title: "PwrAgent", version: "0.0.0" });
});
