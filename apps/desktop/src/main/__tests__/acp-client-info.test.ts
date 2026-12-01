import { expect, it, vi } from "vitest";
import { buildAcpInitializeParams } from "../acp/acp-protocol-schemas";
import { readAcpClientInfo } from "../acp/acp-client-info";

const host = vi.hoisted(() => ({ isPackaged: false, getVersion: () => "1.6.0-prerelease.4" }));
vi.mock("../owner-host.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../owner-host.js")>(),
  applicationHost: host,
}));

// The running release, rather than the provider's identity or an invented
// version, identifies both ACP generations. Development keeps its sentinel.
it.each([false, true])("identifies PwrAgent truthfully (packaged: %s)", (packaged) => {
  host.isPackaged = packaged;
  const expected = { name: "pwragent", title: "PwrAgent", version: packaged ? "1.6.0-prerelease.4" : "0.0.0" };
  expect(readAcpClientInfo()).toEqual(expected);
  for (const protocolVersion of [1, 2] as const) {
    const params = buildAcpInitializeParams({ protocolVersion });
    expect(params.clientInfo).toEqual(expected);
    if (protocolVersion === 2) expect(params.info).toEqual(expected);
  }
});
