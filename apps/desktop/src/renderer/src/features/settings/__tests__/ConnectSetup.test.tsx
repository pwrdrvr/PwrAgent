import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { expect, it, vi } from "vitest";
import { ConnectSetup } from "../ConnectSetup";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";

const off: CloudflareSetupStatus = {
  connected: false, connectorRunning: false, connectorInstalled: false, clients: [],
  connect: { linked: false, state: "off" },
};

it("uses an existing protected gateway and unlinks only phone access", async () => {
  let state = off;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-gateway") state = { ...off, connect: { linked: true, state: "online" } };
    if (request.action === "connect-unlink") state = off;
    return state;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  expect(screen.queryByLabelText("Cloudflare domain")).not.toBeInTheDocument();
  const signIn = screen.getByRole("button", { name: "Use protected gateway" });
  await waitFor(() => expect(signIn).toBeEnabled());
  fireEvent.click(signIn);
  const manage = await screen.findByRole("button", { name: "Pair iPhone" });
  fireEvent.click(manage);
  await waitFor(() => expect(manage).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Unlink this computer" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop and unlink" }));
  await screen.findByRole("button", { name: "Use protected gateway" });
  expect(configure.mock.calls.map(([call]) => call.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-gateway", "connect-pair", "connect-unlink"]);
});

it("keeps pairing unavailable when Access could not be verified", async () => {
  const configure = vi.fn(async ({ action }: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (action === "connect-gateway") return { ...off, connect: { linked: false, state: "failed", detail: "Access unavailable" } };
    return off;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const button = screen.getByRole("button", { name: "Use protected gateway" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await screen.findByText("Access unavailable");
  expect(screen.queryByRole("button", { name: "Pair iPhone" })).not.toBeInTheDocument();
});
