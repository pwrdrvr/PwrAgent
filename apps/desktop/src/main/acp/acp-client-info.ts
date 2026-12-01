import { getOwnerApplication } from "../owner-host.ts";

/** Identify the wrapper truthfully; the official runtime owns provider auth. */
export function readAcpClientInfo() {
  const app = getOwnerApplication();
  const version = app?.isPackaged ? app.getVersion().trim() : "0.0.0";
  if (app?.isPackaged && (!version || version === "0.0.0")) {
    throw new Error("Packaged PwrAgent is missing its release version for ACP.");
  }
  return { name: "pwragent", title: "PwrAgent", version } as const;
}
