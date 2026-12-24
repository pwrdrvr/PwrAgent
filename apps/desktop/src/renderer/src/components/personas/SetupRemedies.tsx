import type { FactorySetupBlocker, FactorySetupRemedy, SetupProposal } from "@pwragent/shared/setup-proposal";
import { lazy, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { getDesktopApi } from "../../lib/desktop-api";

const SetupProjectDialog = lazy(() => import("../../features/factory/SetupProjectDialog"));

export type OpenSetupSettings = (section: "git" | "models", focus: string) => void;

const kinds = [
  ["configuration", "Missing settings"],
  ["authority", "Your decision"],
  ["evidence", "Needs a fresh check"],
  ["policy", "Held by a stricter rule"],
] as const;

const destinations: Record<Exclude<FactorySetupRemedy, "project_setup" | "factory">, Parameters<OpenSetupSettings>> = {
  decision_account: ["models", "decision-jev"],
  github: ["git", "agent-forge-tools"],
  pr_automation: ["git", "pull-request-automation"],
  skills: ["models", "codex-skill-profiles"],
};

function label(remedy: FactorySetupRemedy, blockers: readonly FactorySetupBlocker[]) {
  switch (remedy) {
    case "project_setup":
      return blockers.some((blocker) => blocker.remedy === remedy && blocker.grant === "semi_auto")
        ? "Set up models and costs" : "Review project setup";
    case "factory": return "Open Factory";
    case "decision_account": return "Choose a Jev account";
    case "github": return "Set up GitHub access";
    case "pr_automation": return "Review PR automation";
    case "skills": return "Review skills";
  }
}

/** Why each input is missing. Kinds stay apart because each needs a different kind of action. */
export function SetupInputs({ blockers }: { blockers: readonly FactorySetupBlocker[] }) {
  return <section aria-label="Missing inputs" className="persona-inputs">
    {kinds.map(([kind, title]) => {
      const reasons = new Set(blockers.filter((blocker) => (blocker.kind ?? "configuration") === kind).map(({ reason }) => reason));
      return reasons.size > 0 && <div key={kind}>
        <strong>{title}</strong>
        <ul>{Array.from(reasons, (reason) => <li key={reason}>{reason}</li>)}</ul>
      </div>;
    })}
  </section>;
}

/** Opens the place that holds each input. Nothing here approves, denies or refreshes. */
export function useSetupRemedies({ proposal, blockers, onOpenSettings, onSaved }: {
  proposal: SetupProposal;
  blockers: readonly FactorySetupBlocker[];
  onOpenSettings?: OpenSetupSettings;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const api = getDesktopApi();
  const { projectKey } = proposal.plan;
  const path = projectKey.replace(/^directory:/, "");
  function open(remedy: FactorySetupRemedy) {
    if (remedy === "project_setup") setEditing(true);
    else if (remedy === "factory") void api?.openFactoryWindow?.();
    else onOpenSettings?.(...destinations[remedy]);
  }
  const remedies = onOpenSettings ? [...new Set(blockers.flatMap(({ remedy }) => remedy ?? []))] : [];
  return {
    remedies: remedies.map((remedy) => ({ remedy, label: label(remedy, blockers), open: () => open(remedy) })),
    dialog: editing && api && onOpenSettings ? createPortal(
      <Suspense fallback={null}>
        <SetupProjectDialog api={api} projectKey={projectKey} path={path}
          label={path.split(/[\\/]/).filter(Boolean).at(-1) ?? path} onOpenSettings={onOpenSettings}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); onSaved(); }} />
      </Suspense>, document.body,
    ) : null,
  };
}
