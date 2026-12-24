import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudflareExpiringToken, FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { AppNoticeToast, type AppNoticeToastNotice } from "../AppNoticeToast";
import { CloudflareTokenExpiryNotice } from "../CloudflareTokenExpiryNotice";

afterEach(cleanup);
const noop = () => undefined;
const health = (cloudflareTokensExpiring?: CloudflareExpiringToken[]): FederationHealthStatus =>
  ({ enabled: true, role: "gateway", status: "connected", peers: [], cloudflareTokensExpiring });
const laptop = { label: "Travel laptop", expiresAt: "2027-01-05T12:00:00.000Z", expired: false };

function Harness(props: { health?: FederationHealthStatus; onOpenSettings?: () => void }) {
  const [notice, setNotice] = useState<AppNoticeToastNotice>();
  return <>
    <CloudflareTokenExpiryNotice health={props.health} onNoticeChanged={setNotice} onOpenSettings={props.onOpenSettings ?? noop} />
    <AppNoticeToast notice={notice} onDismiss={noop} />
  </>;
}

it("names the computers whose tokens are due and opens Settings", () => {
  const open = vi.fn();
  render(<Harness health={health([laptop, { expiresAt: laptop.expiresAt, expired: false }])} onOpenSettings={open} />);
  const toast = screen.getByRole("status");
  expect(toast).toHaveTextContent("Cloudflare token expires soon");
  expect(toast).toHaveTextContent("Travel laptop");
  expect(toast).toHaveTextContent("This gateway");
  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  expect(open).toHaveBeenCalledOnce();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("bounds dismissal membership work when only the last of three clients is still due", () => {
  const clients = ["First", "Second", "Last"].map(label => ({ ...laptop, label }));
  const view = render(<Harness health={health(clients)} />);
  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  // One surviving client used to scan every dismissed key to find its own.
  const scans = vi.spyOn(Array.prototype, "includes");
  try {
    view.rerender(<Harness health={health(clients.slice(-1))} />);
    expect(scans.mock.calls.filter(([key]) => key === JSON.stringify(clients[2]))).toHaveLength(0);
  } finally {
    scans.mockRestore();
  }
  expect(screen.queryByRole("status")).toBeNull();
});

it("shows the new gateway check even when three older client warnings were dismissed", () => {
  const clients = ["A", "B", "C"].map(label => ({ label, expired: true, expiresAt: "2020-01-01T00:00:00Z" }));
  const view = render(<Harness health={health(clients)} />);
  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  view.rerender(<Harness health={health([...clients, { expired: true, expiresAt: "2020-01-02T00:00:00Z" }])} />);
  const toast = screen.getByRole("status");
  expect(toast).toHaveTextContent("Check Cloudflare token");
  expect(toast).toHaveTextContent("This gateway");
  expect(toast).not.toHaveTextContent(/expired|more/i);
});

it("treats a past gateway date as a request to check, even alongside a client warning", () => {
  const gateway = { expiresAt: "2026-12-22T12:00:00Z", expired: true };
  const view = render(<Harness health={health([gateway])} />);
  const toast = screen.getByRole("status");
  expect(toast).toHaveTextContent("Check Cloudflare token");
  expect(toast).toHaveTextContent("Saved expiry");
  expect(toast).not.toHaveTextContent(/expired|refuses/i);
  view.rerender(<Harness health={health([gateway, { ...laptop, expired: true }])} />);
  expect(screen.getByRole("status")).toHaveTextContent("Travel laptopExpired");
  expect(screen.getByRole("status")).toHaveTextContent("This gatewaySaved expiry");
  view.rerender(<Harness health={health()} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("stays dismissed across health updates, returns when the token lapses, and clears once renewed", () => {
  const view = render(<Harness health={health([laptop])} />);
  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  view.rerender(<Harness health={health([{ ...laptop }])} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  view.rerender(<Harness health={health([{ ...laptop, expired: true }])} />);
  expect(screen.getByRole("status")).toHaveTextContent("Cloudflare token expired");
  view.rerender(<Harness health={health()} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("does not come back for a token that was already dismissed when another is renewed", () => {
  const server = { label: "Build server", expiresAt: "2027-01-06T12:00:00.000Z", expired: false };
  const view = render(<Harness health={health([laptop, server])} />);
  fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
  // The first of two renewals: the operator is already in Settings doing the second.
  view.rerender(<Harness health={health([server])} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  // A gateway restart reports none for a moment.
  view.rerender(<Harness health={health()} />);
  view.rerender(<Harness health={health([server])} />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  view.rerender(<Harness health={health([server, { ...laptop, label: "Studio desktop" }])} />);
  expect(screen.getByRole("status")).toHaveTextContent("Studio desktop");
});
