import { describe, expect, it } from "vitest";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { indexRemoteConnectionsByAddress } from "../McpAddServerCard";
import { suggestDiscoveredConnectionRename } from "../mcp-connection-rename";

const CONSOLE_URL = "https://console.pwrapps.dev/mcp";

function connection(
  id: string,
  displayName: string,
  overrides: Partial<McpConnectionStatus> = {},
): McpConnectionStatus {
  return {
    id,
    displayName,
    kind: "remote",
    serverUrl: CONSOLE_URL,
    ...overrides,
  } as McpConnectionStatus;
}

describe("suggestDiscoveredConnectionRename", () => {
  it("offers the server's own name in place of an address label", () => {
    const saved = connection("c1", "Console");
    expect(suggestDiscoveredConnectionRename(saved, "PwrApps", indexRemoteConnectionsByAddress([saved]))).toBe("PwrApps");
  });

  it("leaves a name the operator chose alone", () => {
    for (const name of ["Work console", "PwrApps", "Console 1", "Console 01", "Console two", "Consoles"]) {
      const saved = connection("c1", name);
      expect(suggestDiscoveredConnectionRename(saved, "PwrApps", indexRemoteConnectionsByAddress([saved]))).toBeUndefined();
    }
  });

  it("keeps a second account distinct", () => {
    const first = connection("c1", "PwrApps");
    const second = connection("c2", "Console 2");
    expect(suggestDiscoveredConnectionRename(second, "PwrApps", indexRemoteConnectionsByAddress([first, second]))).toBe("PwrApps 2");
    // A connection elsewhere with that name does not count.
    const elsewhere = connection("c3", "PwrApps", { serverUrl: "https://other.example.com/mcp" });
    const only = connection("c1", "Console");
    expect(suggestDiscoveredConnectionRename(only, "PwrApps", indexRemoteConnectionsByAddress([elsewhere, only]))).toBe("PwrApps");
  });

  it("offers nothing when the server's name adds nothing, or is missing", () => {
    const saved = connection("c1", "Console");
    expect(suggestDiscoveredConnectionRename(saved, "console", indexRemoteConnectionsByAddress([saved]))).toBeUndefined();
    expect(suggestDiscoveredConnectionRename(saved, undefined, indexRemoteConnectionsByAddress([saved]))).toBeUndefined();
    expect(suggestDiscoveredConnectionRename(saved, "", indexRemoteConnectionsByAddress([saved]))).toBeUndefined();
  });

  it("offers nothing for a built-in or local connection", () => {
    for (const kind of ["pwrsnap", "stdio", "boat"] as const) {
      const saved = connection("c1", "Console", { kind } as Partial<McpConnectionStatus>);
      expect(suggestDiscoveredConnectionRename(saved, "PwrApps", indexRemoteConnectionsByAddress([saved]))).toBeUndefined();
    }
  });

  it("reads only its own address, so a list of C rows parses C addresses, not C squared", () => {
    // Each row used to scan the whole list, parsing every connection's
    // address: C rows cost C * C parses. The index is built once per list.
    let reads = 0;
    const counted = (id: string, serverUrl: string) => {
      const value = connection(id, "Console");
      Object.defineProperty(value, "serverUrl", {
        get: () => {
          reads += 1;
          return serverUrl;
        },
      });
      return value;
    };
    const others = Array.from({ length: 40 }, (_, index) =>
      counted(`other-${index}`, index % 2 === 0 ? CONSOLE_URL : `https://host-${index}.example.com/mcp`));
    const saved = connection("c1", "Console");
    const byAddress = indexRemoteConnectionsByAddress([...others, saved]);
    reads = 0;
    expect(suggestDiscoveredConnectionRename(saved, "PwrApps", byAddress)).toBe("PwrApps");
    expect(reads).toBe(0);
  });
});
