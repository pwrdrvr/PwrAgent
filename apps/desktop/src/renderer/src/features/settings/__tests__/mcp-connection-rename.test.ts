import { describe, expect, it } from "vitest";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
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
    expect(suggestDiscoveredConnectionRename(saved, "PwrApps", [saved])).toBe("PwrApps");
  });

  it("leaves a name the operator chose alone", () => {
    for (const name of ["Work console", "PwrApps", "Console 1", "Console 01", "Console two", "Consoles"]) {
      const saved = connection("c1", name);
      expect(suggestDiscoveredConnectionRename(saved, "PwrApps", [saved])).toBeUndefined();
    }
  });

  it("keeps a second account distinct", () => {
    const first = connection("c1", "PwrApps");
    const second = connection("c2", "Console 2");
    expect(suggestDiscoveredConnectionRename(second, "PwrApps", [first, second])).toBe("PwrApps 2");
    // A connection elsewhere with that name does not count.
    const elsewhere = connection("c3", "PwrApps", { serverUrl: "https://other.example.com/mcp" });
    const only = connection("c1", "Console");
    expect(suggestDiscoveredConnectionRename(only, "PwrApps", [elsewhere, only])).toBe("PwrApps");
  });

  it("offers nothing when the server's name adds nothing, or is missing", () => {
    const saved = connection("c1", "Console");
    expect(suggestDiscoveredConnectionRename(saved, "console", [saved])).toBeUndefined();
    expect(suggestDiscoveredConnectionRename(saved, undefined, [saved])).toBeUndefined();
    expect(suggestDiscoveredConnectionRename(saved, "", [saved])).toBeUndefined();
  });

  it("offers nothing for a built-in or local connection", () => {
    for (const kind of ["pwrsnap", "stdio", "boat"] as const) {
      const saved = connection("c1", "Console", { kind } as Partial<McpConnectionStatus>);
      expect(suggestDiscoveredConnectionRename(saved, "PwrApps", [saved])).toBeUndefined();
    }
  });
});
