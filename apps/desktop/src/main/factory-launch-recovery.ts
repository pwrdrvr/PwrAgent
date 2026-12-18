import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";

export type FactoryRecoveryAutomation = {
  mode: "observe" | "live";
  paused: boolean;
  excludedThreadRefs: string[];
  repairAuthority: "ask" | "auto_push";
  spendUsd: number;
  models: { decision?: string; repair?: string; fallback?: string };
};

export type FactoryRecoveryOwnerPorts = {
  /** Fresh owner, project and eligible-thread inventory. Missing means hold. */
  readAutomation(projectKey: string, threadRef: string): Promise<FactoryRecoveryAutomation | undefined>;
  reserveSpend(request: {
    projectKey: string; threadRef: string; claimId: string; maxUsd: number;
  }): Promise<(actualUsd: number) => Promise<void>>;
  verify(input: {
    claimId: string; projectKey: string; worktreePath: string; branch?: string;
    headOid: string; baseOid: string; baseBranch: string; policyKey: string; reviewedHeadOid: string;
    authorize(): Promise<void>;
  }): Promise<unknown>;
  push(input: {
    worktreePath: string; branch: string; headOid: string; remote: string; expectedRemoteOid: string;
    authorize(): Promise<void>;
  }): Promise<void>;
};

export type FactoryRecoveryEvent = {
  backend: AppServerBackendKind;
  threadId: string;
  projectKey: string;
  threadRef: string;
  pr: PrSummary;
  canAdmit(): Promise<boolean>;
};

export type FactoryRecoveryCounters = {
  interventions: number;
  failedJobRetries: number;
  repairTurns: number;
  pushes: number;
  modelUsd: number;
};
