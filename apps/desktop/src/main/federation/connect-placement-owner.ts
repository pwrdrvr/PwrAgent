import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import { resolveFactoryAvailability, type FactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { getResourceCheckoutService } from "../resource-checkouts/checkout-runtime";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { detectVirtualMachine } from "./federation-virtual-machine";

type Connection = PlacementReport["connection"];
type Probe = (command: string, args: string[]) => Promise<string>;

/** Nothing from the OS crosses this boundary except a class. In particular
 * a route alone, an interface prefix and a hotspot address prove no radio. */
export async function observedConnection(platform: NodeJS.Platform, run: Probe): Promise<Connection> {
  if (platform === "linux") {
    // NetworkManager's explicit NM_METERED_YES, never its guessed values.
    const result = await run("/usr/bin/busctl", ["--system", "get-property", "org.freedesktop.NetworkManager",
      "/org/freedesktop/NetworkManager", "org.freedesktop.NetworkManager", "Metered"]);
    return result.trim() === "u 1" ? "metered" : undefined;
  }
  if (platform !== "darwin") return;
  const primary = async () => /^\s*interface:\s*(en\d+)\s*$/m.exec(await run("/sbin/route", ["-n", "get", "default"]))?.[1];
  const device = await primary();
  if (!device) return;
  const ports = await run("/usr/sbin/networksetup", ["-listallhardwareports"]);
  const matches = [...ports.matchAll(/^Hardware Port: (.+)\r?\nDevice: (\S+)\r?$/gm)].filter(match => match[2] === device);
  if (matches.length !== 1 || device !== await primary()) return;
  switch (matches[0]![1]) {
    case "Wi-Fi": return "wifi";
    case "Ethernet":
    case "Thunderbolt Ethernet":
    case "USB Ethernet": return "wired";
    default: return;
  }
}

const execute = promisify(execFile);
let probing: Promise<Connection> | undefined;
async function connection() {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  // Bound concurrent calls without retaining an observation across reads.
  if (probing) return probing;
  const signal = AbortSignal.timeout(1_500);
  const probe = async () => {
    const expired = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    if (await Promise.race([detectVirtualMachine(), expired]) !== false || signal.aborted) return;
    return observedConnection(process.platform, async (command, args) => (await execute(command, args, {
      encoding: "utf8", maxBuffer: 32_768, signal,
    })).stdout);
  };
  return probing = probe().finally(() => { probing = undefined; });
}

type Sources = {
  settings(): { sharePhoneCapacity?: boolean; sharePhoneConnection?: boolean };
  cpu(): PlacementReport["cpu"];
  plan(): FactoryAvailabilityPlan | undefined;
  connection(): Promise<Connection>;
};

const local: Sources = {
  settings: () => getDesktopSettingsService().readFederationConfig(),
  cpu: () => getResourceCheckoutService()?.placementCpu(),
  plan: () => getDesktopSettingsService().readSavedFactoryAvailability(),
  connection,
};

export const localPlacement = { read: readPlacement, consent: () => local.settings() };

export async function readPlacement(signal: AbortSignal, source = local): Promise<PlacementReport> {
  signal.throwIfAborted();
  const before = source.settings();
  const sampledAt = Date.now();
  const network = before.sharePhoneConnection === true ? await source.connection().catch(() => undefined) : undefined;
  signal.throwIfAborted();
  const current = source.settings();
  const report: PlacementReport = { sampledAt };
  if (network && current.sharePhoneConnection === true) report.connection = network;
  if (before.sharePhoneCapacity === true && current.sharePhoneCapacity === true) {
    try {
      const pool = source.cpu();
      if (pool) report.cpu = { capacity: pool.capacity, granted: pool.granted, queued: pool.queued };
    } catch { /* A busy or missing authority has no sample. */ }
    const plan = source.plan();
    if (plan) {
      // Only the owner's manual choice and schedule, never battery, network
      // policy, reasons, upcoming dates or the default for an unset plan.
      const { state } = resolveFactoryAvailability({ plan: { ...plan, meteredOverride: undefined } }, Date.now());
      report.availability = state === "accepting" ? "available" : state;
    }
  }
  return report;
}
