import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ConfigureFederationObservabilityResult } from "@pwragent/shared/contracts/federation-tools";
import type {
  DesktopObservabilitySettingsSnapshot,
  DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import {
  describeOtlpEndpointRejection,
  normalizeOtlpEndpoint,
  OTLP_COLLECTOR_PRESETS,
  OTLP_EXPORT_ENDPOINT_ENV,
  OTLP_EXPORT_INTERVAL_DEFAULT_MS,
  type OtlpCollectorPreset,
  type TelemetryExportStatusRequest,
} from "@pwragent/shared/otlp-export";
import type { DesktopApi } from "../../lib/desktop-api";
import type { SettingsChipTone } from "./SettingsLayout";
import {
  SegmentedField,
  SettingsField,
  SettingsSection,
  ToggleField,
} from "./SettingsLayout";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { sourceBadge } from "./settings-fields";
import "./telemetry-export-settings.css";

export type ObservabilityPatch = NonNullable<DesktopSettingsConfigPatch["observability"]>;
type TelemetryStatus = ConfigureFederationObservabilityResult;
type Collector = OtlpCollectorPreset["id"] | "custom";

/** While the card is on screen; the exporter itself runs no extra work for it. */
const STATUS_POLL_MS = 5_000;
const DEFAULT_PRESET = OTLP_COLLECTOR_PRESETS.find((preset) => preset.id === "lgtm")!;

const INTERVAL_OPTIONS = [
  { label: "5 s", value: 5_000 },
  { label: "15 s", meta: "Default", value: OTLP_EXPORT_INTERVAL_DEFAULT_MS },
  { label: "60 s", value: 60_000 },
];

const DEFAULT_SETTINGS: DesktopObservabilitySettingsSnapshot = {
  otlpEnabled: { value: false, source: "default" },
  otlpEndpoint: { value: "", source: "default" },
  otlpIntervalMs: { value: OTLP_EXPORT_INTERVAL_DEFAULT_MS, source: "default" },
};

export function collectorForEndpoint(endpoint: string): Collector {
  if (!endpoint) return DEFAULT_PRESET.id;
  return OTLP_COLLECTOR_PRESETS.find((preset) => preset.endpoint === endpoint)?.id ?? "custom";
}

function formatAgo(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

/** One line for the Status row and the card chip, from the live exporter. */
export function describeTelemetryExportStatus(
  status: TelemetryStatus | undefined,
  now: number,
): { text: string; failing: boolean; chip: string; chipKind?: SettingsChipTone } {
  const exporter = status?.otlpExporter;
  if (!exporter?.enabled) {
    return { text: "Not exporting.", failing: false, chip: "Off" };
  }
  const agent = status?.otlpSource === "runtime";
  const sent = exporter.exportedBatches ?? 0;
  const failed = exporter.failedBatches ?? 0;
  // The exporter's own count, not wall-clock timestamps: a clock that ran
  // backwards would otherwise leave a recovered collector showing as failing.
  const failing = (exporter.consecutiveFailures ?? 0) > 0;
  if (failing) {
    const where = exporter.endpoint ?? "the collector";
    const reason = exporter.lastErrorKind === "rejected"
      ? `The collector at ${where} rejected the export${exporter.lastErrorStatus ? ` (HTTP ${exporter.lastErrorStatus})` : ""}.`
      : exporter.lastErrorKind === "timeout"
        ? `The collector at ${where} did not answer in time.`
        : `No collector answered at ${where}.`;
    return {
      text: `${reason} ${failed} ${failed === 1 ? "batch" : "batches"} failed. Retrying.`,
      failing: true,
      chip: agent ? "Agent" : "Not reachable",
      chipKind: agent ? "warn" : "err",
    };
  }
  const chip = agent ? "Agent" : status?.otlpSource === "env" ? "env" : "On";
  const chipKind: SettingsChipTone = agent ? "warn" : status?.otlpSource === "env" ? "default" : "ok";
  if (exporter.lastExportAt === undefined) {
    return { text: "Waiting for the first export.", failing: false, chip, chipKind };
  }
  const counts = `${sent} ${sent === 1 ? "batch" : "batches"}${failed ? ` · ${failed} failed` : ""}`;
  return {
    text: `Sent ${formatAgo(now - exporter.lastExportAt)} · ${counts}`,
    failing: false,
    chip,
    chipKind,
  };
}

/**
 * Settings → Troubleshooting → Telemetry export. A control for the existing
 * loopback OTLP exporter: changes apply at once and persist in the profile.
 */
export function TelemetryExportSettings(props: {
  desktopApi?: DesktopApi;
  saving: boolean;
  settings?: DesktopObservabilitySettingsSnapshot;
  onChange: (patch: ObservabilityPatch) => Promise<boolean>;
}) {
  const settings = props.settings ?? DEFAULT_SETTINGS;
  const envLocked = settings.otlpEnabled.source === "env";
  const savedEndpoint = settings.otlpEndpoint.value;
  const [status, setStatus] = useState<TelemetryStatus>();
  const [now, setNow] = useState(() => Date.now());
  const [flushing, setFlushing] = useState(false);
  const [customMode, setCustomMode] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  const inputId = useId();
  const readStatus = props.desktopApi?.readTelemetryExportStatus;

  const refresh = useCallback(async (request?: TelemetryExportStatusRequest) => {
    if (!readStatus) return undefined;
    try {
      const next = await readStatus(request);
      if (alive.current) {
        setStatus(next);
        setNow(Date.now());
      }
      return next;
    } catch {
      return undefined;
    }
  }, [readStatus]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, STATUS_POLL_MS);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const agentActive = status?.otlpSource === "runtime";
  const liveEnabled = status ? status.otlpExporter.enabled : settings.otlpEnabled.value;
  const collector: Collector = customMode ? "custom" : collectorForEndpoint(savedEndpoint);
  const preset = OTLP_COLLECTOR_PRESETS.find((entry) => entry.id === collector) ?? DEFAULT_PRESET;
  const described = describeTelemetryExportStatus(status, now);
  const fieldsDisabled = props.saving || envLocked;

  /** A saved change is the operator's latest choice: it replaces an agent's. */
  const save = async (patch: ObservabilityPatch): Promise<boolean> => {
    setError(undefined);
    let saved: boolean;
    try {
      saved = await props.onChange(patch);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
    if (!saved) {
      setError("Telemetry export settings could not be saved.");
      return false;
    }
    await refresh({ endAgentSession: true });
    return true;
  };

  const commitCustom = async (raw: string) => {
    const normalized = normalizeOtlpEndpoint(raw);
    if (!normalized.ok) {
      setError(describeOtlpEndpointRejection(normalized.reason));
      return;
    }
    setDraft(undefined);
    if (normalized.endpoint !== savedEndpoint) await save({ otlpEndpoint: normalized.endpoint });
    else setError(undefined);
  };

  const sendNow = async () => {
    setFlushing(true);
    try {
      await refresh({ flushNow: true });
    } finally {
      if (alive.current) setFlushing(false);
    }
  };

  return (
    <SettingsSection
      eyebrow="Troubleshooting"
      title="Telemetry export"
      description="Send content-free metrics, traces and logs to an OpenTelemetry collector on this machine."
      chip={described.chip}
      chipKind={described.chipKind}
    >
      <div className="settings-fields">
        {agentActive ? (
          <p className="settings-telemetry__notice" role="status">
            An agent turned on export to <code>{status?.otlpExporter.endpoint}</code> for this
            session. It stops when PwrAgent quits. Changing a setting here replaces it.
          </p>
        ) : null}
        <ToggleField
          checked={liveEnabled}
          disabled={props.saving}
          label="Export telemetry"
          sub="App health, renderer, SQLite, refresh and Federation signals over OTLP/HTTP. Prompts, thread text, paths, titles and credentials are never sent. Nothing runs while this is off."
          source={sourceBadge(settings.otlpEnabled)}
          searchKeywords={["opentelemetry", "otlp", "observability", "metrics", "traces", "grafana", "aspire"]}
          lockedReason={envLocked
            ? `Set by ${OTLP_EXPORT_ENDPOINT_ENV} when PwrAgent started. Remove it and restart to manage export here.`
            : undefined}
          onChange={async (next) => {
            await save(next && !savedEndpoint
              ? { otlpEnabled: true, otlpEndpoint: DEFAULT_PRESET.endpoint }
              : { otlpEnabled: next });
          }}
        />
        <SegmentedField<Collector>
          label="Collector"
          sub="The collector's OTLP/HTTP base URL. PwrAgent posts to /v1/metrics, /v1/traces and /v1/logs."
          disabled={fieldsDisabled}
          source={sourceBadge(settings.otlpEndpoint)}
          options={[
            ...OTLP_COLLECTOR_PRESETS.map((entry) => ({
              label: entry.label,
              meta: entry.endpoint.replace(/^https?:\/\//, ""),
              value: entry.id,
            })),
            { label: "Custom", meta: "Loopback URL", value: "custom" as const },
          ]}
          value={collector}
          onChange={async (next) => {
            if (next === "custom") {
              setCustomMode(true);
              return;
            }
            setCustomMode(false);
            setDraft(undefined);
            const target = OTLP_COLLECTOR_PRESETS.find((entry) => entry.id === next);
            if (target && target.endpoint !== savedEndpoint) await save({ otlpEndpoint: target.endpoint });
          }}
        />
        {collector === "custom" ? (
          <SettingsField
            layout="stacked"
            label="Collector URL"
            labelId={`${inputId}-label`}
            sub="localhost, 127.0.0.1 or ::1 only. A remote collector needs PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE=1 at launch."
            error={error ?? (draft === undefined ? settings.otlpEndpoint.error : undefined)}
            control={
              <input
                aria-labelledby={`${inputId}-label`}
                aria-invalid={error ? true : undefined}
                autoComplete="off"
                className="settings-input settings-telemetry__url"
                disabled={fieldsDisabled}
                placeholder="http://127.0.0.1:4318"
                spellCheck={false}
                type="text"
                value={draft ?? savedEndpoint}
                onBlur={(event) => { void commitCustom(event.currentTarget.value); }}
                onChange={(event) => {
                  setDraft(event.currentTarget.value);
                  setError(undefined);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitCustom(event.currentTarget.value);
                  }
                }}
              />
            }
          />
        ) : null}
        <SegmentedField<number>
          label="Export every"
          sub="Shorter intervals make charts respond faster and send more requests."
          disabled={fieldsDisabled}
          source={sourceBadge(settings.otlpIntervalMs)}
          options={INTERVAL_OPTIONS}
          value={settings.otlpIntervalMs.value}
          onChange={async (next) => {
            await save({ otlpIntervalMs: next });
          }}
        />
        <SettingsField
          layout="trailing"
          label="Status"
          sub={liveEnabled && status?.otlpExporter.endpoint
            ? `Exporting to ${status.otlpExporter.endpoint} every ${Math.round((status.otlpExporter.intervalMs ?? OTLP_EXPORT_INTERVAL_DEFAULT_MS) / 1_000)} s.`
            : "Turn on export to see delivery."}
          error={collector !== "custom" ? error : undefined}
          control={
            <div className="settings-telemetry__status">
              <span
                aria-live="polite"
                className={`settings-telemetry__status-text${
                  described.failing ? " settings-telemetry__status-text--error" : ""
                }`}
              >
                {described.text}
              </span>
              <button
                type="button"
                className="button button--secondary"
                disabled={!liveEnabled || flushing || !readStatus}
                onClick={() => { void sendNow(); }}
              >
                Send now
              </button>
            </div>
          }
        />
        <SettingsField
          layout="stacked"
          label="Start a collector"
          sub={`Starts ${preset.label} on this machine. Then open ${preset.dashboardUrl}.${
            preset.id === "lgtm" ? " Import docs/pwragent-grafana.json for the PwrAgent dashboard." : ""
          }`}
          control={
            <div className="settings-telemetry__command">
              <SettingsCopyValue
                desktopApi={props.desktopApi}
                label="collector command"
                value={preset.command}
              />
            </div>
          }
        />
      </div>
    </SettingsSection>
  );
}
