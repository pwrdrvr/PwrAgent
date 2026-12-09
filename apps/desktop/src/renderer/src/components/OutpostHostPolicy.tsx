import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { FederationPeerRole, OutpostHostPolicyFacts } from "@pwragent/shared/contracts/federation";
import { CheckIcon, LockIcon, ServerIcon, ShieldIcon } from "../icons";
import type { DesktopApi } from "../lib/desktop-api";
import { formatRelativeTime } from "../features/navigation/thread-time";

const MODE_LABELS = { default: "Default", auto: "Auto", "full-access": "Full Access" } as const;
const LOCKED_DOWN_MODES = ["default", "auto"] as const;

type PolicyRead = { policy: OutpostHostPolicyFacts | null; requestKey: object; reportedAt: number };

export function useOutpostHostPolicy(props: {
  read?: DesktopApi["readOutpostHostPolicy"];
  instanceId: string;
  connected: boolean;
  supported: boolean;
  connectedAt?: number;
  role?: FederationPeerRole;
  viewerRole?: FederationPeerRole;
  refreshNonce?: number;
}) {
  const { read, instanceId, connected, supported, connectedAt, role, viewerRole, refreshNonce } = props;
  const authorized = viewerRole !== "contained";
  const canRead = Boolean(read && supported && connected && authorized);
  // Returning to the same role after an intervening change starts a fresh read.
  const requestKey = useMemo(() => ({ instanceId, connectedAt, role, viewerRole, supported }),
    [instanceId, connectedAt, role, viewerRole, supported]);
  const [result, setResult] = useState<PolicyRead>();
  useEffect(() => {
    if (!read || !canRead) return;
    let active = true;
    void read({ instanceId: requestKey.instanceId }).then(
      ({ policy }) => { if (active) setResult({ policy, requestKey, reportedAt: Date.now() }); },
      () => { if (active) setResult({ policy: null, requestKey, reportedAt: Date.now() }); },
    );
    return () => { active = false; };
  }, [read, canRead, requestKey, refreshNonce]);

  const current = supported && authorized && result?.requestKey === requestKey ? result : undefined;
  return { policy: current?.policy ?? null, reportedAt: current?.reportedAt, authorized, pending: canRead && !current };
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
        {policy.federationRole === "full" && policy.effectiveRole === "contained" ? "Contained by gateway" : roleLabel(policy.effectiveRole)}
      </span>
      {policy.executionModes.includes("full-access") ? <span className="outpost-badge outpost-badge--caution">Full Access allowed</span> : null}
    </span>
  );
}

function PolicyToken({ enabled, caution, children }: { enabled?: boolean; caution?: boolean; children: ReactNode }) {
  return (
    <span className="host-policy__token" data-on={enabled ?? "na"} data-tone={caution ? "caution" : undefined}>
      {enabled === true ? <CheckIcon size={11} /> : enabled === false ? <span aria-hidden="true">–</span> : null}
      {children}
    </span>
  );
}

export function OutpostHostPolicy({ label, policy, pending, connected, supported, authorized, reportedAt }: {
  label: string;
  policy: OutpostHostPolicyFacts | null;
  pending?: boolean;
  connected: boolean;
  supported: boolean;
  authorized: boolean;
  reportedAt?: number;
}) {
  const fullAccess = policy?.executionModes.includes("full-access");
  return (
    <div className="host-policy" role="group" aria-label={`Host policy for ${label}`} aria-busy={pending || undefined}>
      <p className="host-policy__head">
        Host policy
        {policy ? <span className="host-policy__source"><LockIcon size={10} />{connected ? "Reported by the Outpost · read-only"
          : `Last reported · ${formatRelativeTime(reportedAt)} · offline`}</span> : null}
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
          <dt>Its federation role</dt>
          <dd>{roleLabel(policy.effectiveRole)}
            {policy.federationRole === "full" && policy.effectiveRole === "contained" ? <span className="host-policy__note">
              Configured as Full member. The gateway it joined through limits it to Contained.
            </span> : null}
          </dd>
        </dl>
      ) : (
        <p className="host-policy__fallback">{pending ? "Reading host policy…" : !supported
          ? "This instance’s version doesn’t share host policy." : !authorized ? "Full viewer access is required."
          : !connected ? "Connect to read host policy." : "Host policy is unavailable."}</p>
      )}
    </div>
  );
}
