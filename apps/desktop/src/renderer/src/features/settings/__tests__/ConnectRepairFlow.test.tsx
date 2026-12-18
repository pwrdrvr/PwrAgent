import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { expect, it } from "vitest";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopApi } from "../../../lib/desktop-api";
import { CloudflareSetup } from "../CloudflareSetup";
import { ConnectSetup } from "../ConnectSetup";

const older: CloudflareSetupStatus = {
  connected: true, browserAuthorization: true, gate: "oauth", phase: "Published", hostname: "test.example.com",
  connectorInstalled: true, connectorRunning: true, clients: [], gatewayListening: true, gatewayEnabled: true,
  accessVerification: { missing: ["team-domain"] }, connect: { linked: false, state: "off" },
};
const online: CloudflareSetupStatus = {
  ...older, accessVerification: { missing: [] }, connect: { linked: true, state: "online" },
};

// Trigger the status refresh directly instead of depending on the poll clock.
async function refresh() {
  fireEvent.click(screen.getByRole("button", { name: "Check gateway status" }));
  await act(async () => {});
}

async function mount(configure: (request: CloudflareSetupRequest) => Promise<CloudflareSetupStatus>) {
  const api = { configureFederationCloudflare: configure } as DesktopApi;
  const view = render(<CloudflareSetup api={api} listenPort="47830"
    phones={options => <ConnectSetup {...options} api={api} />}
    onSettingsChanged={async () => {}} onWriteConfig={async () => true} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Repair and pair iPhone" }));
  await act(async () => {});
  return view;
}

it("keeps the browser retry available when a refresh reports the refused read that needs repair", async () => {
  let current = older;
  const writes: string[] = [];
  const view = await mount(async request => {
    if (request.action === "connect-repair") {
      writes.push(request.reauthorize ? "reauthorize" : "repair");
      if (request.reauthorize) {
        current = online;
        return current;
      }
      current = {
        ...older, accessVerification: { missing: ["team-domain"], teamDomainRead: "refused" },
        checks: [{ label: "Access assertion verification", passed: false, detail: "Read refused" }],
      };
      return { ...current, connectRepair: { stopped: "refused" } };
    }
    if (request.action === "connect-pair") {
      writes.push("pair");
      current = { ...online, connect: { ...online.connect!, invite: {
        url: "pwragent-mobile://pair?example", expires: Date.now() + 300_000, nonce: "test",
      } } };
    }
    return current;
  });
  const retry = screen.getByRole("button", { name: "Sign in with Cloudflare instead" });
  await refresh();
  expect(screen.getByLabelText("Failed gateway checks")).toBeVisible();
  expect(writes).toEqual(["repair"]);
  expect(retry).toBeVisible();
  fireEvent.click(retry);
  await act(async () => {});
  expect(writes).toEqual(["repair", "reauthorize", "pair"]);
  expect(screen.getByTitle("Pair this computer with PwrAgent on iPhone")).toBeInTheDocument();
  view.unmount();
});

// A status read can return an already-online Connect even when authorization
// was cancelled. Only a still-active user request can open a new invitation.
it.each(["cancel", "unmount", "disable"])("does not start pairing on a late online result after %s", async stop => {
  let current = older;
  const result = Promise.withResolvers<CloudflareSetupStatus>();
  const actions: string[] = [];
  const view = await mount(async request => {
    actions.push(request.action);
    if (request.action === "connect-repair") return result.promise;
    if (request.action === "connect-status") return { ...older, connectRepair: { step: "read" } };
    return current;
  });
  if (stop === "unmount") view.unmount();
  if (stop === "cancel") fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  if (stop === "disable") {
    current = { ...older, gatewayEnabled: false };
    await refresh();
  }
  await act(async () => { result.resolve(online); });
  expect(actions).toContain("connect-repair");
  expect(actions).not.toContain("connect-pair");
  view.unmount();
});
