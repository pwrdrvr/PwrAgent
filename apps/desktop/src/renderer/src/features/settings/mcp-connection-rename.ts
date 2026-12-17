import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { suggestMcpConnectionNameFromUrl } from "@pwragent/shared/mcp-paste-parser";
import {
  mcpAddressKey,
  normalizeConnectionNameKey,
  suggestDistinctConnectionName,
} from "./McpAddServerCard";

/**
 * A better name for a saved connection, now that its server has said what it
 * calls itself. Never applied on its own: Settings offers it, and the
 * operator decides.
 *
 * Only a name PwrAgent could have made from the address -- the address label,
 * or that label with the " 2", " 3" PwrAgent adds for a second account -- is
 * a candidate. Such a name may still be the operator's choice, which is why
 * this is a suggestion. Any other name is theirs and gets none.
 *
 * The suggestion keeps the account distinction: when another connection at
 * the same address already has the server's name, this one is offered the
 * next free " N". Renaming keeps the connection's id, so its credentials,
 * thread selections, and the name agents see stay as they are.
 *
 * `connectionsByAddress` is `indexRemoteConnectionsByAddress` of the whole
 * list, built once for it: each row then parses only its own address, not
 * every connection's.
 */
export function suggestDiscoveredConnectionRename(
  connection: Pick<McpConnectionStatus, "id" | "kind" | "displayName" | "serverUrl">,
  serverName: string | undefined,
  connectionsByAddress: ReadonlyMap<string, readonly McpConnectionStatus[]>,
): string | undefined {
  if (connection.kind !== "remote" || !serverName) return undefined;
  const current = normalizeConnectionNameKey(connection.displayName);
  const addressLabel = normalizeConnectionNameKey(suggestMcpConnectionNameFromUrl(connection.serverUrl));
  if (!addressLabel || !isAddressLabel(current, addressLabel)) return undefined;
  const discovered = normalizeConnectionNameKey(serverName);
  if (!discovered || discovered === addressLabel) return undefined;
  const others = (connectionsByAddress.get(mcpAddressKey(connection.serverUrl)) ?? [])
    .filter((other) => other.id !== connection.id);
  const suggestion = suggestDistinctConnectionName(serverName, others);
  if (!suggestion || normalizeConnectionNameKey(suggestion) === current) return undefined;
  return suggestion;
}

function isAddressLabel(name: string, addressLabel: string): boolean {
  if (name === addressLabel) return true;
  if (!name.startsWith(`${addressLabel} `)) return false;
  return /^[2-9]\d*$|^1\d+$/.test(name.slice(addressLabel.length + 1));
}
