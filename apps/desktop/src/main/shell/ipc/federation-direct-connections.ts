import path from "node:path";
import { ipcMain } from "electron";
import type {
  DormerLinkStatus,
  FederationDirectConnectionsRequest,
  FederationDirectConnectionsStatus,
} from "@pwragent/shared/contracts/federation-direct-connections";
import { FEDERATION_DIRECT_CONNECTIONS_CHANNEL } from "../../../shared/ipc";
import type { DormerLink } from "../../federation/dormer-link";
import { getDirectConnectionsOwner } from "../../federation/owner-access";
import { getExistingRuntimeFederationLeaseCoordinator } from "../../runtime-federation-lease";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { openPath } from "../open-external";

let signingIn: Promise<void> | undefined;

/** The .app that holds this executable. Only macOS has one to open. */
export function dormerApp(file: string): string | undefined {
  const app = path.posix.resolve(file, "../../..");
  return process.platform === "darwin" && app.endsWith(".app") ? app : undefined;
}

function describeDormer(link: DormerLink | undefined): DormerLinkStatus {
  if (!link) return { state: "missing" };
  return link.state === "ready"
    ? {
      state: "ready",
      version: link.version,
      canOpen: dormerApp(link.command[0]) !== undefined,
      supportsVpnPreference: link.vpnPreference,
    }
    : { state: "outdated", canOpen: dormerApp(link.path) !== undefined };
}

function ownedElsewhere() {
  const lease = getExistingRuntimeFederationLeaseCoordinator()?.snapshot();
  return lease !== undefined && !lease.leaseHeld && lease.disabledReasonKind === "lease_held";
}

export async function directConnections(
  request: FederationDirectConnectionsRequest,
): Promise<FederationDirectConnectionsStatus> {
  const owner = getDirectConnectionsOwner();
  const connect = owner.pwrdrvrConnect;
  // Two processes with one device key would sign each other out.
  const elsewhere = ownedElsewhere();
  if (elsewhere && (request.action === "sign-in" || request.action === "sign-out")) {
    throw new Error("Another PwrAgent runs Federation for this profile. Use that one.");
  }
  let dormer: DormerLink | undefined;
  switch (request.action) {
    case "status":
      break;
    case "check-dormer":
      dormer = await owner.recheckDormer();
      break;
    case "open-dormer": {
      dormer = await owner.dormerLinks.find();
      const app = dormer && dormerApp(dormer.state === "ready" ? dormer.command[0] : dormer.path);
      const problem = app ? await openPath(app) : "Dormer was not found.";
      if (problem) throw new Error(problem);
      break;
    }
    case "sign-in":
      // Waits for a person in the browser, so the answer must not wait for it.
      signingIn ??= connect.signIn().finally(() => { signingIn = undefined; });
      break;
    case "cancel-sign-in":
      connect.cancelSignIn();
      await signingIn;
      break;
    case "sign-out":
      await connect.signOut();
      break;
    default:
      throw new Error("Invalid direct connections request.");
  }
  dormer ??= await owner.dormerLinks.find();
  const status = await connect.status();
  const { signInUrl } = connect;
  return {
    dormer: describeDormer(dormer), connect: status, ownedElsewhere: elsewhere,
    ...(signInUrl ? { signInUrl } : {}),
  };
}

export function registerDirectConnectionsIpc(): void {
  ipcMain.removeHandler(FEDERATION_DIRECT_CONNECTIONS_CHANNEL);
  ipcMain.handle(FEDERATION_DIRECT_CONNECTIONS_CHANNEL, async (event, request: FederationDirectConnectionsRequest) => {
    if (!event.sender || isFederationWindowWebContents(event.sender)) {
      throw new Error("Direct connections are set up from a local window.");
    }
    if (!request || typeof request !== "object") throw new Error("Invalid direct connections request.");
    return directConnections(request);
  });
}

export function disposeDirectConnectionsIpc(): void {
  if (signingIn) getDirectConnectionsOwner().pwrdrvrConnect.cancelSignIn();
  ipcMain.removeHandler(FEDERATION_DIRECT_CONNECTIONS_CHANNEL);
}
