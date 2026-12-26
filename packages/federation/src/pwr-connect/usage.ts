import { sizes, type Billing, type Usage } from "./contract";
import { ConnectError } from "./errors";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const amount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * An address on the service itself, or nothing. The person's browser opens it,
 * so an answer must not be able to name another site.
 */
export function servicePage(origin: string, value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const { href } = new URL(value);
  // Also refuses `blob:` addresses and credentials, which `URL.origin` hides.
  return href.startsWith(origin + "/") ? href : undefined;
}

/** Leaves out whatever is absent or not what the contract says. */
const defined = <T extends object>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

function readBilling(value: unknown, origin: string): Billing | undefined {
  if (!isObject(value)) return undefined;
  return defined<Billing>({
    status: typeof value.status === "string" && /^[a-z_]{1,64}$/.test(value.status) ? value.status : undefined,
    trialEndsAt: amount(value.trialEndsAt),
    currentPeriodEnd: amount(value.currentPeriodEnd),
    upgradeUrl: servicePage(origin, value.upgradeUrl),
    turnMinutesUsed: amount(value.turnMinutesUsed),
    turnMinutesLimit: amount(value.turnMinutesLimit),
    relayBytesLimit: amount(value.relayBytesLimit),
    relayEnabled: typeof value.relayEnabled === "boolean" ? value.relayEnabled : undefined,
  });
}

/** Reads `GET /v1/usage`. Fields that were added to version 1 later are optional, and never make it fail. */
export function readUsage(value: unknown, origin: string): Usage {
  if (!isObject(value) || !isObject(value.limits) || !isObject(value.relay) || !isObject(value.turn)
    || amount(value.limits.relayBytesPerMonth) === undefined || amount(value.relay.bytes) === undefined) {
    throw new ConnectError("protocol");
  }
  const { billing: sentBilling, ...usage } = value;
  const { enabled, ...relay } = value.relay;
  const { minutesUsed, minutesLimit, ...turn } = value.turn;
  const billing = readBilling(sentBilling, origin);
  return {
    ...usage,
    relay: { ...relay, ...defined({ enabled: typeof enabled === "boolean" ? enabled : undefined }) },
    turn: { ...turn, ...defined({ minutesUsed: amount(minutesUsed), minutesLimit: amount(minutesLimit) }) },
    ...(billing ? { billing } : {}),
  } as unknown as Usage;
}

/**
 * Why the relay cannot carry a new session, if it cannot. PwrAgent starts each
 * link over the relay, also one that then moves to a direct path. It never
 * needs TURN, so used-up TURN minutes stop nothing.
 *
 * The service ends a session at the frame that would pass the limit, and does
 * not count that frame. So the bytes stop short of the limit, by less than one.
 */
export function relayStopped({ billing, limits, relay }: Usage): "relay_used_up" | "relay_off" | undefined {
  if (relay.enabled === false || billing?.relayEnabled === false) return "relay_off";
  const limit = billing?.relayBytesLimit ?? limits.relayBytesPerMonth;
  return relay.bytes + sizes.relayFrame > limit ? "relay_used_up" : undefined;
}
