import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopCodexAuthOverlayProfileStatus } from "@pwragent/shared/contracts/settings";
import {
  CodexConfigProfileField,
  CodexSharedHistoryField,
  sharedHistorySummary,
} from "../CodexProfileFields";
import {
  headerDraftsFromSettings,
  headersFromDrafts,
  queryParamDraftsFromSettings,
  queryParamsFromDrafts,
  type GatewayHeaderDraft,
} from "../CodexProviderGatewayFields";

afterEach(cleanup);

const row = (patch: Partial<GatewayHeaderDraft>): GatewayHeaderDraft => ({
  key: "k",
  name: "",
  source: "value",
  value: "",
  env: "",
  prefix: "",
  ...patch,
});

describe("gateway header drafts", () => {
  it("round-trips every source through the draft rows", () => {
    const headers = [
      { name: "Authorization", source: "apiKey" as const, apiKeyId: "ak_gateway01", prefix: "Bearer " },
      { name: "X-Acme-Team", source: "value" as const, value: "platform-tools" },
      { name: "X-Request-Source", source: "env" as const, env: "ACME_REQUEST_SOURCE" },
    ];
    expect(headersFromDrafts(headerDraftsFromSettings(headers))).toEqual(headers);
    const params = [{ name: "api-version", value: "2025-04-01-preview" }];
    expect(queryParamsFromDrafts(queryParamDraftsFromSettings(params))).toEqual(params);
  });

  it("drops a wholly blank row and keeps the text of other sources when switching", () => {
    expect(headersFromDrafts([row({})])).toEqual([]);
    // A value typed before switching to Environment is not sent.
    expect(headersFromDrafts([row({ name: "X-Team", source: "env", value: "kept-for-later", env: "TEAM" })]))
      .toEqual([{ name: "X-Team", source: "env", env: "TEAM" }]);
  });

  it("explains an incomplete row by its header name, never by its value", () => {
    expect(() => headersFromDrafts([row({ name: "X-Team" })])).toThrow("Enter a one-line value for X-Team, or remove it.");
    expect(() => headersFromDrafts([row({ name: "Host", value: "secret-value" })])).toThrow(/Codex sets Host/u);
    expect(() => headersFromDrafts([row({ name: "X-Team", source: "env", env: "not a name" })]))
      .toThrow("Enter the environment variable X-Team comes from, such as ACME_TOKEN.");
    expect(() => headersFromDrafts([row({ name: "X-A", value: "1" }), row({ name: "x-a", value: "2" })]))
      .toThrow("The x-a header is listed twice.");
  });
});

describe("CodexConfigProfileField", () => {
  it("says the profile is not applied when this Codex does not take --profile", () => {
    render(
      <CodexConfigProfileField
        profiles={{ available: ["gateway"], appServerSupportsProfile: false, codexVersion: "0.177.4" }}
        setting={{ value: "gateway", source: "config" }}
        onSave={async () => undefined}
      />,
    );
    expect(screen.getByText("Not applied")).toBeInTheDocument();
    expect(screen.getByText(/Codex 0\.177\.4 does not accept/u)).toBeInTheDocument();
  });

  it("names the flag Codex starts with once supported", () => {
    render(
      <CodexConfigProfileField
        profiles={{ available: ["gateway"], appServerSupportsProfile: true }}
        setting={{ value: "gateway", source: "config" }}
        onSave={async () => undefined}
      />,
    );
    expect(screen.queryByText("Not applied")).not.toBeInTheDocument();
    expect(screen.getByText("--profile gateway")).toBeInTheDocument();
  });
});

describe("CodexSharedHistoryField", () => {
  const status = (entries: DesktopCodexAuthOverlayProfileStatus["entries"], error?: string): DesktopCodexAuthOverlayProfileStatus => ({
    profile: "work",
    displayName: "work",
    codexHome: "/home/sam/.codex/profiles/work",
    entries,
    ...(error ? { error } : {}),
  });

  it.each([
    [status([
      { name: "sessions", state: "linked" },
      { name: "archived_sessions", state: "linked" },
      { name: "sqlite", state: "linked" },
      { name: "skills", state: "linked" },
    ]), "4 folders linked"],
    [status([
      { name: "sessions", state: "kept-directory" },
      { name: "archived_sessions", state: "linked" },
      { name: "sqlite", state: "linked" },
      { name: "skills", state: "linked" },
    ]), "3 folders linked · sessions/ kept: it holds this account's own history"],
    [status([
      { name: "sessions", state: "missing" },
      { name: "archived_sessions", state: "missing" },
      { name: "sqlite", state: "missing" },
      { name: "skills", state: "missing" },
    ]), "Links when Codex next starts with this profile"],
    [status([], "Shared history could not be set up (EACCES). Nothing was changed."),
      "Shared history could not be set up (EACCES). Nothing was changed."],
  ])("summarizes a profile's folders", (profile, summary) => {
    expect(sharedHistorySummary(profile)).toBe(summary);
  });

  it("shows each auth profile's state only while on", () => {
    const linked = status([{ name: "sessions", state: "linked" }]);
    const { rerender } = render(
      <CodexSharedHistoryField
        setting={{ value: true, source: "config" }}
        status={[linked]}
        onChange={async () => undefined}
      />,
    );
    expect(screen.getByRole("group", { name: "Shared history by auth profile" })).toBeInTheDocument();
    expect(screen.getByText("Linked")).toBeInTheDocument();
    rerender(
      <CodexSharedHistoryField
        setting={{ value: false, source: "default" }}
        status={[linked]}
        onChange={async () => undefined}
      />,
    );
    expect(screen.queryByRole("group", { name: "Shared history by auth profile" })).not.toBeInTheDocument();
    expect(screen.getByText(/removes only the links PwrAgent made/u)).toBeInTheDocument();
  });
});
