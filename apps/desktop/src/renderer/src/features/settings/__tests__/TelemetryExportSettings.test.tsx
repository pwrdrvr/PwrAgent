import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigureFederationObservabilityResult } from "@pwragent/shared/contracts/federation-tools";
import type { DesktopObservabilitySettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import {
  describeTelemetryExportStatus,
  TelemetryExportSettings,
  type ObservabilityPatch,
} from "../TelemetryExportSettings";

afterEach(cleanup);

const NOW = 1_700_000_100_000;
const envVars = {
  endpoint: "PWRAGENT_FEDERATION_OTLP_ENDPOINT",
  intervalMs: "PWRAGENT_FEDERATION_OTLP_INTERVAL_MS",
  allowRemote: "PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE",
};
const off: ConfigureFederationObservabilityResult = {
  otlpSource: "disabled",
  otlpExporter: { enabled: false, source: "disabled" },
  envVars,
};

function exporting(
  source: ConfigureFederationObservabilityResult["otlpSource"],
  exporter: Partial<ConfigureFederationObservabilityResult["otlpExporter"]> = {},
): ConfigureFederationObservabilityResult {
  return {
    otlpSource: source,
    otlpExporter: {
      enabled: true,
      source,
      endpoint: "http://127.0.0.1:4318",
      intervalMs: 15_000,
      exportedBatches: 3,
      failedBatches: 0,
      lastExportAt: NOW - 4_000,
      ...exporter,
    },
    envVars,
  };
}

function settings(overrides: Partial<DesktopObservabilitySettingsSnapshot> = {}): DesktopObservabilitySettingsSnapshot {
  return {
    otlpEnabled: { value: false, source: "default" },
    otlpEndpoint: { value: "", source: "default" },
    otlpIntervalMs: { value: 15_000, source: "default" },
    ...overrides,
  };
}

function renderCard(options: {
  saved?: DesktopObservabilitySettingsSnapshot;
  status?: ConfigureFederationObservabilityResult;
} = {}) {
  const readTelemetryExportStatus = vi.fn(async () => options.status ?? off);
  const onChange = vi.fn(async (_patch: ObservabilityPatch) => true);
  render(
    <TelemetryExportSettings
      desktopApi={{ readTelemetryExportStatus } as unknown as DesktopApi}
      saving={false}
      settings={options.saved}
      onChange={onChange}
    />,
  );
  return { onChange, readTelemetryExportStatus };
}

describe("describeTelemetryExportStatus", () => {
  it.each([
    ["off", off, "Not exporting.", "Off"],
    ["sent", exporting("settings"), "Sent 4 s ago · 3 batches", "On"],
    ["waiting", exporting("settings", { lastExportAt: undefined, exportedBatches: 0 }), "Waiting for the first export.", "On"],
    ["unreachable", exporting("settings", { lastExportAt: undefined, lastErrorAt: NOW, lastErrorKind: "unreachable", failedBatches: 6, consecutiveFailures: 6 }),
      "No collector answered at http://127.0.0.1:4318. 6 batches failed. Retrying.", "Not reachable"],
    ["rejected", exporting("settings", { lastErrorAt: NOW, lastErrorKind: "rejected", lastErrorStatus: 404, failedBatches: 1, consecutiveFailures: 1 }),
      "The collector at http://127.0.0.1:4318 rejected the export (HTTP 404). 1 batch failed. Retrying.", "Not reachable"],
    ["agent", exporting("runtime"), "Sent 4 s ago · 3 batches", "Agent"],
    ["env", exporting("env"), "Sent 4 s ago · 3 batches", "env"],
  ] as const)("describes %s", (_name, status, text, chip) => {
    expect(describeTelemetryExportStatus(status, NOW)).toMatchObject({ text, chip });
  });

  it("treats a recovered collector as delivering again", () => {
    const recovered = exporting("settings", { lastErrorAt: NOW - 60_000, lastExportAt: NOW - 1_000, failedBatches: 2 });
    expect(describeTelemetryExportStatus(recovered, NOW)).toMatchObject({ failing: false, chip: "On" });
  });

  // Counterexample: the wall clock ran back a minute after an outage, so the
  // export that recovered is stamped before the last error. Comparing
  // timestamps kept the card on "Not reachable" while batches were landing.
  it("trusts the exporter's failure count over timestamps after the clock ran back", () => {
    const recovered = exporting("settings", {
      lastErrorAt: NOW - 1_000,
      lastExportAt: NOW - 61_000,
      lastErrorKind: "unreachable",
      failedBatches: 2,
      consecutiveFailures: 0,
    });
    expect(describeTelemetryExportStatus(recovered, NOW)).toMatchObject({ failing: false, chip: "On" });
  });
});

describe("TelemetryExportSettings", () => {
  it("turns export on with the Grafana LGTM collector, then hands control back from any agent", async () => {
    const { onChange, readTelemetryExportStatus } = renderCard();
    await waitFor(() => expect(readTelemetryExportStatus).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Export telemetry" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      otlpEnabled: true,
      otlpEndpoint: "http://127.0.0.1:4318",
    }));
    await waitFor(() => expect(readTelemetryExportStatus).toHaveBeenCalledWith({ endAgentSession: true }));
  });

  it("switching collectors saves the preset's loopback URL", async () => {
    const { onChange } = renderCard({
      saved: settings({
        otlpEnabled: { value: true, source: "config" },
        otlpEndpoint: { value: "http://127.0.0.1:4318", source: "config" },
      }),
    });
    fireEvent.click(screen.getByRole("radio", { name: /Aspire Dashboard/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ otlpEndpoint: "http://127.0.0.1:18889" }));
  });

  it("refuses a remote custom collector without saving it", async () => {
    const { onChange } = renderCard({
      saved: settings({ otlpEndpoint: { value: "http://127.0.0.1:9999", source: "config" } }),
    });
    const input = await screen.findByRole("textbox", { name: "Collector URL" });
    fireEvent.change(input, { target: { value: "http://collector.example.test:4318" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText(/Use a collector on this machine/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "http://localhost:4318/v1/metrics" } });
    fireEvent.blur(input);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ otlpEndpoint: "http://localhost:4318" }));
  });

  it("locks the switch and names the variable when the launch environment owns export", async () => {
    renderCard({
      saved: settings({
        otlpEnabled: { value: true, source: "env" },
        otlpEndpoint: { value: "http://127.0.0.1:4318", source: "env" },
        otlpIntervalMs: { value: 15_000, source: "env" },
      }),
      status: exporting("env"),
    });
    expect(await screen.findByText(/Set by PWRAGENT_FEDERATION_OTLP_ENDPOINT/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Grafana LGTM/ })).toBeDisabled();
  });

  it("says when an agent turned export on and Send now flushes", async () => {
    const { readTelemetryExportStatus } = renderCard({ status: exporting("runtime") });
    expect(await screen.findByText(/An agent turned on export/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Export telemetry" })).toHaveAttribute("aria-checked", "true");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    });
    expect(readTelemetryExportStatus).toHaveBeenCalledWith({ flushNow: true });
  });
});
