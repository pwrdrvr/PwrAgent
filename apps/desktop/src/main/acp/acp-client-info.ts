import { applicationHost } from "../owner-host.js";

/** Identify the wrapper truthfully; the official runtime owns provider auth. */
export function readAcpClientInfo(): { name: string; title: string; version: string } {
  const version = applicationHost.isPackaged ? applicationHost.getVersion().trim() : "0.0.0";
  if (applicationHost.isPackaged && (!version || version === "0.0.0")) {
    throw new Error("Packaged PwrAgent is missing its release version for ACP.");
  }
  return { name: "pwragent", title: "PwrAgent", version };
}
