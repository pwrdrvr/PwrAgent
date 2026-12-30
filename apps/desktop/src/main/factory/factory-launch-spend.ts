import { createHash } from "node:crypto";
import type { FactoryDailyLimitSource } from "@pwragent/shared/factory-budget";
import { spendMicros } from "@pwragent/shared/setup-proposal";
import type { createFactoryLaunchSpendStorage } from "../storage/factory-admission-storage";
import { FactoryLaunchHeld } from "./factory-launch-hold";

export type FactoryLaunchSettlement = ((actualUsd: number) => Promise<void>) & {
  /** Only for a proved pre-submit refusal of this exact subscription reservation. */
  returnUnsentSlot?: () => void;
};

type Admission = {
  projectKey: string;
  threadRef: string;
  claimId: string;
  planDigest: string;
  kind: "investigation" | "review" | "repair" | "fallback" | "decision";
  maxUsd: number;
  /** True only for verified subscription coding turns when unlimited coding mode is approved. */
  unlimitedCoding?: boolean;
};

/** Finer amounts round against the caller: charges up, limits down. */
function amount(usd: number, round = Math.ceil) {
  const micros = spendMicros(usd) ?? round(usd * 1_000_000);
  if (!Number.isFinite(usd) || usd < 0 || !Number.isSafeInteger(micros)) throw new Error("Missing or invalid Factory cost bound");
  return micros;
}

const utcDay = (now: number) => Math.floor(now / 86_400_000);

export function factoryLaunchSpend(
  store: ReturnType<typeof createFactoryLaunchSpendStorage>,
  read: (project: string, thread: string, charge: Pick<Admission, "kind" | "planDigest">) => Promise<{
    spendUsd: number; planDigest: string; limitNote?: string;
    /** The setting that supplied `spendUsd`. */
    limitSource?: FactoryDailyLimitSource;
    /** True only when the owner's live setup authorizes subscription unlimited coding turns. */
    unlimitedCoding?: boolean;
    quotaOnly?: boolean;
  } | undefined>,
  clock = Date.now,
  /** The lowest limit in this machine's settings right now. It can drop while the setup is being read. */
  currentLimitUsd?: (project: string) => number | undefined,
  /** Everything Factory has used today, from the reading that every view shows. */
  usedTodayUsd?: (project: string, now: number) => number,
  /** Explicit higher-level limit (machine or fleet) right now; prevents bypassing newly added caps. */
  currentExplicitLimitUsd?: (project: string) => number | undefined,
) {
  return {
    remaining(project: string, dailyUsd: number) {
      const now = clock();
      const used = Math.max(store.used(project, utcDay(now)), usedTodayUsd ? amount(usedTodayUsd(project, now)) : 0);
      return Math.max(0, amount(dailyUsd, Math.floor) - used) / 1_000_000;
    },
    async reserveSpend({ projectKey, threadRef, claimId, planDigest, maxUsd, kind, unlimitedCoding }: Admission): Promise<FactoryLaunchSettlement> {
      if (unlimitedCoding && kind === "decision") {
        throw new Error("Decision calls cannot disable the Factory daily dollar limit");
      }
      const reserved = unlimitedCoding ? 0 : amount(maxUsd);
      const current = await read(projectKey, threadRef, { kind, planDigest });
      const liveUsd = currentLimitUsd?.(projectKey) ?? Infinity;
      const effectiveLimitUsd = current ? Math.min(current.spendUsd, liveUsd) : 0;
      if (!projectKey || !threadRef || !claimId || !current || !planDigest || planDigest !== current.planDigest
        || !(effectiveLimitUsd > 0)) throw new Error("Factory spending is paused or the provider plan changed");
      const key = createHash("sha256").update(claimId).digest("hex");
      const now = clock();
      if (unlimitedCoding) {
        if (currentExplicitLimitUsd?.(projectKey) !== undefined) {
          throw new Error("An explicit machine or fleet daily limit is active; subscription unlimited coding cannot bypass it");
        }
        if (current.quotaOnly) throw FactoryLaunchHeld.quota();
        if (!current.unlimitedCoding) {
          throw new Error("Subscription unlimited coding is not authorized for this turn");
        }
        store.reserve({
          project: projectKey, day: utcDay(now), at: now, claim: key, plan: planDigest, thread: threadRef, kind,
          reserved: 0, limit: amount(effectiveLimitUsd, Math.floor), skipDollarLimit: true,
        });
        return Object.assign(async (actualUsd: number) => {
          if (actualUsd !== 0) throw new Error("Factory charge exceeded its guaranteed maximum");
        }, {
          returnUnsentSlot: () => store.returnUnsentSlot(projectKey, key, threadRef, utcDay(now), kind),
        });
      }
      if (current.quotaOnly) throw new Error("Subscription quota cannot authorize a metered turn.");
      store.reserve({ project: projectKey, day: utcDay(now), at: now, claim: key, plan: planDigest, thread: threadRef, kind, reserved,
        limitNote: current.limitNote, ...(usedTodayUsd ? { readUsed: () => amount(usedTodayUsd(projectKey, now)) } : {}),
        // A limit lowered since the setup was read has no source in that read.
        ...(current.limitSource && liveUsd >= current.spendUsd ? { limitSource: current.limitSource } : {}),
        limit: amount(effectiveLimitUsd, Math.floor) });
      // Keep the full reservation on interrupted or unpriced operations.
      // Only a confirmed final charge can release the unused balance.
      return async (actualUsd: number) => {
        if (!store.settle(projectKey, key, amount(actualUsd))) throw new Error("Factory charge exceeded its guaranteed maximum");
      };
    },
  };
}
