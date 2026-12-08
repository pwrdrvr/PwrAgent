import type {
  AcpAgentSettingsEntry,
  BackendSummary,
} from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { PwrAgentProfilesState } from "../../../lib/usePwrAgentProfiles";
import type { ClaudeSignInControls } from "../../notifications/useClaudeSignIn";
import type { DesktopSettingsState } from "../useDesktopSettings";
import { AgentSetupFlow } from "./AgentSetupFlow";
import { CodexProfilesFlow } from "./CodexProfilesFlow";
import { FederationPairHostFlow } from "./FederationPairHostFlow";
import { FederationPairJoinFlow } from "./FederationPairJoinFlow";
import type { GuidedSetupRequest } from "./GuidedSetupLauncher";
import { MessagingSetupFlow } from "./MessagingSetupFlow";
import "./guided-setup.css";

/** The guided flow Settings has open, one at a time. */
export function GuidedSetupDialog(props: {
  request: GuidedSetupRequest;
  settings: DesktopSettingsState;
  desktopApi?: DesktopApi;
  profiles?: PwrAgentProfilesState;
  claudeSignIn?: ClaudeSignInControls;
  acpAgents?: readonly AcpAgentSettingsEntry[];
  cachedBackends?: readonly BackendSummary[];
  onClose: () => void;
  onFocusFederationSection?: (sub: string) => void;
}) {
  const { request } = props;
  if (request.flow === "agents") {
    return (
      <AgentSetupFlow
        settings={props.settings}
        desktopApi={props.desktopApi}
        claudeSignIn={props.claudeSignIn}
        initialAcpEntries={props.acpAgents}
        initialBackends={props.cachedBackends}
        entryAgent={request.agent}
        onClose={props.onClose}
      />
    );
  }
  if (request.flow === "codex-profiles") {
    return (
      <CodexProfilesFlow
        desktopApi={props.desktopApi}
        profiles={props.profiles}
        onClose={props.onClose}
      />
    );
  }
  if (request.flow === "federation-pair-host") {
    return (
      <FederationPairHostFlow
        settings={props.settings}
        desktopApi={props.desktopApi}
        startAt={request.startAt}
        onClose={props.onClose}
        onFocusPairingSection={() => props.onFocusFederationSection?.("pairing")}
      />
    );
  }
  if (request.flow === "federation-pair-join") {
    return (
      <FederationPairJoinFlow
        key={request.prefill ? `${request.prefill.host}:${request.prefill.code}` : "join"}
        settings={props.settings}
        desktopApi={props.desktopApi}
        initialPrefill={request.prefill}
        onClose={props.onClose}
        onOpenConnectionSection={() => props.onFocusFederationSection?.("connection")}
      />
    );
  }
  return (
    <MessagingSetupFlow
      settings={props.settings}
      desktopApi={props.desktopApi}
      entryProvider={request.provider}
      onClose={props.onClose}
    />
  );
}
