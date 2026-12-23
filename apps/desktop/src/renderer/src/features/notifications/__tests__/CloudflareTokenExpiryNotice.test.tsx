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
