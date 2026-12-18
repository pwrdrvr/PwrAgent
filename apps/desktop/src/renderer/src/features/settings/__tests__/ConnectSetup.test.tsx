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

it("sends an older sign-in gateway to the audit, then pairs once it is refreshed", async () => {
  const detail = "The saved gateway is missing the Access application audience and Access team domain.";
  let refreshed = false;
  // Like the main process, a status read repeats the last outcome.
  let current = off;
  const configure = vi.fn(async ({ action }: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (action === "connect-gateway") current = refreshed ? { ...off, connect: { linked: true, state: "online" } } : { ...off, connect: {
      linked: false, state: "failed", detail, readiness: { kind: "verification-metadata", missing: ["audience", "team-domain"] },
    } };
    return current;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const use = screen.getByRole("button", { name: "Use protected gateway" });
  await waitFor(() => expect(use).toBeEnabled());
  fireEvent.click(use);
  await screen.findByText(detail);
  const steps = screen.getByRole("list", { name: "Refresh iPhone sign-in values" });
  expect(steps.querySelectorAll("li")).toHaveLength(3);
  expect(steps).toHaveTextContent(/step 2.*Audit Cloudflare settings in step 5.*Pair iPhone/);
  expect(screen.queryByRole("button", { name: "Pair iPhone" })).not.toBeInTheDocument();
  expect(screen.queryByRole("note")).not.toBeInTheDocument();
  refreshed = true;
  await waitFor(() => expect(use).toBeEnabled());
  fireEvent.click(use);
  await screen.findByRole("button", { name: "Pair iPhone" });
  expect(screen.queryByRole("list", { name: "Refresh iPhone sign-in values" })).not.toBeInTheDocument();
});

it("shows build-mismatch evidence beside a working link without blocking pairing", async () => {
  const detail = "Install matching PwrAgent builds on this computer and the iPhone; the gateway and pairing need no changes.";
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...off, connect: {
    linked: true, state: "online", hostname: "gateway.example.com", devices: [], compatibility: { observedAt: 1, detail },
  } }));
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  expect(await screen.findByRole("note")).toHaveTextContent(detail);
  expect(screen.getByRole("button", { name: "Pair iPhone" })).toBeInTheDocument();
});

it("offers no refresh steps for a link repaired by unlinking, and names Retry Connect for a linked refresh", async () => {
  let connect: CloudflareSetupStatus["connect"] = {
    linked: true, state: "failed", hostname: "gateway.example.com", devices: [], readiness: { kind: "legacy-link" },
  };
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...off, connect }));
  const { unmount } = render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  await screen.findByRole("button", { name: "Retry Connect" });
  expect(screen.queryByRole("list", { name: "Refresh iPhone sign-in values" })).not.toBeInTheDocument();
  unmount();
  connect = { ...connect, readiness: { kind: "verification-metadata", missing: ["team-domain"] } };
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const steps = await screen.findByRole("list", { name: "Refresh iPhone sign-in values" });
  expect(steps).toHaveTextContent("Choose Retry Connect here.");
});

it.each([false, true])("pauses an open phone invitation on failed checks and keeps management available (candidate %s)", async candidate => {
  const status: CloudflareSetupStatus = { ...off, connect: {
    linked: true, state: "online", devices: [{ key: "paired-phone", send: false }],
    invite: {
      nonce: "test-nonce", expires: Date.now() + 300_000, url: "pwragent-mobile://pair?example",
      candidate: candidate ? { key: "pending", code: "ABCD1234" } : undefined,
    },
  } };
  const configure = vi.fn(async (request: CloudflareSetupRequest) => request.action === "connect-dismiss" ? off : status);
  const api = { configureFederationCloudflare: configure } as DesktopApi;
  const view = render(<ConnectSetup api={api} />);
  await screen.findByRole("button", { name: "Cancel pairing" });
  const prompt = candidate ? "Allow reading" : "Copy pairing link";
  expect(screen.getByRole("button", { name: prompt })).toBeEnabled();
  view.rerender(<ConnectSetup api={api} enabled={false} />);
  expect(screen.queryByRole("button", { name: prompt })).toBeNull();
  expect(screen.queryByText("ABCD1234")).toBeNull();
  expect(screen.queryByTitle("Pair this computer with PwrAgent on iPhone")).toBeNull();
  expect(screen.getByRole("button", { name: /Revoke/ })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel pairing" }));
  await waitFor(() => expect(configure).toHaveBeenCalledWith({ action: "connect-dismiss" }));
});

it("retains the cleanup instructions after unlinking a legacy tunnel without offering new pairing", async () => {
  let state: CloudflareSetupStatus = { ...off, connect: { linked: true, state: "failed" } };
  const detail = "Remove the unused DNS record for old.example.com and tunnel pwragent-old in Cloudflare.";
  const configure = async ({ action }: CloudflareSetupRequest) => {
    if (action === "connect-unlink") state = { ...off, connect: { linked: false, state: "off", detail } };
    return state;
  };
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} enabled={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Unlink this computer" }));
  fireEvent.click(screen.getByRole("button", { name: "Stop and unlink" }));
  await screen.findByText(detail);
  expect(screen.queryByRole("button", { name: "Use protected gateway" })).toBeNull();
});
