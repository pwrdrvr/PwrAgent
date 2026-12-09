import { useEffect, useState, type ReactNode } from "react";
import type { OutpostHostPolicyFacts } from "@pwragent/shared/contracts/federation";
import { CheckIcon, LockIcon, ServerIcon, ShieldIcon } from "../icons";
import type { DesktopApi } from "../lib/desktop-api";

const MODE_LABELS = { default: "Default", auto: "Auto", "full-access": "Full Access" } as const;
const LOCKED_DOWN_MODES = ["default", "auto"] as const;

type PolicyRead = { policy: OutpostHostPolicyFacts | null; requestKey: string };

export function useOutpostHostPolicy(props: {
  read?: DesktopApi["readOutpostHostPolicy"];
  instanceId: string;
  connected: boolean;
  supported: boolean;
  connectedAt?: number;
  role?: string;
}) {
  const { read, instanceId, connected, supported, connectedAt, role } = props;
  const canRead = Boolean(read && supported && connected);
  const requestKey = `${instanceId}:${connectedAt ?? ""}:${role ?? ""}`;
  const [result, setResult] = useState<PolicyRead>();
  useEffect(() => {
    if (!read || !canRead) return;
    let active = true;
    void read({ instanceId }).then(
      ({ policy }) => { if (active) setResult({ policy, requestKey }); },
      () => { if (active) setResult({ policy: null, requestKey }); },
    );
    return () => { active = false; };
  }, [read, canRead, instanceId, requestKey]);

  return {
    policy: supported && result?.requestKey === requestKey ? result.policy : null,
    pending: canRead && result?.requestKey !== requestKey,
  };
}

export function OutpostHostPolicyRead(props: Parameters<typeof useOutpostHostPolicy>[0] & {
  children: (state: ReturnType<typeof useOutpostHostPolicy>) => ReactNode;
}) {
  return props.children(useOutpostHostPolicy(props));
}

function roleLabel(role: OutpostHostPolicyFacts["effectiveRole"]): string {
  return role === "contained" ? "Contained" : "Full member";
}

export function OutpostPolicyBadges({ policy }: { policy: OutpostHostPolicyFacts }) {
  return (
    <span className="outpost-badges">
      <span className="outpost-badge"><ServerIcon size={11} />Outpost</span>
      <span className={policy.federationRole === "contained" ? "outpost-badge outpost-badge--contained" : "outpost-badge"}>
        {policy.federationRole === "contained" ? <ShieldIcon size={11} /> : null}
        {roleLabel(policy.effectiveRole)}
      </span>
      {policy.executionModes.includes("full-access") ? <span className="outpost-badge outpost-badge--caution">Full Access allowed</span> : null}
    </span>
  );
}

function PolicyToken({ enabled, caution, children }: { enabled?: boolean; caution?: boolean; children: ReactNode }) {
  return (
    <span className="host-policy__token" data-on={enabled} data-tone={caution ? "caution" : undefined}>
      {enabled === true ? <CheckIcon size={11} /> : enabled === false ? <span aria-hidden="true">–</span> : null}
      {children}
    </span>
  );
}

export function OutpostHostPolicy({ label, policy, pending, connected, supported }: {
  label: string;
  policy: OutpostHostPolicyFacts | null;
  pending?: boolean;
  connected: boolean;
  supported: boolean;
}) {
  const fullAccess = policy?.executionModes.includes("full-access");
  return (
    <div className="host-policy" role="group" aria-label={`Host policy for ${label}`} aria-busy={pending || undefined}>
      <p className="host-policy__head">
        Host policy
        {policy ? <span className="host-policy__source"><LockIcon size={10} />{connected ? "Set by its operator · read-only" : "Last reported · offline"}</span> : null}
      </p>
      {policy ? (
        <dl className="host-policy__rows">
          <dt>Execution modes</dt>
          <dd>{Object.entries(MODE_LABELS).map(([mode, name]) => {
            const allowed = policy.executionModes.includes(mode as keyof typeof MODE_LABELS);
            return <PolicyToken key={mode} enabled={allowed} caution={allowed && mode === "full-access"}>
              {name}<span className="host-policy__sr-only">{allowed ? ", allowed" : ", unavailable"}</span>
            </PolicyToken>;
          })}</dd>
          <dt>Agent network</dt>
          <dd>
            {LOCKED_DOWN_MODES.map(mode => {
              const allowed = policy.executionModes.includes(mode);
              const enabled = allowed ? policy.agentNetworkByMode[mode] : undefined;
              return <PolicyToken key={mode} enabled={enabled}>
                {MODE_LABELS[mode]} {enabled === undefined ? "n/a" : enabled ? "on" : "off"}
              </PolicyToken>;
            })}
            {fullAccess ? <PolicyToken caution>Full Access unrestricted</PolicyToken> : null}
          </dd>
          <dt>Approvals</dt>
          <dd>{policy.approvals === "never" ? <><span>Never ask</span>
            <span className="host-policy__note">Commands that need approval fail instead of waiting.</span></> : "Ask, as on a desktop"}</dd>
          <dt>OpenAI provider</dt>
          <dd>{policy.codexOpenAiProviderEnabled ? "Built-in on" : <><span>Off</span>
            <span className="host-policy__note">New threads use a configured model provider.</span></>}</dd>
          <dt>Federation role</dt>
          <dd>{roleLabel(policy.effectiveRole)}
            {policy.federationRole !== policy.effectiveRole ? <span className="host-policy__note">
              The operator configured Full member. Its gateway restricts the Outpost to Contained.
            </span> : null}
          </dd>
        </dl>
      ) : (
        <p className="host-policy__fallback">{pending ? "Reading host policy…" : !supported
          ? "This instance’s version doesn’t share host policy." : !connected ? "Connect to read host policy." : "Host policy is unavailable."}</p>
      )}
    </div>
  );
}
