import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ConnectSetup } from "../ConnectSetup";
import { FederationTailscaleSection } from "../FederationTailscaleSection";
import { CloudflareSetup } from "../CloudflareSetup";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { FederationTailscaleStatus } from "@pwragent/shared/contracts/federation";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";

const off: CloudflareSetupStatus = {
  connected: false, connectorRunning: false, connectorInstalled: false, clients: [],
  connect: { linked: false, state: "off" },
};

it("offers a Tailscale QR without a Cloudflare gateway", async () => {
  let state = off;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-tailscale") state = { ...off, connect: { linked: true, state: "online", route: "tailscale-serve", hostname: "studio.example.ts.net" } };
    if (request.action === "connect-pair") state = { ...off, connect: { linked: true, state: "online", route: "tailscale-serve", hostname: "studio.example.ts.net",
      invite: { url: "pwragent-mobile://pair?access=tailscale", nonce: "token", expires: Date.now() + 300000 } } };
    return state;
  });
  render(<ConnectSetup enabled={false} api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const button = await screen.findByRole("button", { name: "Pair iPhone with Tailscale Serve" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await screen.findByText(/Turn on Tailscale on your iPhone, then scan with Camera\. This code pairs an iPhone, not a computer\./);
  expect(configure.mock.calls.map(([call]) => call.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-tailscale", "connect-pair"]);
});

it("shows saved phones and allows offline revocation when Tailscale Serve is unavailable", async () => {
  const devices = [{ key: "A".repeat(43), send: true, permissions: ["attachments" as const] }, { key: "B".repeat(43), send: false }];
  let current = devices;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-revoke") current = current.filter(d => d.key !== request.key);
    if (request.action === "connect-permission") current = current.map(d => d.key === request.key ? { ...d, permissions: undefined } : d);
    return { ...off, connect: { linked: true, state: "failed", route: "tailscale-serve", hostname: "studio.example.ts.net",
      detail: "Tailscale Serve isn’t set up for PwrAgent.", devices: current } };
  });
  render(<ConnectSetup enabled={false} repair api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  expect(await screen.findByText(/Tailscale Serve · End-to-end encrypted · studio\.example\.ts\.net/)).toBeVisible();
  expect(screen.getByText(/You can revoke an iPhone or remove a permission now/)).toBeVisible();
  expect(screen.queryByRole("group", { name: "iPhone route" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Repair and pair iPhone" })).toBeNull();
  const attachments = screen.getByRole("checkbox", { name: /Attach files.*AAAAAAAA/ });
  expect(attachments).toBeChecked();
  expect(attachments).toBeEnabled();
  fireEvent.click(attachments);
  await waitFor(() => expect(attachments).not.toBeChecked());
  expect(attachments).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Revoke BBBBBBBB" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Revoke BBBBBBBB" })).toBeNull());
  expect(screen.getByRole("button", { name: "Retry connection" })).toBeEnabled();
});

it("uses an existing protected gateway and unlinks only phone access", async () => {
  let state = off;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-gateway") state = { ...off, connect: { linked: true, state: "online" } };
    if (request.action === "connect-unlink") state = off;
    return state;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  expect(screen.queryByLabelText("Cloudflare domain")).not.toBeInTheDocument();
  const signIn = await screen.findByRole("button", { name: "Pair iPhone with Cloudflare Access" });
  await waitFor(() => expect(signIn).toBeEnabled());
  fireEvent.click(signIn);
  await screen.findByRole("button", { name: "Unlink this computer" });
  fireEvent.click(screen.getByRole("button", { name: "Unlink this computer" }));
  fireEvent.click(screen.getByRole("button", { name: "Unlink iPhones" }));
  await screen.findByRole("button", { name: "Pair iPhone with Cloudflare Access" });
  expect(configure.mock.calls.map(([call]) => call.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-gateway", "connect-pair", "connect-unlink"]);
});

it("keeps pairing unavailable when Access could not be verified", async () => {
  const configure = vi.fn(async ({ action }: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (action === "connect-gateway") return { ...off, connect: { linked: false, state: "failed", detail: "Access unavailable" } };
    return off;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const button = await screen.findByRole("button", { name: "Pair iPhone with Cloudflare Access" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await screen.findByText("Access unavailable");
  expect(configure.mock.calls.some(([r]) => r.action === "connect-pair")).toBe(false);
});

const linked = { connected: false, connectorRunning: true, connectorInstalled: true, clients: [] };
const phone = { key: "A".repeat(43), send: true };
it("renews an expired gateway token and reconnects the paired phone without a new pairing code", async () => {
  let current: CloudflareSetupStatus = { ...linked, connect: { linked: true, state: "failed", hostname: "gateway.example.com",
    devices: [phone], detail: "The Cloudflare service token has expired.", readiness: { kind: "validator-expired" } } };
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-repair") {
      current = { ...linked, connect: { linked: true, state: "online", hostname: "gateway.example.com", devices: [phone] } };
    }
    return current;
  });
  // Failed gateway checks disable pairing. Renewal is their remedy, so it stays available.
  render(<ConnectSetup enabled={false} canRepair renewBy="2020-01-01T00:00:00.000Z" api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const renew = await screen.findByRole("button", { name: "Renew and reconnect" });
  expect(screen.getByRole("group", { name: "iPhone route" })).toHaveTextContent("Gateway token expired");
  expect(screen.getByRole("group", { name: "iPhone route" })).not.toHaveTextContent("Not paired");
  expect(screen.getByRole("button", { name: "Retry Connect" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Repair and pair iPhone" })).not.toBeInTheDocument();
  fireEvent.click(renew);
  await screen.findByText("iPhones · Online");
  expect(configure.mock.calls.filter(([r]) => r.action === "connect-repair")).toHaveLength(1);
  expect(configure.mock.calls.some(([r]) => r.action === "connect-pair")).toBe(false);
  // The saved date can lag a refresh made in Cloudflare. An online route is not called expired.
  expect(screen.queryByRole("note")).not.toBeInTheDocument();
});
it("warns before the gateway token lapses while phones still connect", async () => {
  const configure = vi.fn(async (_request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => ({ ...linked,
    connect: { linked: true, state: "online", hostname: "gateway.example.com", devices: [phone] } }));
  render(<ConnectSetup canRepair renewBy={new Date(Date.now() + 5 * 86_400_000).toISOString()}
    api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  expect(await screen.findByRole("note")).toHaveTextContent(/token expires .* iPhones cannot reconnect until it is renewed/);
  fireEvent.click(screen.getByRole("button", { name: "Renew token" }));
  await waitFor(() => expect(configure).toHaveBeenCalledWith({ action: "connect-repair" }));
});
it("repairs an older sign-in gateway in one click, showing each step, then shows the pairing code", async () => {
  const detail = "The saved gateway is missing the Access application audience and Access team domain.";
  let current = off;
  let step: "sign-in" | "read" | "check" | undefined;
  const repaired = Promise.withResolvers<void>();
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-gateway") current = { ...off, connect: {
      linked: false, state: "failed", detail, readiness: { kind: "verification-metadata", missing: ["audience", "team-domain"] },
    } };
    if (request.action === "connect-status" && step) return { ...current, connectRepair: { step } };
    if (request.action === "connect-repair") {
      await repaired.promise;
      current = { ...off, connect: { linked: true, state: "online", hostname: "gateway.example.com", devices: [] } };
    }
    if (request.action === "connect-pair") current = { ...off, connect: { ...current.connect!, invite: {
      nonce: "test-nonce", expires: Date.now() + 300_000, url: "pwragent-mobile://pair?example",
    } } };
    return current;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const use = await screen.findByRole("button", { name: "Pair iPhone with Cloudflare Access" });
  await waitFor(() => expect(use).toBeEnabled());
  fireEvent.click(use);
  await screen.findByText(detail);
  expect(screen.getByRole("group", { name: "iPhone route" })).toHaveTextContent(/iPhone.*Cloudflare Access.*This Mac.*Access values missing/);
  expect(screen.queryByRole("button", { name: "Pair iPhone with Cloudflare Access" })).toBeNull();
  expect(screen.queryByRole("note")).toBeNull();
  const repair = await screen.findByRole("button", { name: "Repair and pair iPhone" });
  await waitFor(() => expect(repair).toBeEnabled());
  step = "read";
  fireEvent.click(repair);
  const steps = await screen.findByRole("list", { name: "Repair steps" });
  await waitFor(() => expect(steps.querySelector("[aria-current=step]")).toHaveTextContent("Read Access values"));
  // An account already connected skips the browser.
  expect(steps.querySelector("li")).toHaveTextContent("Sign in to CloudflareNot needed");
  expect(screen.getByRole("group", { name: "iPhone route" })).toHaveTextContent("Saving values…");
  expect(screen.queryByText(detail)).toBeNull();
  step = undefined;
  repaired.resolve();
  await screen.findByTitle("Pair this computer with PwrAgent on iPhone");
  expect(screen.queryByRole("group", { name: "iPhone route" })).toBeNull();
  expect(configure.mock.calls.map(([call]) => call.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-gateway", "connect-repair", "connect-pair"]);
});

// Caught in review: the gateway pane re-reads the saved values on its own
// timer, so for up to five seconds it still says they are missing; the repair
// view must not sit beside the pairing code it just produced.
it("hides the repair once it succeeds, before the gateway pane re-reads the saved values", async () => {
  const online: CloudflareSetupStatus = { ...off, connect: { linked: true, state: "online", hostname: "gateway.example.com", devices: [] } };
  let current = off;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-repair") current = online;
    if (request.action === "connect-pair") current = { ...online, connect: { ...online.connect!, invite: {
      nonce: "test-nonce", expires: Date.now() + 300_000, url: "pwragent-mobile://pair?example",
    } } };
    return current;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} enabled repair />);
  const repair = await screen.findByRole("button", { name: "Repair and pair iPhone" });
  await waitFor(() => expect(repair).toBeEnabled());
  fireEvent.click(repair);
  await screen.findByTitle("Pair this computer with PwrAgent on iPhone");
  expect(screen.queryByRole("group", { name: "iPhone route" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Repair and pair iPhone" })).toBeNull();
});

it("cancels the repair's browser sign-in from its step", async () => {
  const signingIn = Promise.withResolvers<CloudflareSetupStatus>();
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-repair") return signingIn.promise;
    if (request.action === "cancel-authorization") signingIn.resolve(off);
    if (request.action === "connect-status") return { ...off, connectRepair: { step: "sign-in" } };
    return off;
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} repair />);
  const repair = await screen.findByRole("button", { name: "Repair and pair iPhone" });
  await waitFor(() => expect(repair).toBeEnabled());
  fireEvent.click(repair);
  await screen.findByText("Finish in your browser…");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("button", { name: "Repair and pair iPhone" })).toBeEnabled();
  expect(screen.queryByRole("list", { name: "Repair steps" })).toBeNull();
  expect(configure.mock.calls.map(([call]) => call.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-repair", "cancel-authorization"]);
});

const stopCases = [
  { stopped: "account-token", node: "Signed out", failed: undefined, actions: ["Connect with an account token", "Repair again"],
    follow: { action: "account-token-link", gate: "oauth" } },
  { stopped: "refused", node: "Read refused", failed: "Read Access values", actions: ["Sign in with Cloudflare instead"],
    follow: { action: "connect-repair", reauthorize: true } },
  { stopped: "no-organization", node: "No organization", failed: "Read Access values", actions: ["Open Zero Trust", "Repair again"],
    follow: { action: "open-link", link: "dash-zero-trust" } },
  { stopped: "unavailable", node: "No answer", failed: "Read Access values", actions: ["Repair again"],
    follow: { action: "connect-repair" } },
  { stopped: "missing", node: "Values not returned", failed: "Read Access values", actions: ["Repair again"],
    follow: { action: "connect-repair" } },
] as const;

it.each(stopCases)("names the $stopped stop on the route and offers only its way on", async ({ stopped, node, failed, actions, follow }) => {
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> =>
    request.action === "connect-repair" ? { ...off, connect: { linked: false, state: "failed" }, connectRepair: { stopped } } : off);
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} repair />);
  const repair = await screen.findByRole("button", { name: "Repair and pair iPhone" });
  await waitFor(() => expect(repair).toBeEnabled());
  fireEvent.click(repair);
  await screen.findByRole("alert");
  expect(screen.getByRole("group", { name: "iPhone route" })).toHaveTextContent(node);
  expect(screen.getByText(/iPhones/)).toHaveTextContent("iPhones · Stopped");
  const steps = screen.queryByRole("list", { name: "Repair steps" });
  if (failed) {
    expect(steps?.querySelector(".connect-repair__step--failed")).toHaveTextContent(failed);
    expect(steps?.querySelectorAll(".connect-repair__step--done")).toHaveLength(1);
  } else expect(steps).toBeNull();
  const offered = screen.getAllByRole("button").map(button => button.textContent);
  expect(offered).toEqual(actions);
  const before = configure.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: actions[0] }));
  await waitFor(() => expect(configure.mock.calls.slice(before).map(([call]) => call)
    .filter(call => call.action !== "connect-status")).toEqual([follow]));
});

type RepairRun = {
  /** Whether the repair had to open the browser. */
  signIn: boolean;
  /** The steps that ran which a 500 ms status poll happened to catch as current. */
  seen: { "sign-in": boolean; read: boolean };
  /** Connect checked, or the read stopped for a reason. */
  end: "check" | "refused" | "no-organization" | "unavailable" | "missing";
};
const repairRun: fc.Arbitrary<RepairRun> = fc.record({
  signIn: fc.boolean(),
  seen: fc.record({ "sign-in": fc.boolean(), read: fc.boolean() }),
  end: fc.constantFrom("check", "refused", "no-organization", "unavailable", "missing"),
});

/**
 * Replays a repair whose steps can finish between two status polls. The main
 * process reports every step it reached; "Not needed" must mark exactly the
 * steps that did not run, whatever the polls caught.
 */
async function replayRepair({ signIn, seen, end }: RepairRun) {
  const phase: { step?: Step; reached: Step[] } = { reached: [] };
  const repaired = Promise.withResolvers<CloudflareSetupStatus>();
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-repair") return repaired.promise;
    if (request.action === "connect-status" && phase.step) {
      return { ...off, connectRepair: { step: phase.step, reached: [...phase.reached] } };
    }
    return off;
  });
  const view = render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} repair />);
  try {
    const repair = await view.findByRole("button", { name: "Repair and pair iPhone" });
    await waitFor(() => expect(repair).toBeEnabled());
    fireEvent.click(repair);
    const list = await view.findByRole("list", { name: "Repair steps" });
    const ran: Step[] = [...signIn ? ["sign-in" as const] : [], "read", ...end === "check" ? ["check" as const] : []];
    for (const step of ran) {
      phase.reached.push(step);
      // A long gateway check is always caught; a quick step may finish unseen.
      if (step !== "check" && !seen[step]) continue;
      phase.step = step;
      const title = repairStepTitles[step];
      await waitFor(() => expect(list.querySelector("[aria-current=step]")).toHaveTextContent(title));
    }
    if (end !== "check") {
      repaired.resolve({ ...off, connect: { linked: false, state: "failed" }, connectRepair: { stopped: end, reached: [...phase.reached] } });
      await view.findByRole("alert");
    }
    const steps = view.getByRole("list", { name: "Repair steps" });
    const done = [...steps.querySelectorAll(".connect-repair__step--done")];
    expect(done.map(item => ({ text: item.textContent, skipped: item.textContent?.includes("Not needed") })))
      .toEqual(done.map((item, index) => ({ text: item.textContent, skipped: !ran.includes((["sign-in", "read"] as const)[index]) })));
  } finally {
    if (end === "check") repaired.resolve(off);
    view.unmount();
  }
}

type Step = "sign-in" | "read" | "check";
const repairStepTitles: Record<Step, string> = {
  "sign-in": "Sign in to Cloudflare", read: "Read Access values", check: "Check Connect",
};

// Caught first: the values were read between two polls, so the read step
// showed "Not needed" while Connect was being checked.
it("does not call a read that finished between polls not needed", () =>
  replayRepair({ signIn: false, seen: { "sign-in": false, read: false }, end: "check" }));

// Caught second: a browser sign-in that returned before the first poll was
// called not needed when the read then stopped.
it("does not call a quick sign-in not needed when the read stops", () =>
  replayRepair({ signIn: true, seen: { "sign-in": false, read: true }, end: "no-organization" }));

it("marks exactly the repair steps that did not run as not needed, whatever the polls caught", async () => {
  await fc.assert(fc.asyncProperty(repairRun, replayRepair), { numRuns: 5 });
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

it("offers no repair for a link repaired by unlinking, and replaces Retry Connect for a linked refresh", async () => {
  let connect: CloudflareSetupStatus["connect"] = {
    linked: true, state: "failed", hostname: "gateway.example.com", devices: [], readiness: { kind: "legacy-link" },
  };
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...off, connect }));
  const { unmount } = render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  await screen.findByRole("button", { name: "Retry Connect" });
  expect(screen.queryByRole("group", { name: "iPhone route" })).toBeNull();
  unmount();
  connect = { ...connect, readiness: { kind: "verification-metadata", missing: ["team-domain"] } };
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  await screen.findByRole("group", { name: "iPhone route" });
  expect(screen.getByRole("button", { name: "Repair and pair iPhone" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Retry Connect" })).toBeNull();
});

it("points to the repair while gateway checks keep Cloudflare pairing closed", async () => {
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => off);
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} enabled={false} repair />);
  await waitFor(() => expect(configure).toHaveBeenCalled());
  expect(await screen.findByRole("status")).toHaveTextContent("Repair and pair iPhone appears here once the gateway checks pass.");
  expect(screen.getByRole("button", { name: "Pair iPhone with Cloudflare Access" })).toBeDisabled();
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
  fireEvent.click(screen.getByRole("button", { name: "Unlink iPhones" }));
  await screen.findByText(detail);
  expect(screen.getByRole("button", { name: "Pair iPhone with Cloudflare Access" })).toBeDisabled();
});

it("pairs an unlinked iPhone on a ready gateway with one click and no account token", async () => {
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-status") return off;
    return { ...off, connect: { linked: true, state: "online", invite: request.action === "connect-pair"
      ? { nonce: "fixture", url: "pwragent-mobile://pair?example", expires: Date.now() + 300_000 } : undefined } };
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const pair = await screen.findByRole("button", { name: "Pair iPhone with Cloudflare Access" });
  await waitFor(() => expect(pair).toBeEnabled());
  fireEvent.click(pair);
  await screen.findByTitle("Pair this computer with PwrAgent on iPhone");
  expect(configure.mock.calls.map(([r]) => r.action).filter(name => name !== "connect-status"))
    .toEqual(["connect-gateway", "connect-pair"]);
});

it("copies one read-only public grant per device, even with an open invitation", async () => {
  const relayGateway = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const devices = [{ key: "A".repeat(43), send: true }, { key: "B".repeat(43), send: false }];
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...linked,
    connect: { linked: true, state: "online", hostname: "gateway.example.com", relayGateway, devices,
      omitted: [{ label: "Studio", reason: "relayed" }],
      invite: { url: "pwragent-mobile://pair?secret", nonce: "test-nonce", expires: Date.now() + 300_000 } },
  }));
  const copyText = vi.fn(async (_value: string) => {});
  render(<ConnectSetup api={{ configureFederationCloudflare: configure, copyText } as DesktopApi} />);
  await screen.findByRole("button", { name: "Copy pairing link" });
  for (const { key } of devices) {
    fireEvent.click(screen.getByRole("button", { name: "Copy relay grant for iPhone " + key.slice(0, 8) }));
  }
  expect(copyText.mock.calls).toEqual(devices.map(({ key }) => [JSON.stringify(relayGateway + "/device-" + key + "/read")]));
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Copied" })).toHaveLength(2));
  expect(screen.getByText("phone_relay_grants = [ … ]")).toBeVisible();
});

it("reports a failed copy without exposing the phone key in the button", async () => {
  const key = "A".repeat(43);
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...linked,
    connect: { linked: true, state: "failed", relayGateway: "gateway", devices: [{ key, send: false }] },
  }));
  const writeText = vi.fn(async () => { throw new Error("Unavailable"); });
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  try {
    render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy relay grant for iPhone AAAAAAAA" }));
    expect(await screen.findByRole("button", { name: "Copy failed" })).toBeVisible();
    expect(document.body.textContent).not.toContain(key);
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("names each computer missing from iPhones once, with its own remedy", async () => {
  const reasons = ["protocol", "relayed", "update", "access", "read-only"] as const;
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.record({
    label: fc.constantFrom("Laptop", "Studio", "Office", "Build box", "Outpost"), reason: fc.constantFrom(...reasons),
  }), { selector: item => item.label, maxLength: 5 }), async omitted => {
    const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({ ...linked,
      connect: { linked: true, state: "online", hostname: "gateway.example.com", devices: [phone], omitted } }));
    const { unmount } = render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
    await screen.findByText(/also opens threads on your directly connected computers/);
    const group = screen.queryByRole("group", { name: "Computers missing from iPhones" });
    if (omitted.length) {
      const lines = [...group!.querySelectorAll("li")];
      expect(lines).toHaveLength(new Set(omitted.map(item => item.reason)).size);
      for (const { label } of omitted) {
        expect(lines.filter(line => line.textContent!.split(" · ")[0]!.split(", ").includes(label))).toHaveLength(1);
      }
      // A computer that is listed is never called missing.
      expect(!group!.textContent!.includes("Missing from")).toBe(omitted.every(item => item.reason === "read-only"));
    } else expect(group).toBeNull();
    unmount();
  }), { numRuns: 5 });
});

it("can take a phone away while a check runs", async () => {
  const check = Promise.withResolvers<void>();
  let devices = [phone];
  const connect = () => ({ ...linked, connect: { linked: true as const, state: "failed" as const, hostname: "gateway.example.com", devices } });
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-retry") await check.promise;
    if (request.action === "connect-revoke") devices = [];
    return connect();
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry Connect" }));
  expect(screen.getByRole("button", { name: "Retry Connect" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /Revoke/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /Revoke/ })).not.toBeInTheDocument());
  // The check goes on.
  expect(screen.getByRole("button", { name: "Retry Connect" })).toBeDisabled();
  check.resolve();
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry Connect" })).toBeEnabled());
});

it("edits attachments only for the chosen sending phone and allows withdrawal during a route check", async () => {
  const readOnly = { key: "B".repeat(43), send: false };
  const check = Promise.withResolvers<void>();
  let enabled = false;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-retry") await check.promise;
    if (request.action === "connect-permission") enabled = request.allow;
    return { ...linked, connect: { linked: true, state: enabled ? "failed" : "online",
      devices: [{ ...phone, ...(enabled && { permissions: ["attachments" as const] }) }, readOnly] } };
  });
  render(<ConnectSetup api={{ configureFederationCloudflare: configure } as DesktopApi} />);
  const attachments = await screen.findByRole("checkbox", { name: /Attach files.*AAAAAAAA/ });
  expect(screen.getAllByRole("checkbox", { name: /Attach files/ })).toHaveLength(1);
  expect(attachments).not.toBeChecked();
  fireEvent.click(attachments);
  fireEvent.click(await screen.findByRole("button", { name: "Retry Connect" }));
  expect(attachments).toBeChecked();
  expect(attachments).toBeEnabled();
  fireEvent.click(attachments);
  await waitFor(() => expect(attachments).not.toBeChecked());
  check.resolve();
  await waitFor(() => expect(attachments).toBeEnabled());
  expect(configure.mock.calls.map(([call]) => call).filter(call => call.action === "connect-permission"))
    .toEqual([true, false].map(allow => ({ action: "connect-permission", permission: "attachments", key: phone.key, allow })));
});

const readyTailscale: FederationTailscaleStatus = {
  platform: "darwin",
  appVariant: "standalone",
  deviceState: "running",
  installed: true,
  connected: true,
  dnsName: "studio.example.ts.net",
  magicDnsEnabled: true,
  tailnetIPv4: "100.64.10.1",
  serveConfigured: false,
  funnelConfigured: false,
  serve: { state: "off", funnel: false, handlers: [] },
};

it("shows three unlinked routes with live prerequisite reasons and pairs Direct over tailnet with Serve off", async () => {
  const openTailscale = vi.fn();
  let state = off;
  const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (request.action === "connect-tailscale-direct") {
      state = {
        ...off,
        connect: {
          linked: true,
          state: "online",
          route: "tailscale-direct",
          hostname: "studio.example.ts.net",
          port: 47830,
          devices: [{ key: "A".repeat(43), send: true }, { key: "B".repeat(43), send: false }],
        },
      };
    }
    if (request.action === "connect-pair") {
      state = {
        ...state,
        connect: {
          ...state.connect!,
          invite: {
            url: "pwragent-mobile://pair?access=tailscale-direct&host=studio.example.ts.net&port=47830",
            nonce: "direct-nonce",
            expires: Date.now() + 300_000,
          },
        },
      };
    }
    return state;
  });

  // First render with loopback listener: Direct and Serve are both blocked with aria-describedby reasons.
  const view = render(
    <ConnectSetup
      enabled={false}
      api={{ configureFederationCloudflare: configure } as DesktopApi}
      tailscaleStatus={readyTailscale}
      federationMode="gateway"
      listenHost="127.0.0.1"
      listenPort={47830}
      listenerRunning
      onOpenTailscale={openTailscale}
    />,
  );
  const directBtn = await screen.findByRole("button", { name: "Pair iPhone directly over tailnet" });
  expect(directBtn).toBeDisabled();
  expect(directBtn).toHaveAccessibleDescription(/127\.0\.0\.1.*Turn on Direct over tailnet/);
  const serveBtn = screen.getByRole("button", { name: "Pair iPhone with Tailscale Serve" });
  expect(serveBtn).toBeDisabled();
  expect(serveBtn).toHaveAccessibleDescription(/Tailscale Serve isn’t set up/);
  fireEvent.click(screen.getAllByRole("button", { name: "Open Tailscale settings" })[0]!);
  expect(openTailscale).toHaveBeenCalledOnce();

  // Switching listener to 0.0.0.0 enables Direct while Serve stays off and blocked.
  view.rerender(
    <ConnectSetup
      enabled={false}
      api={{ configureFederationCloudflare: configure } as DesktopApi}
      tailscaleStatus={readyTailscale}
      federationMode="gateway"
      listenHost="0.0.0.0"
      listenPort={47830}
      listenerRunning
      onOpenTailscale={openTailscale}
    />,
  );
  expect(directBtn).toBeEnabled();
  expect(screen.getByText(/Straight to this gateway at studio\.example\.ts\.net:47830/)).toBeVisible();
  expect(serveBtn).toBeDisabled();

  fireEvent.click(directBtn);
  await screen.findByText(/Direct over tailnet · End-to-end encrypted · studio\.example\.ts\.net:47830/);
  expect(screen.getByText(/This code pairs an iPhone, not a computer\./)).toBeVisible();
  expect(screen.getByText("Use another route").closest("details")).not.toHaveAttribute("open");

  // Unlink confirmation explains impact on paired phones and what stays unchanged.
  fireEvent.click(screen.getByRole("button", { name: "Unlink this computer" }));
  expect(screen.getByText("Unlink 2 iPhones from Direct over tailnet?")).toBeVisible();
  expect(screen.getByText(/Forget this computer there\. Federation, Tailscale Serve and Cloudflare settings don’t change\./)).toBeVisible();
  expect(screen.getByRole("button", { name: "Unlink iPhones" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Keep linked" })).toBeEnabled();
});

it.each([
  { label: "Federation mode client", federationMode: "client" as const, listenHost: "127.0.0.1", listenerRunning: false, pattern: /Set Mode to gateway or dual/ },
  { label: "Federation mode disabled", federationMode: "disabled" as const, listenHost: "127.0.0.1", listenerRunning: false, pattern: /Set Mode to gateway or dual/ },
  { label: "IPv6 loopback ::1", federationMode: "gateway" as const, listenHost: "::1", listenerRunning: true, pattern: /Tailscale Serve needs 127\.0\.0\.1 or 0\.0\.0\.0/ },
  { label: "tailnet-only IP 100.64.10.1", federationMode: "gateway" as const, listenHost: "100.64.10.1", listenerRunning: true, pattern: /Tailscale Serve needs 127\.0\.0\.1 or 0\.0\.0\.0/ },
  { label: "stopped listener", federationMode: "gateway" as const, listenHost: "127.0.0.1", listenerRunning: false, pattern: /The Federation listener isn’t running/ },
])("blocks Tailscale Serve readiness in unlinked chooser and linked route switcher when $label", async ({ federationMode, listenHost, listenerRunning, pattern }) => {
  const serveConfigured: FederationTailscaleStatus = {
    ...readyTailscale,
    gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
    serveConfigured: true,
    funnelConfigured: false,
    serve: {
      state: "on",
      proxyPort: 47830,
      funnel: false,
      handlers: [{ host: "studio.example.ts.net", port: 443, https: true, funnel: false, proxyPort: 47830, loopbackTarget: true }],
    },
  };
  let linked = false;
  const configure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({
    connected: false,
    connectorInstalled: false,
    connectorRunning: false,
    clients: [],
    connect: linked
      ? { linked: true, state: "online", route: "tailscale-direct", hostname: "studio.example.ts.net", port: 47830, devices: [] }
      : { linked: false, state: "off" },
  }));

  const view = render(
    <ConnectSetup
      enabled={false}
      api={{ configureFederationCloudflare: configure } as DesktopApi}
      tailscaleStatus={serveConfigured}
      federationMode={federationMode}
      listenHost={listenHost}
      listenPort={47830}
      listenerRunning={listenerRunning}
    />,
  );
  const serveBtn = await screen.findByRole("button", { name: "Pair iPhone with Tailscale Serve" });
  expect(serveBtn).toBeDisabled();
  expect(serveBtn).toHaveAccessibleDescription(pattern);

  // Linked on another route: "Use another route" must not claim Serve is "Ready at studio.example.ts.net."
  linked = true;
  view.unmount();
  render(
    <ConnectSetup
      enabled={false}
      api={{ configureFederationCloudflare: configure } as DesktopApi}
      tailscaleStatus={serveConfigured}
      federationMode={federationMode}
      listenHost={listenHost}
      listenPort={47830}
      listenerRunning={listenerRunning}
    />,
  );
  const disclosure = await screen.findByText("Use another route");
  fireEvent.click(disclosure);
  expect(screen.queryByText(/Ready at studio\.example\.ts\.net\./)).toBeNull();
  expect(screen.getAllByText(pattern).length).toBeGreaterThanOrEqual(1);
});

it("keeps Tailscale section iPhone pairing separate and warns before disconnecting paired iPhones", async () => {
  const serveOn: FederationTailscaleStatus = {
    ...readyTailscale,
    gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
    serveConfigured: true,
    funnelConfigured: false,
    serve: {
      state: "on",
      proxyPort: 47830,
      funnel: false,
      handlers: [{ host: "studio.example.ts.net", port: 443, https: true, funnel: false, proxyPort: 47830, loopbackTarget: true }],
    },
    funnelAllowed: true,
  };
  const tailscaleApi = {
    readFederationTailscaleStatus: vi.fn(async () => ({ status: serveOn })),
    configureFederationTailscale: vi.fn(async () => ({ status: serveOn })),
    checkFederationRoutes: vi.fn(async () => ({ results: [] })),
  } as unknown as DesktopApi;

  const { unmount } = render(
    <FederationTailscaleSection
      desktopApi={tailscaleApi}
      mode="gateway"
      listenHost="0.0.0.0"
      listenPort={47830}
      gatewayEndpoints={[]}
      advertisedEndpoints={[]}
      saving={false}
      refreshNonce={0}
      onWriteConfig={async () => true}
      onSettingsChanged={async () => {}}
      focusModeField={() => {}}
      phoneRoute="tailscale-serve"
      phoneCount={2}
    />,
  );
  expect(await screen.findByText("iPhones use their own code, not a computer pairing code.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Pair an iPhone in PwrAgent Connect" })).toBeVisible();
  expect(screen.getByText("Using Tailscale Serve · 2 iPhones paired.")).toBeVisible();
  expect(screen.queryByTitle("Pair this computer with PwrAgent on iPhone")).toBeNull();

  // Remove Serve confirmation warns that Serve-paired iPhones will disconnect.
  fireEvent.click(screen.getByRole("button", { name: "Remove…" }));
  expect(screen.getByText(/iPhones paired with Tailscale Serve will disconnect\./)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  // Funnel Make public confirmation warns that Serve-paired iPhones cannot connect while Funnel is on.
  fireEvent.click(screen.getByRole("button", { name: /Public internet access/ }));
  fireEvent.click(screen.getByRole("button", { name: "Make public…" }));
  expect(screen.getByText(/Direct and Serve keep working for computers\. iPhones paired with Tailscale Serve can’t connect while Funnel is on\./)).toBeVisible();
  unmount();

  // CloudflareSetup warns beside "Listen on 127.0.0.1 only" with aria-describedby when Direct iPhones are linked.
  const cfApi = {
    configureFederationCloudflare: vi.fn(async (): Promise<CloudflareSetupStatus> => ({
      connected: true,
      connectorInstalled: true,
      connectorRunning: true,
      clients: [],
      phase: "Published",
      hostname: "gateway.example.com",
      gate: "oauth",
      gatewayEnabled: true,
      gatewayListening: true,
      listenPort: 47830,
      connect: { linked: true, state: "online", route: "tailscale-direct", hostname: "studio.example.ts.net", port: 47830 },
    })),
  } as unknown as DesktopApi;
  render(
    <CloudflareSetup
      api={cfApi}
      listenPort="47830"
      listenHost="0.0.0.0"
      mode="gateway"
      phoneRoute="tailscale-direct"
      onWriteConfig={async () => true}
      onSettingsChanged={async () => {}}
    />,
  );
  await screen.findByText("Gateway setup saved");
  fireEvent.click(screen.getByText(/Advanced · authorization/));
  expect(await screen.findByText("iPhones paired with Direct over tailnet will disconnect.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Listen on 127.0.0.1 only" }))
    .toHaveAccessibleDescription("iPhones paired with Direct over tailnet will disconnect.");
});

// Review Findings 4, 14, 15: pending view during startup restore, Retry connection while reconnecting, focus summary on pairRef.
it("hides route buttons during startup restore, shows Retry connection during tailnet reconnect, and focuses Use another route summary", async () => {
  const startingConfigure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({
    ...off,
    connect: { linked: false, state: "starting" },
  }));
  const { unmount } = render(<ConnectSetup api={{ configureFederationCloudflare: startingConfigure } as DesktopApi} repair />);
  expect(await screen.findByText("Checking Connect…")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  unmount();

  const pairRef = { current: null as (() => void) | null };
  const reconnectingConfigure = vi.fn(async (): Promise<CloudflareSetupStatus> => ({
    ...off,
    connect: {
      linked: true,
      state: "reconnecting",
      route: "tailscale-direct",
      hostname: "studio.example.ts.net",
      port: 47830,
      detail: "Tailscale isn’t connected on this computer.",
    },
  }));
  render(<ConnectSetup api={{ configureFederationCloudflare: reconnectingConfigure } as DesktopApi} pairRef={pairRef} />);
  expect(await screen.findByRole("button", { name: "Retry connection" })).toBeEnabled();
  const summary = screen.getByText("Use another route");
  expect(summary.closest("details")).not.toHaveAttribute("open");
  act(() => {
    pairRef.current?.();
  });
  await waitFor(() => expect(summary.closest("details")).toHaveAttribute("open"));
  await waitFor(() => expect(summary).toHaveFocus());
});
