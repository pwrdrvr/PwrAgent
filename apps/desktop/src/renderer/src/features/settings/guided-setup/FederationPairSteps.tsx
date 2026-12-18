import {
  useId,
  useMemo,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { renderSVG } from "uqr";
import type {
  FederationEndpointStatus,
  FederationPairCandidate,
  FederationPairingSessionSnapshot,
  FederationPeerRole,
  FederationTailscaleAppVariant,
  FederationTailscaleDeviceState,
  FederationTailscaleDiagnosticCode,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import {
  formatPairingCodeInputWithCaret,
  parseFederationPairingUri,
  spellPairingCodeForAria,
} from "@pwragent/shared/federation-pairing";
import { PendingSpinner } from "../../../components/PendingSpinner";
import { Select } from "../../../components/Select";
import {
  describeFailedEndpoints,
  evaluateServeChoiceAvailability,
  formatClientEndpointRouteLabel,
  formatCountdownMmSs,
  formatRoleLabel,
  formatRouteLabelForConnection,
  hostSessionStatusView,
  type FederationPairHostRouteChoice,
  type HostPairAddressRow,
  type JoinClaimErrorView,
} from "./federation-pair-flow";

const ACCESS_ROLE_OPTIONS = [
  { value: "contained", label: "Contained" },
  { value: "full", label: "Full access" },
];

export function HostRouteStep(props: {
  mode: string;
  currentGatewayLabel?: string;
  listenPort: number;
  tailscaleStatus?: FederationTailscaleStatus;
  routeChoice: FederationPairHostRouteChoice;
  onSelectRoute: (choice: FederationPairHostRouteChoice) => void;
  permissionRole: FederationPeerRole;
  onChangeRole: (role: FederationPeerRole) => void;
  error?: { message: string; offerDirectFallback?: boolean };
  onUseDirectInstead?: () => void;
}) {
  const serveAvail = evaluateServeChoiceAvailability(props.tailscaleStatus);
  const serveHintRef = useRef<HTMLParagraphElement>(null);
  const directCardRef = useRef<HTMLButtonElement>(null);
  const serveCardRef = useRef<HTMLButtonElement>(null);
  const routeGroupLabelId = useId();
  const serveHintId = useId();

  const handleRadioKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    current: FederationPairHostRouteChoice,
  ) => {
    if (
      event.key === "ArrowRight"
      || event.key === "ArrowDown"
      || event.key === "ArrowLeft"
      || event.key === "ArrowUp"
    ) {
      event.preventDefault();
      const next: FederationPairHostRouteChoice =
        current === "direct" ? "serve" : "direct";
      if (next === "direct") {
        props.onSelectRoute("direct");
        directCardRef.current?.focus();
      } else if (serveAvail.ready) {
        props.onSelectRoute("serve");
        serveCardRef.current?.focus();
      } else {
        serveCardRef.current?.focus();
      }
      return;
    }
    if ((event.key === " " || event.key === "Enter") && current === "serve" && !serveAvail.ready) {
      event.preventDefault();
      serveHintRef.current?.focus();
    }
  };

  return (
    <>
      <h2 className="guided-setup__title">Let another computer connect to this one</h2>
      <p className="guided-setup__sub">
        {props.mode === "client"
          ? `PwrAgent keeps this computer's connection to ${props.currentGatewayLabel || "its gateway"} and also lets other computers connect (dual). It shows a code to type on the other computer.`
          : "PwrAgent turns this computer into a gateway and shows a code. Type the code on the other computer to connect."}
      </p>

      <div className="pair-group">
        <span id={routeGroupLabelId} className="pair-group__label">
          How the other computer reaches this one
        </span>
        <div
          className="guided-setup__choices guided-setup__choices--2"
          role="radiogroup"
          aria-labelledby={routeGroupLabelId}
        >
          <button
            ref={directCardRef}
            type="button"
            role="radio"
            aria-checked={props.routeChoice === "direct"}
            tabIndex={props.routeChoice === "direct" ? 0 : -1}
            className={`guided-setup__choice${props.routeChoice === "direct" ? " is-selected" : ""}`}
            onClick={() => props.onSelectRoute("direct")}
            onKeyDown={(event) => handleRadioKeyDown(event, "direct")}
          >
            <span className="guided-setup__choice-badge">Recommended</span>
            <span className="guided-setup__choice-eyebrow">Direct over tailnet</span>
            <span className="guided-setup__choice-title">Tailnet and local network</span>
            <p className="guided-setup__choice-desc">
              Listens on 0.0.0.0:{props.listenPort}. Computers on your tailnet or this local network can reach it.
            </p>
            <p className="guided-setup__choice-hint">
              Each one still needs a code or invite. macOS may ask whether PwrAgent can accept incoming connections.
            </p>
          </button>

          <button
            ref={serveCardRef}
            type="button"
            role="radio"
            aria-checked={props.routeChoice === "serve"}
            aria-disabled={!serveAvail.ready || undefined}
            aria-describedby={!serveAvail.ready ? serveHintId : undefined}
            tabIndex={props.routeChoice === "serve" ? 0 : -1}
            className={`guided-setup__choice${props.routeChoice === "serve" ? " is-selected" : ""}${!serveAvail.ready ? " is-unavailable" : ""}`}
            onClick={() => {
              if (serveAvail.ready) {
                props.onSelectRoute("serve");
              } else {
                serveHintRef.current?.focus();
              }
            }}
            onKeyDown={(event) => handleRadioKeyDown(event, "serve")}
          >
            <span className="guided-setup__choice-eyebrow">Tailscale Serve</span>
            <span className="guided-setup__choice-title">Tailnet only</span>
            <p className="guided-setup__choice-desc">
              Keeps PwrAgent on 127.0.0.1 and gives it a private https address on your tailnet.
            </p>
            <p
              id={serveHintId}
              ref={serveHintRef}
              tabIndex={!serveAvail.ready ? -1 : undefined}
              className="guided-setup__choice-hint"
            >
              {serveAvail.ready ? serveAvail.hint : serveAvail.reason}
            </p>
          </button>
        </div>
      </div>

      <div className="pair-group">
        <span className="pair-group__label">What it can do here</span>
        <Select
          className="settings-select"
          aria-label="Access for the new computer"
          value={props.permissionRole}
          options={ACCESS_ROLE_OPTIONS}
          onChange={(next) => {
            if (next === "full" || next === "contained") {
              props.onChangeRole(next);
            }
          }}
        />
        <p className="pair-group__help">
          Contained computers can talk with their own users but can&apos;t reach your other computers. Change it later in Instances.
        </p>
      </div>

      {props.error ? (
        <div className="pair-group">
          <div className="pair-status pair-status--err" role="alert">
            <span>{props.error.message}</span>
            {props.error.offerDirectFallback && props.onUseDirectInstead ? (
              <button
                type="button"
                className="button button--secondary"
                onClick={props.onUseDirectInstead}
              >
                Use Direct instead
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

export function HostCodeStep(props: {
  session: FederationPairingSessionSnapshot | null;
  remainingMs: number;
  claimedElapsedMs: number;
  countdownAnnouncement?: string;
  tailscaleStatus?: FederationTailscaleStatus;
  addresses: readonly HostPairAddressRow[];
  checkedAtText?: string;
  remoteConfirmationNote?: string;
  pairingUri?: string;
  qrOpen?: boolean;
  onToggleQr?: () => void;
  copiedKey?: string;
  onCopy: (key: string, value: string) => void;
  onNewCode: () => void;
  permissionRole: FederationPeerRole;
  onChangeRole: (role: FederationPeerRole) => void;
  roleUpdating: boolean;
  fallbackOpen: boolean;
  fullInvite?: string;
  copyCodeBtnRef: RefObject<HTMLButtonElement | null>;
  error?: string;
}) {
  const qrPanelId = useId();
  const statusView = hostSessionStatusView({
    session: props.session,
    claimedElapsedMs: props.claimedElapsedMs,
  });
  const formattedCode = props.session?.formattedCode ?? "····-····";
  const [leftGroup = "····", rightGroup = "····"] = formattedCode.split("-");
  const codeAria = props.session
    ? spellPairingCodeForAria(props.session.code || props.session.formattedCode)
    : "Generating pairing code";
  const statusClass =
    statusView.tone === "default"
      ? "pair-status"
      : `pair-status pair-status--${statusView.tone}`;

  const qrImageSrc = useMemo(() => {
    if (!props.qrOpen || !props.pairingUri || statusView.codeVoid) {
      return undefined;
    }
    return `data:image/svg+xml,${encodeURIComponent(renderSVG(props.pairingUri, { border: 4 }))}`;
  }, [props.qrOpen, props.pairingUri, statusView.codeVoid]);

  const primaryAddress = props.addresses[0]?.address;

  const renderProbeChip = (probe: HostPairAddressRow["probe"]) => {
    if (!probe) return null;
    if (probe.status === "wrong-server" || probe.remoteConfirmation?.status === "wrong-server") {
      return <span className="settings-card__chip settings-card__chip--err">Wrong server</span>;
    }
    if (probe.remoteConfirmation?.status === "verified") {
      return <span className="settings-card__chip settings-card__chip--ok">Verified remotely</span>;
    }
    if (probe.status === "verified") {
      return <span className="settings-card__chip settings-card__chip--ok">Verified here</span>;
    }
    return <span className="settings-card__chip settings-card__chip--warn">Not answering</span>;
  };

  return (
    <>
      <h2 className="guided-setup__title">Type this code on the other computer</h2>
      <p className="guided-setup__sub">
        In PwrAgent there: <strong>Settings → Federation → Enter a pairing code</strong>.
      </p>

      <div className="pair-group">
        <div className="pair-code">
          <span
            className={`pair-code__value${statusView.codeVoid ? " is-void" : ""}`}
            aria-label={codeAria}
          >
            {leftGroup}
            <span className="pair-code__dash" aria-hidden="true">-</span>
            {rightGroup}
          </span>
          {!statusView.codeVoid && props.session ? (
            <div className="pair-code__actions">
              <button
                ref={props.copyCodeBtnRef}
                type="button"
                className="button button--secondary tailscale-copy"
                onClick={() => props.onCopy("code", props.session!.formattedCode)}
              >
                {props.copiedKey === "code" ? "Copied" : "Copy code"}
              </button>
              {props.pairingUri && props.onToggleQr ? (
                <button
                  type="button"
                  className="button button--secondary tailscale-copy"
                  aria-expanded={props.qrOpen === true}
                  aria-controls={qrPanelId}
                  onClick={props.onToggleQr}
                >
                  {props.qrOpen ? "Hide QR code" : "Show QR code"}
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="pair-code__meta">
            <span className="pair-code__timer" aria-live="off">
              {statusView.codeVoid
                ? "Not active"
                : `Expires in ${formatCountdownMmSs(props.remainingMs)}`}
            </span>
            <span>Works once</span>
          </div>
        </div>

        {qrImageSrc && props.pairingUri ? (
          <div id={qrPanelId} className="pair-qr">
            <img
              className="pair-qr__img"
              src={qrImageSrc}
              alt={`QR code for pairing with ${primaryAddress ?? "this computer"}`}
              width={148}
              height={148}
            />
            <div className="pair-qr__body">
              <p className="pair-group__help">
                Scan with another device or open the pairing link on another computer to prefill this address and code.
              </p>
              <button
                type="button"
                className="button button--secondary tailscale-copy"
                onClick={() => props.onCopy("pair-link", props.pairingUri!)}
              >
                {props.copiedKey === "pair-link" ? "Copied" : "Copy link"}
              </button>
            </div>
          </div>
        ) : null}

        <div className={statusClass} role="status">
          {statusView.spinner ? <PendingSpinner pairing="paired" size="sm" /> : null}
          <span>
            {statusView.lead ? <><strong>{statusView.lead}</strong>{" "}</> : null}
            {statusView.text}
            {props.countdownAnnouncement && !statusView.codeVoid
              ? ` (${props.countdownAnnouncement})`
              : ""}
          </span>
          {statusView.showNewCode ? (
            <button
              type="button"
              className="button button--secondary"
              onClick={props.onNewCode}
            >
              New code
            </button>
          ) : null}
        </div>
      </div>

      {props.error ? (
        <div className="pair-group">
          <div className="pair-status pair-status--err" role="alert">
            <span>{props.error}</span>
          </div>
        </div>
      ) : null}

      <div className="pair-group">
        <span className="pair-group__label">It finds this computer as</span>
        <p className="pair-group__help">
          {props.tailscaleStatus?.connected && props.tailscaleStatus.hostName ? (
            <>
              On your tailnet it appears as <strong>{props.tailscaleStatus.hostName}</strong>. If it can&apos;t list devices, type one of these:
            </>
          ) : (
            "Type one of these on the other computer:"
          )}
        </p>
        {props.addresses.length > 0 ? (
          <ul className="pair-addresses">
            {props.addresses.map((row) => (
              <li key={row.id}>
                <code>{row.address}</code>
                <span className="settings-source">{row.routeLabel}</span>
                {renderProbeChip(row.probe)}
                <button
                  type="button"
                  className="button button--secondary tailscale-copy"
                  onClick={() => props.onCopy(`addr:${row.id}`, row.address)}
                >
                  {props.copiedKey === `addr:${row.id}` ? "Copied" : "Copy"}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {props.checkedAtText || props.remoteConfirmationNote ? (
          <p className="tailscale-route__verify">
            {props.remoteConfirmationNote
              ? props.remoteConfirmationNote
              : `Checked from this computer at ${props.checkedAtText}. A firewall can still block other computers; the connection itself is the final check.`}
          </p>
        ) : null}
      </div>

      <div className="pair-group">
        <span className="pair-group__label">Access</span>
        <Select
          className="settings-select"
          aria-label="Access for the new computer"
          value={props.permissionRole}
          disabled={props.roleUpdating || props.session?.state !== "open"}
          options={ACCESS_ROLE_OPTIONS}
          onChange={(next) => {
            if (next === "full" || next === "contained") {
              props.onChangeRole(next);
            }
          }}
        />
      </div>

      {props.fallbackOpen ? (
        <div className="pair-fallback">
          <p className="pair-group__help">
            For Outpost, SSH, or a computer that can&apos;t reach this one yet. Paste it under Federation → Pairing → Full invites. It carries the same one-time enrollment as the code.
          </p>
          <div>
            <button
              type="button"
              className="button button--secondary"
              disabled={!props.fullInvite || statusView.codeVoid}
              onClick={() => {
                if (props.fullInvite) {
                  props.onCopy("full-invite", props.fullInvite);
                }
              }}
            >
              {props.copiedKey === "full-invite" ? "Copied" : "Copy full invite"}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function HostConnectedStep(props: {
  session: FederationPairingSessionSnapshot;
}) {
  const peer = props.session.enrolledPeer;
  const label = peer?.label || "The other computer";
  const roleLabel = formatRoleLabel(peer?.permissionRole ?? props.session.permissionRole);
  const routeLabel = formatRouteLabelForConnection({
    via: peer?.via,
    remoteAddress: peer?.remoteAddress,
  });
  const facts = [roleLabel, routeLabel, peer?.remoteAddress]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="pair-done">
      <h2 className="pair-done__line">
        <span className="tailscale-mark tailscale-mark--ok" aria-hidden="true" />
        <span>{label} is connected</span>
      </h2>
      <p className="pair-done__facts">{facts}</p>
      <p className="guided-setup__sub">
        It&apos;s listed under Federation → Instances, where you can change its access or remove it.
      </p>
    </div>
  );
}

export function JoinInputStep(props: {
  loadingCandidates: boolean;
  candidates: readonly FederationPairCandidate[];
  offlineCount: number;
  tailnetName?: string;
  unavailable?: {
    deviceState: FederationTailscaleDeviceState;
    diagnosticCode?: FederationTailscaleDiagnosticCode;
    appVariant?: FederationTailscaleAppVariant;
  };
  selectedCandidateId: string | "manual" | undefined;
  onSelectCandidate: (id: string | "manual") => void;
  onRefreshCandidates: () => void;
  manualAddress: string;
  onChangeManualAddress: (value: string) => void;
  codeValue: string;
  onChangeCode: (value: string, hadAmbiguous: boolean) => void;
  onPasteFullInvite: (invite: string) => void;
  onPastePairingUri?: (parsed: { host: string; code: string }) => void;
  prefilledFromLink?: boolean;
  onSubmit: () => void;
  ambiguousCharWarning: boolean;
  error?: JoinClaimErrorView;
  fallbackOpen: boolean;
  fullInviteText: string;
  onChangeFullInviteText: (value: string) => void;
  deviceListRef: RefObject<HTMLDivElement | null>;
  addressInputRef: RefObject<HTMLInputElement | null>;
  codeInputRef: RefObject<HTMLInputElement | null>;
  fallbackTextareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const computerLabelId = useId();
  const codeHelpId = useId();
  const codeErrorId = useId();
  const computerErrorId = useId();
  const fallbackLabelId = useId();

  const tailscaleReadable = !props.unavailable;
  const tailscaleBlocked = props.unavailable?.deviceState === "cli-blocked";
  const showManualAddressInput =
    !tailscaleReadable || props.selectedCandidateId === "manual";

  const radioIds: Array<string | "manual"> = [
    ...props.candidates.map((c) => c.id),
    "manual",
  ];
  const activeRadioId = props.selectedCandidateId ?? radioIds[0];

  const focusRadioAt = (index: number) => {
    const list = props.deviceListRef.current;
    if (!list) return;
    const buttons = list.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons[index]?.focus();
  };

  const handleDeviceKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      const nextIdx = (index + 1) % radioIds.length;
      props.onSelectCandidate(radioIds[nextIdx]!);
      focusRadioAt(nextIdx);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      const prevIdx = (index - 1 + radioIds.length) % radioIds.length;
      props.onSelectCandidate(radioIds[prevIdx]!);
      focusRadioAt(prevIdx);
    } else if (event.key === "Home") {
      event.preventDefault();
      props.onSelectCandidate(radioIds[0]!);
      focusRadioAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      const last = radioIds.length - 1;
      props.onSelectCandidate(radioIds[last]!);
      focusRadioAt(last);
    }
  };

  const handleCodeInput = (raw: string, inputEl: HTMLInputElement) => {
    const parsedUri = parseFederationPairingUri(raw);
    if (parsedUri && props.onPastePairingUri) {
      props.onPastePairingUri({
        host: parsedUri.host,
        code: parsedUri.formattedCode,
      });
      return;
    }
    const caret = inputEl.selectionStart ?? raw.length;
    const formatted = formatPairingCodeInputWithCaret(raw, caret);
    if (formatted.kind === "invite") {
      inputEl.value = "";
      props.onPasteFullInvite(formatted.invite);
      return;
    }
    props.onChangeCode(formatted.value, formatted.hadAmbiguousChar);
    const nextCaret = formatted.caret;
    requestAnimationFrame(() => {
      try {
        inputEl.setSelectionRange(nextCaret, nextCaret);
      } catch {
        // Ignore if input unmounted or unsupported.
      }
    });
  };

  const codeErrorText =
    props.error?.field === "code"
      ? props.error.message
      : props.ambiguousCharWarning
        ? "Codes don't use 0, 1, I or O. Check the code on the other computer."
        : undefined;
  const codeErrorTone =
    props.error?.field === "code" ? props.error.tone : "warn";

  return (
    <>
      <h2 className="guided-setup__title">Connect to another computer</h2>
      <p className="guided-setup__sub">
        Pick the computer that&apos;s showing a pairing code, then type the code.
      </p>

      {props.prefilledFromLink ? (
        <div className="pair-group">
          <div className="pair-status" role="status">
            <span>
              Prefilled from a pairing link. Confirm the computer and code below, then select Connect.
            </span>
          </div>
        </div>
      ) : null}

      <div className="pair-group">
        <span id={computerLabelId} className="pair-group__label">
          Computer
        </span>

        {tailscaleReadable ? (
          <div className="pair-devices-wrap">
            {props.loadingCandidates ? (
              <div className="pair-devices">
                <div className="pair-devices__foot">
                  <PendingSpinner pairing="paired" size="sm" /> Looking for computers on your tailnet…
                </div>
              </div>
            ) : (
              <div className="pair-devices">
                <div
                  ref={props.deviceListRef}
                  className="pair-devices__group"
                  role="radiogroup"
                  aria-labelledby={computerLabelId}
                >
                  {props.candidates.map((candidate, index) => {
                    const selected = props.selectedCandidateId === candidate.id;
                    const subParts = [candidate.dnsName || candidate.ipv4, candidate.os]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <div key={candidate.id} className="pair-devices__item">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          tabIndex={activeRadioId === candidate.id ? 0 : -1}
                          className="pair-device"
                          onClick={() => props.onSelectCandidate(candidate.id)}
                          onKeyDown={(event) => handleDeviceKeyDown(event, index)}
                        >
                          <span className="pair-device__radio" aria-hidden="true" />
                          <span className="pair-device__name">{candidate.hostName}</span>
                          {subParts ? (
                            <span className="pair-device__sub">{subParts}</span>
                          ) : null}
                          {candidate.showingCode ? (
                            <span className="pair-device__badge">Showing a code</span>
                          ) : null}
                        </button>
                      </div>
                    );
                  })}
                  <div className="pair-devices__item">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={props.selectedCandidateId === "manual"}
                      tabIndex={activeRadioId === "manual" ? 0 : -1}
                      className="pair-device pair-device--other"
                      onClick={() => props.onSelectCandidate("manual")}
                      onKeyDown={(event) =>
                        handleDeviceKeyDown(event, props.candidates.length)
                      }
                    >
                      <span className="pair-device__radio" aria-hidden="true" />
                      <span className="pair-device__name">Type an address instead</span>
                      <span className="pair-device__sub">
                        A local network address, or a computer not on this tailnet
                      </span>
                    </button>
                  </div>
                </div>
                <div className="pair-devices__foot">
                  <span>
                    Online devices on {props.tailnetName || "your tailnet"}, read from Tailscale on this computer just now.
                    {props.offlineCount > 0
                      ? ` ${props.offlineCount} offline ${props.offlineCount === 1 ? "device" : "devices"} hidden.`
                      : ""}{" "}
                    Nothing is saved.{" "}
                  </span>
                  <button
                    type="button"
                    className="pair-link"
                    onClick={props.onRefreshCandidates}
                  >
                    Refresh
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {tailscaleBlocked ? (
          <div className="pair-status pair-status--warn">
            <span>
              {props.unavailable?.diagnosticCode === "macos-app-data-blocked"
                || props.unavailable?.appVariant === "app-store"
                ? "macOS is blocking Tailscale's status, so PwrAgent can't list your devices. Type the address shown on the other computer."
                : "PwrAgent can't read Tailscale's status, so it can't list your devices. Type the address shown on the other computer."}
            </span>
          </div>
        ) : null}

        {showManualAddressInput ? (
          <>
            <input
              ref={props.addressInputRef}
              type="text"
              className="settings-input pair-address-input"
              aria-labelledby={computerLabelId}
              aria-invalid={props.error?.field === "computer" || undefined}
              aria-describedby={
                props.error?.field === "computer" ? computerErrorId : undefined
              }
              placeholder="mac-studio, 100.101.7.23 or 192.168.1.42"
              value={props.manualAddress}
              onChange={(event) => {
                const next = event.target.value;
                const parsedUri = parseFederationPairingUri(next);
                if (parsedUri && props.onPastePairingUri) {
                  props.onPastePairingUri({
                    host: parsedUri.host,
                    code: parsedUri.formattedCode,
                  });
                  return;
                }
                props.onChangeManualAddress(next);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  props.onSubmit();
                }
              }}
            />
            <p className="pair-group__help">
              A Tailscale name, an IP address, <code>host:port</code>, or a full URL. PwrAgent adds the port.
            </p>
          </>
        ) : null}

        {props.error?.field === "computer" ? (
          <p
            id={computerErrorId}
            role="alert"
            className={`pair-error${props.error.tone === "warn" ? " pair-error--warn" : ""}`}
          >
            {props.error.message}
          </p>
        ) : null}
      </div>

      <div className="pair-group">
        <label htmlFor="pair-code" className="pair-group__label">
          Pairing code
        </label>
        <input
          ref={props.codeInputRef}
          id="pair-code"
          type="text"
          className="pair-code-input"
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          inputMode="text"
          placeholder="XXXX-XXXX"
          value={props.codeValue}
          aria-invalid={props.error?.field === "code" || undefined}
          aria-describedby={
            codeErrorText ? `${codeHelpId} ${codeErrorId}` : codeHelpId
          }
          onChange={(event) => handleCodeInput(event.target.value, event.currentTarget)}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text");
            if (pasted.trim().toLowerCase().startsWith("pwragent-federation:")) {
              event.preventDefault();
              props.onPasteFullInvite(pasted.trim());
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              props.onSubmit();
            }
          }}
        />
        <p id={codeHelpId} className="pair-group__help">
          8 letters and numbers, shown on the other computer. Case doesn&apos;t matter.
        </p>
        {codeErrorText ? (
          <p
            id={codeErrorId}
            role="alert"
            className={`pair-error${codeErrorTone === "warn" ? " pair-error--warn" : ""}`}
          >
            {codeErrorText}
          </p>
        ) : null}
      </div>

      {props.fallbackOpen ? (
        <div className="pair-fallback">
          <label htmlFor={fallbackLabelId} className="pair-group__label">
            Full invite
          </label>
          <textarea
            ref={props.fallbackTextareaRef}
            id={fallbackLabelId}
            className="settings-input settings-input--multiline"
            rows={3}
            placeholder="pwragent-federation:..."
            value={props.fullInviteText}
            onChange={(event) => props.onChangeFullInviteText(event.target.value)}
          />
          {props.error?.field === "fallback" ? (
            <p
              role="alert"
              className={`pair-error${props.error.tone === "warn" ? " pair-error--warn" : ""}`}
            >
              {props.error.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {props.error?.field === "footer" ? (
        <div className="pair-group">
          <div className="pair-status pair-status--err" role="alert">
            <span>{props.error.message}</span>
          </div>
        </div>
      ) : null}
    </>
  );
}

export function JoinConnectingStep(props: {
  hostLabel: string;
  stage: "finding" | "found" | "code-accepted" | "connecting";
  foundHostDisplay?: string;
  viaFullInvite?: boolean;
}) {
  const step1State = props.stage === "finding" ? "now" : "done";
  const step2State =
    props.stage === "finding"
      ? "pending"
      : props.stage === "found"
        ? "now"
        : "done";
  const step3State =
    props.stage === "connecting" || props.stage === "code-accepted"
      ? "now"
      : "pending";

  const markFor = (state: "done" | "now" | "pending") =>
    state === "done" ? "DONE" : state === "now" ? "NOW" : "NEXT";

  return (
    <>
      <h2 className="guided-setup__title">Connecting to {props.hostLabel}</h2>
      <ul className="pair-progress">
        {!props.viaFullInvite && <li className={`is-${step1State}`}>
          <span>{markFor(step1State)}</span>
          <span>
            {props.foundHostDisplay
              ? `Found PwrAgent at ${props.foundHostDisplay}`
              : `Looking for PwrAgent at ${props.hostLabel}…`}
          </span>
        </li>}
        <li className={`is-${step2State}`}>
          <span>{markFor(step2State)}</span>
          <span>{props.viaFullInvite ? "Invite imported" : "Code accepted"}</span>
        </li>
        <li className={`is-${step3State}`}>
          <span>{markFor(step3State)}</span>
          <span>Connecting securely…</span>
        </li>
      </ul>
    </>
  );
}

export function JoinConnectedStep(props: {
  gatewayLabel: string;
  permissionRole?: FederationPeerRole;
  endpoint?: string;
}) {
  const routeLabel = formatClientEndpointRouteLabel(props.endpoint);
  const facts = [routeLabel, props.endpoint].filter(Boolean).join(" · ");
  const accessLabel = props.permissionRole
    ? formatRoleLabel(props.permissionRole)
    : undefined;

  return (
    <div className="pair-done">
      <h2 className="pair-done__line">
        <span className="tailscale-mark tailscale-mark--ok" aria-hidden="true" />
        <span>Connected to {props.gatewayLabel}</span>
      </h2>
      {facts ? <p className="pair-done__facts">{facts}</p> : null}
      <p className="guided-setup__sub">
        {accessLabel ? (
          <>
            {props.gatewayLabel} set this computer&apos;s access to <strong>{accessLabel}</strong>. Its threads now appear in your thread list.
          </>
        ) : (
          "Its threads now appear in your thread list."
        )}
      </p>
    </div>
  );
}

export function JoinPairedNotConnectedStep(props: {
  gatewayLabel: string;
  foundHostDisplay?: string;
  endpointStatuses?: readonly FederationEndpointStatus[];
  helloReachedHost: boolean;
  fullInvite?: "pending" | "enrolled";
}) {
  const failed = describeFailedEndpoints(props.endpointStatuses);
  const pending = props.fullInvite === "pending";
  const unauthorized = pending && failed.some(row =>
    row.url.startsWith("wss://") && /\b401\b/.test(row.detail));
  return (
    <>
      <h2 className="guided-setup__title">
        {pending ? "Enrollment pending" : `Paired with ${props.gatewayLabel}, not connected yet`}
      </h2>
      <p className="guided-setup__sub">
        {pending
          ? "This computer saved the invite. Pairing finishes when the gateway accepts it."
          : "This computer is enrolled. The secure connection hasn't opened yet."}
      </p>
      {unauthorized && <p className="guided-setup__sub">
        If this gateway uses Cloudflare Access, open PwrAgent Connect → Enter Cloudflare credentials manually.
        Confirm the address with the gateway owner, enter it under Cloudflare endpoint, turn on Access sign-in,
        then choose Save edge policy and sign in.
      </p>}
      <ul className="pair-progress">
        {props.fullInvite ? (
          <li className="is-done">
            <span>DONE</span>
            <span>Invite imported</span>
          </li>
        ) : (
          <>
            <li className="is-done">
              <span>DONE</span>
              <span>
                Found PwrAgent at {props.foundHostDisplay || props.gatewayLabel}
              </span>
            </li>
            <li className="is-done">
              <span>DONE</span>
              <span>Code accepted</span>
            </li>
          </>
        )}
        {failed.map((row) => (
          <li key={row.url} className="is-fail">
            <span>FAIL</span>
            <span>
              <code>{row.url}</code> — {row.detail}
            </span>
          </li>
        ))}
      </ul>
      {props.helloReachedHost ? (
        <div className="pair-group">
          <div className="pair-status pair-status--warn">
            <span>
              The pairing check reached {props.gatewayLabel}, so a firewall on {props.gatewayLabel} may be blocking long-lived connections. Check Federation → Connection there.
            </span>
          </div>
        </div>
      ) : null}
    </>
  );
}
