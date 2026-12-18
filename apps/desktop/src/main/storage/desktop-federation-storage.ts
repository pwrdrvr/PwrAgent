import type { FederationStorage } from "@pwragent/shared/contracts/federation-storage";
import type { CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { getAppStateDb } from "../state/app-state";
import { FederationStore } from "./federation-store";
import { SqliteDurableTurnRequestStore } from "./durable-turn-request-store";
import type { DurableTurnRequestStorage } from "@pwragent/owner-core/durable-turn-request-storage";

const fields = {
  instanceId: "federation_instance_id",
  gatewayInstanceId: "federation_gateway_instance_id",
  gatewayPublicKey: "federation_gateway_public_key_pem",
  gatewayNoisePublicKey: "federation_gateway_noise_public_key",
  // Legacy preference: only cleared when changing pairings; never used for ordering.
  gatewayLastEndpoint: "federation_gateway_last_endpoint",
  pendingInviteToken: "federation_pending_invite_token",
  gatewayEnrolledAt: "federation_gateway_enrolled_at",
  gatewayPwf3Migration: "federation_gateway_pwf3_migration",
  // The role the upstream gateway assigns this member, as JSON
  // `{ gatewayInstanceId, role }`; empty when it has not said.
  gatewayAssignedRole: "federation_gateway_assigned_role",
  celestialIconAssignments: "federation_celestial_icon_assignments",
  shortNames: "federation_instance_short_names",
  profileName: "profile_name",
} as const;

/** Only federation-owned settings are available here, with each original write
 * left independent. Pairing and reset do not acquire a new transaction. */
export const desktopFederationState = {
  externalChangeVersion(): number {
    return new FederationStore(getAppStateDb()).externalChangeVersion();
  },
  read(field: keyof typeof fields): string | undefined {
    return getAppStateDb().getMeta(fields[field]);
  },
  getOrCreateInstanceId(candidate: string): string {
    return getAppStateDb().getOrInsertMeta(fields.instanceId, candidate);
  },
  write(field: keyof typeof fields, value: string): void {
    getAppStateDb().setMeta(fields[field], value);
  },
  peerSupportsPwf3CheckoutV2(id: string, pinnedKey: string): boolean {
    return getAppStateDb().getMeta(`federation_pwf3_checkout_v2:${id}`) === pinnedKey;
  },
  rememberPeerPwf3Checkout(id: string, pinnedKey: string | undefined): void {
    const db = getAppStateDb();
    const field = `federation_pwf3_checkout_v2:${id}`;
    if ((db.getMeta(field) || "") !== (pinnedKey ?? "")) db.setMeta(field, pinnedKey ?? "");
  },
};

export type { FederationStorage } from "@pwragent/shared/contracts/federation-storage";
export function createFederationStorage(): FederationStorage {
  return new FederationStore(getAppStateDb());
}
export function createDurableTurnRequestStorage(): DurableTurnRequestStorage {
  return new SqliteDurableTurnRequestStore(getAppStateDb());
}
export function createPwf3CommandReceiptStore(): CommandReceiptStore {
  return new SqliteCommandReceiptStore(getAppStateDb());
}
