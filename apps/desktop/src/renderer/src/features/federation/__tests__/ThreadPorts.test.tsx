import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ServiceForward,
  ServiceUiRequest,
  ServiceUiResponse,
  ThreadServer,
  ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import type { ThreadPortsDock } from "../../thread-detail/context-panels/context-tab";
import { ThreadPortsPanel } from "../ThreadPorts";
import { useThreadPortsDock } from "../useThreadPortsDock";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const service: ThreadService = {
  backend: "codex", threadId: "fixture-thread", serviceId: "fixture-service", ownerInstanceId: "fixture-owner",
  ownerSessionId: "fixture-session", address: "127.0.0.1", port: 3000, protocol: "http", name: "Preview app",
  description: "Invented development data", createdAt: 1000, expiresAt: 9_000_000,
};
const forward: ServiceForward = {
  forwardId: "forward", service, localPort: 43210, url: "http://127.0.0.1:43210/", sentBytes: 0, receivedBytes: 0,
};
const node: ThreadServer = { serverId: "200:start", port: 5173, command: "node" };

type Api = (request: ServiceUiRequest) => Promise<ServiceUiResponse>;
function Ports({ api, remote = false, copyText, onSettings, initialDock = "header" }: {
  api: Api;
  remote?: boolean;
  copyText?: (text: string) => Promise<void>;
  onSettings?: () => void;
  initialDock?: ThreadPortsDock;
}) {
  const [dock, setDock] = useState<ThreadPortsDock>(initialDock);
  const [tab, setTab] = useState("info");
  const ports = useThreadPortsDock({
    api, backend: "codex", threadId: "fixture-thread", instanceId: remote ? "fixture-owner" : undefined,
    ownerLabel: remote ? "Fixture Mac" : undefined, dock, onDockChange: setDock, onOpenTab: () => setTab("ports"),
    desktopApi: copyText ? { copyText } : undefined, onOpenFederationSettings: onSettings,
  });
  return (
    <>
      <header>{ports.header}</header>
      <aside aria-label={`Rail on ${tab}`}>
        {ports.sidebar ? <><button id="context-rail-tab-ports" type="button">Rail tab</button><ThreadPortsPanel {...ports.sidebar} /></> : null}
      </aside>
      <p>outside</p>
    </>
  );
}

const button = () => screen.queryByRole("button", { name: /Ports/u });
async function openPopover(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: /Ports/u }));
  return screen.getByRole("dialog", { name: "Ports" });
}
function choose(row: string, item: string): void {
  fireEvent.click(screen.getByRole("button", { name: `More actions for ${row}` }));
  fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${item}`, "u") }));
}

it("keeps forwarding apart from opening, and releases the thread on unmount", async () => {
  let forwards: ServiceForward[] = [];
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "connect") forwards = [forward];
    if (request.action === "disconnect") forwards = [];
    return { services: [service], forwards };
  });
  const view = render(<Ports api={api} remote />);
  await openPopover();
  expect(screen.getByRole("heading", { name: "Ports on Fixture Mac" })).toBeInTheDocument();
  expect(screen.getByText("Invented development data")).toBeInTheDocument();
  choose("Preview app", "Forward Port");
  expect(await screen.findByText("Forwarded to 127.0.0.1:43210")).toBeInTheDocument();
  expect(button()).toHaveAccessibleName("1 server, forwarding, Ports");
  expect(api.mock.calls.map(([request]) => request.action)).toEqual(["watch", "connect"]);
  fireEvent.click(screen.getByRole("button", { name: ":3000 Open in Browser" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "open", serviceId: "fixture-service", forwardId: "forward" })));
  await waitFor(() => expect(screen.getByRole("button", { name: ":3000 Open in Browser" })).not.toHaveAttribute("aria-disabled"));
  choose("Preview app", "Stop Forwarding");
  await waitFor(() => expect(screen.queryByText(/Forwarded to/u)).not.toBeInTheDocument());
  view.unmount();
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ action: "leave", threadId: "fixture-thread" }));
});

it("stays hidden on a thread with no ports, including an owner without service support", async () => {
  const api = vi.fn(async (): Promise<ServiceUiResponse> => { throw new Error("Owner requires service_forward_v1 support."); });
  render(<Ports api={api} remote />);
  await waitFor(() => expect(api).toHaveBeenCalled());
  expect(button()).not.toBeInTheDocument();
});

it("shows a lookup error, and no row to click, once the thread had ports", async () => {
  vi.useFakeTimers();
  let fail = false;
  const api = vi.fn(async (): Promise<ServiceUiResponse> => {
    if (fail) throw new Error("Owner requires service_forward_v1 support.");
    return { services: [service], forwards: [] };
  });
  await act(async () => { render(<Ports api={api} remote />); });
  fail = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole("button", { name: "Ports, no servers running" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Owner requires");
  expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
});

it("says once that the owner forwards nothing, and offers no control that would fail", async () => {
  const api = vi.fn(async (_request: ServiceUiRequest): Promise<ServiceUiResponse> => ({ services: [service], forwards: [], forwarding: "blocked" }));
  render(<Ports api={api} remote />);
  const popover = await openPopover();
  expect(within(popover).getByText("Fixture Mac doesn’t allow port forwarding.")).toBeInTheDocument();
  expect(within(popover).getByText(":3000")).toBeInTheDocument();
  expect(within(popover).getAllByRole("button").map((entry) => entry.textContent)).toEqual(["Move to sidebar"]);
});

it("names the machines using a local port, and links to the setting that blocks them", async () => {
  let blocked = false;
  const onSettings = vi.fn();
  const api = vi.fn(async (): Promise<ServiceUiResponse> => blocked
    ? { services: [service], forwards: [], forwarding: "blocked", inbound: [] }
    : { services: [service], forwards: [], forwarding: "allowed", inbound: [{ serviceId: "fixture-service", peerLabels: ["Laptop", "iPhone"] }] });
  vi.useFakeTimers();
  await act(async () => { render(<Ports api={api} onSettings={onSettings} />); });
  fireEvent.click(screen.getByRole("button", { name: "1 server, forwarding, Ports" }));
  expect(screen.getByText("In use by Laptop, iPhone")).toBeInTheDocument();
  blocked = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole("button", { name: "Federation Settings" }));
  expect(onSettings).toHaveBeenCalledOnce();
});

it("opens and copies a local port as it is, declared or not", async () => {
  const copyText = vi.fn(async () => undefined);
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({ services: [service], forwards: [], servers: [node] }));
  render(<Ports api={api} copyText={copyText} />);
  await openPopover();
  for (const [name, port] of [["Preview app", 3000], ["node", 5173]] as const) {
    await waitFor(() => expect(screen.getByRole("button", { name: `:${port} Open in Browser` })).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(screen.getByRole("button", { name: `:${port} Open in Browser` }));
    await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "open_link", url: `http://localhost:${port}/` })));
    choose(name, "Copy Address");
    expect(copyText).toHaveBeenLastCalledWith(`localhost:${port}`);
  }
});

it("forwards a TCP port without offering to open it", async () => {
  const database = { ...service, protocol: "tcp" as const, port: 5432, name: "Database" };
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({ services: [database], forwards: [] }));
  render(<Ports api={api} remote />);
  await openPopover();
  fireEvent.click(screen.getByRole("button", { name: ":5432 Forward Port" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "connect", serviceId: "fixture-service" })));
  fireEvent.click(screen.getByRole("button", { name: "More actions for Database" }));
  expect(screen.queryByRole("menuitem", { name: /Open in Browser/u })).not.toBeInTheDocument();
});

it("offers a server nobody declared: opens it through a forward, stops it, and stays until the thread is left", async () => {
  let servers: ThreadServer[] = [node];
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "open_link") return { services: [], forwards: [], linkUrl: "http://127.0.0.1:43210/" };
    if (request.action === "stop_server") servers = [];
    return { services: [], forwards: [], servers };
  });
  render(<Ports api={api} remote />);
  await openPopover();
  fireEvent.click(screen.getByRole("button", { name: ":5173 Open in Browser" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "open_link", url: "http://localhost:5173/", instanceId: "fixture-owner" })));
  // The link's own reply lists no ports, and must not empty the list.
  await waitFor(() => expect(screen.getByRole("button", { name: ":5173 Open in Browser" })).not.toHaveAttribute("aria-disabled"));
  choose("node", "Stop Server");
  expect(await screen.findByText("No servers running.")).toBeInTheDocument();
  expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "stop_server", serverId: "200:start", port: 5173 }));
  expect(button()).toHaveAccessibleName("Ports, no servers running");
});

it("shows a failed stop on its own row", async () => {
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "stop_server") throw new Error("The server on port 5173 did not stop.");
    return { services: [service], forwards: [], servers: [node] };
  });
  render(<Ports api={api} />);
  await openPopover();
  choose("node", "Stop Server");
  const alert = await screen.findByRole("alert");
  expect(alert.closest("li")).toHaveTextContent("node");
  expect(alert).toHaveTextContent("did not stop");
});

it("folds short-lived servers away, and shows no control for a thread that has nothing else", async () => {
  vi.useFakeTimers();
  const helper: ThreadServer = { serverId: "300:start", port: 57667, command: "python3", shortLived: true };
  let servers = [helper];
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({ services: [], forwards: [], servers }));
  await act(async () => { render(<Ports api={api} />); });
  expect(button()).not.toBeInTheDocument();
  servers = [node, helper];
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole("button", { name: "1 server, Ports" }));
  expect(screen.queryByText("python3")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Short-lived/u }));
  expect(screen.getByText("python3")).toBeInTheDocument();
});

it("shows the list in one place, and sends focus after it each way", async () => {
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({ services: [service], forwards: [] }));
  render(<Ports api={api} />);
  await openPopover();
  fireEvent.click(screen.getByRole("button", { name: "Move to sidebar" }));
  expect(button()).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(within(screen.getByRole("complementary", { name: "Rail on ports" })).getByText("Preview app")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Rail tab" })).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Show in header" }));
  expect(screen.queryByText("Preview app")).not.toBeInTheDocument();
  expect(button()).toHaveFocus();
  // The move kept the list, so nothing looked again.
  expect(api).toHaveBeenCalledOnce();
});

it("closes on Escape and on a press outside, but not on a press in a row's menu", async () => {
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({ services: [service], forwards: [], servers: [node] }));
  render(<Ports api={api} />);
  const popover = await openPopover();
  fireEvent.click(within(popover).getByRole("button", { name: "More actions for node" }));
  fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Stop Server" }));
  expect(popover).toBeInTheDocument();
  fireEvent.click(within(popover).getByRole("button", { name: "More actions for node" }));
  fireEvent.pointerDown(screen.getByText("outside"));
  expect(popover).not.toBeInTheDocument();
  await openPopover();
  act(() => { button()!.focus(); });
  fireEvent.keyDown(button()!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(button()).toHaveFocus();
});

it("watches again on every poll, so a restarted runtime finds this view", async () => {
  vi.useFakeTimers();
  const api = vi.fn(async (_request: ServiceUiRequest): Promise<ServiceUiResponse> => ({ services: [service], forwards: [] }));
  await act(async () => { render(<Ports api={api} remote />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(api.mock.calls.map(([request]) => request.action)).toEqual(["watch", "watch"]);
  expect(api.mock.calls[1]![0].viewId).toBe(api.mock.calls[0]![0].viewId);
});

it("ignores a cancelled watch, and a poll that a click overtook", async () => {
  vi.useFakeTimers();
  const stale = Promise.withResolvers<ServiceUiResponse>();
  let polls = 0;
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "connect") return { services: [service], forwards: [forward] };
    polls += 1;
    if (polls === 1) return { services: [service], forwards: [] };
    if (polls === 2) return { services: [], forwards: [], cancelled: true };
    return await stale.promise;
  });
  await act(async () => { render(<Ports api={api} remote />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole("button", { name: "1 server, Ports" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(polls).toBe(3);
  choose("Preview app", "Forward Port");
  await act(async () => {});
  expect(screen.getByText("Forwarded to 127.0.0.1:43210")).toBeInTheDocument();
  await act(async () => { stale.resolve({ services: [service], forwards: [] }); });
  expect(screen.getByText("Forwarded to 127.0.0.1:43210")).toBeInTheDocument();
});

it("backs off after consecutive failures, and returns to 3 seconds on recovery", async () => {
  vi.useFakeTimers();
  let fail = true;
  const api = vi.fn(async (): Promise<ServiceUiResponse> => {
    if (fail) throw new Error("Federation request timed out: services.v1.list");
    return { services: [service], forwards: [] };
  });
  await act(async () => { render(<Ports api={api} remote />); });
  // Failures wait 6, then 12 seconds.
  for (const [wait, calls] of [[3000, 1], [3000, 2], [11_000, 2]] as const) {
    await act(async () => { await vi.advanceTimersByTimeAsync(wait); });
    expect(api).toHaveBeenCalledTimes(calls);
  }
  fail = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(api).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(api).toHaveBeenCalledTimes(4);
});

it("does not look for servers while the window is hidden, and keeps the ones it found", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => ({
    services: [], forwards: [], ...(request.discover ? { servers: [node] } : {}),
  }));
  try {
    await act(async () => { render(<Ports api={api} />); });
    hidden.mockReturnValue(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(api.mock.calls.map(([request]) => request.discover)).toEqual([true, false]);
    expect(button()).toHaveAccessibleName("1 server, Ports");
  } finally {
    hidden.mockRestore();
  }
});
