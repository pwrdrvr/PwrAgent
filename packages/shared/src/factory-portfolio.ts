import type { FactoryDeliveryLoopState } from "./factory-delivery-loop";

export const MAX_PORTFOLIO_PROJECTS = 16;
export const MAX_PORTFOLIO_WAVE = 4;
export const MAX_PORTFOLIOS = 64;

export interface FactoryPortfolioOptions {
  coordinate: boolean;
  dreaming: boolean;
}

export interface FactoryPortfolioMember extends Partial<FactoryPortfolioOptions> {
  projectKey: string;
}

/** Local to this profile. Neither option enrolls a project or grants dispatch authority. */
export interface FactoryPortfolioGroup {
  name: string;
  revision: number;
  createdRevision: number;
  defaults: FactoryPortfolioOptions;
  members: FactoryPortfolioMember[];
}

/** Read-only navigation. Membership carries no scheduling or launch authority. */
export type DreamingPortfolios = {
  groups: {
    name: string;
    revision: number;
    members: { projectKey: string }[];
    partial: boolean;
  }[];
};

export interface FactoryPortfolioStep {
  projectKey: string;
  title: string;
  description?: string;
  /** Project keys in this effort. Only Done satisfies a prerequisite. */
  after?: string[];
}

export interface FactoryPortfolioProject extends FactoryPortfolioOptions {
  projectKey: string;
  label: string;
  location: "local" | "remote" | "offline" | "unavailable";
  hold?: string;
}

export interface FactoryPortfolioRow extends FactoryPortfolioStep {
  issueId: string;
  state: "ready" | "blocked" | "held" | "queued" | "running" | "waiting" | "needs_input" | "done" | "canceled" | "unconfirmed";
  waitingOn: string[];
  deliveryState?: FactoryDeliveryLoopState;
  threadId?: string;
  prUrl?: string;
  reason?: string;
}

export interface FactoryPortfolioStatus {
  group: FactoryPortfolioGroup;
  projects: FactoryPortfolioProject[];
  partial: boolean;
  retired?: true;
  effort?: {
    id: string;
    started: boolean;
    rows: FactoryPortfolioRow[];
    /** Exact set the next explicit start/advance can enqueue, in plan order. */
    next: string[];
    planDigest: string;
    queuedNow: string[];
  };
}

type Effort = { name: string; effortId: string };
export type FactoryPortfolioRead =
  | { action: "list" }
  | { action: "status"; name: string; effortId?: string }
  | ({ action: "preview"; steps: FactoryPortfolioStep[] } & Effort);
export type FactoryPortfolioWrite =
  | { action: "save"; name: string; expectedRevision: number; defaults: FactoryPortfolioOptions; members: FactoryPortfolioMember[] }
  | { action: "remove"; name: string; expectedRevision: number }
  | (({ action: "start"; steps: FactoryPortfolioStep[] } | { action: "advance" })
    & Effort & { expectedPlanDigest: string; projectKeys: string[] });
