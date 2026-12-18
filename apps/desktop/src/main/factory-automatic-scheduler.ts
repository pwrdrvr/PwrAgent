import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { BUILTIN_PR_LATE_WORKFLOW_ID, factoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import type {
  FactoryAdvanceLocalStepRequestPayload,
  FactoryLocalItem,
  FactoryOpenPrAuthority,
  FactoryProjectAutomation,
  FactoryProjectSetupSnapshot,
  FactoryWorkflowCompletedStep,
  FactoryWorkflowRun,
  FactoryWorkflowLogEntry,
  FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";

export interface FactoryLaunchInput {
  item: FactoryLocalItem;
  backend: AppServerBackendKind;
  threadId: string;
  projectKey: string;
  ownerProjectKey: string;
  worktreePath: string;
  branch: string;
  headOid: string;
  baseBranch: string;
  baseOid: string;
  step: FactoryWorkflowStep;
  policyKey: string;
  automation: FactoryProjectAutomation;
  openPrAuthority: FactoryOpenPrAuthority;
  approved?: boolean;
  claimId: string;
  planDigest: string;
  /** Reconcile a prior admission by claimId. Never repeat an uncertain effect. */
  resume: boolean;
  /** Check immediately before every effect. Rejects if this observation is stale. */
  authorize: () => Promise<void>;
}

export type FactoryLaunchResult =
  | { status: "running"; turnId?: string; detail?: string }
  | { status: "blocked"; reason: string }
  | {
    status: "completed";
    evidence: FactoryWorkflowCompletedStep;
    /** A signed review repair may itself repeat the investigation on its final head. */
    investigation?: FactoryWorkflowCompletedStep;
    detail?: string;
  };

export interface FactoryLaunchOwner {
  advance(input: FactoryLaunchInput): Promise<FactoryLaunchResult>;
  readSetup(projectKey: string): Promise<FactoryProjectSetupSnapshot>;
  onTerminal(event: { backend: AppServerBackendKind; threadId: string; turnId: string; status: string }): void;
}
