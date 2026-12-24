import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ServiceUiRequest,
  ServiceUiResponse,
  ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import { ThreadServices } from "../ThreadServices";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const service: ThreadService = {
  backend: "codex", threadId: "fixture-thread", serviceId: "fixture-service", ownerInstanceId: "fixture-owner",
  ownerSessionId: "fixture-session", address: "127.0.0.1", port: 3000, protocol: "http", name: "Preview app",
  description: "Invented development data", createdAt: 1000, expiresAt: 9_000_000,
};

it("keeps advertisement separate from explicit Forward Port and Open in Browser, and releases the selected thread on unmount", async () => {
  let state: ServiceUiResponse = { services: [service], forwards: [] };
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "connect") state = { ...state, forwards: [{ forwardId: "forward", service, localPort: 43210,
      url: "http://127.0.0.1:43210/", sentBytes: 0, receivedBytes: 0 }] };
    if (request.action === "disconnect") state = { ...state, forwards: [] };
    return state;
  });
  const view = render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" ownerLabel="Fixture Mac" />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Ports (1)" })).toBeInTheDocument());
  expect(api.mock.calls.map(([request]) => request.action)).toEqual(["watch"]);
  fireEvent.click(screen.getByRole("button", { name: "Ports (1)" }));
  expect(screen.getByText("127.0.0.1:3000 on Fixture Mac")).toBeInTheDocument();
  expect(screen.getByText("Not forwarded")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Open in Browser" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Forward Port" }));
  await screen.findByRole("button", { name: "Stop Forwarding" });
  expect(api.mock.calls.filter(([request]) => request.action === "open")).toHaveLength(0);
  expect(screen.getByText("127.0.0.1:3000 on Fixture Mac").closest(".thread-services__mapping")).toHaveTextContent("127.0.0.1:43210→127.0.0.1:3000 on Fixture Mac");
  // The collapsed bar names the live local address, so the forward is visible without expanding.
  expect(screen.getByRole("button", { name: "Ports (1)" })).toHaveAccessibleDescription("Forwarding127.0.0.1:43210");
  expect(screen.getByRole("button", { name: "Open 127.0.0.1:43210 in Browser" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open in Browser" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "open", forwardId: "forward", instanceId: "fixture-owner", threadId: "fixture-thread" })));
  view.unmount();
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ action: "leave", instanceId: "fixture-owner", threadId: "fixture-thread" }));
});

it("stays hidden on a thread with no ports, including an owner without service support", async () => {
  const api = vi.fn(async (): Promise<ServiceUiResponse> => { throw new Error("Owner requires service_forward_v1 support."); });
  render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />);
  await waitFor(() => expect(api).toHaveBeenCalled());
  expect(screen.queryByRole("region", { name: "Thread ports" })).not.toBeInTheDocument();
});

it("shows a lookup error without offering a connection once the thread had ports", async () => {
  vi.useFakeTimers();
  let fail = false;
  const api = vi.fn(async (): Promise<ServiceUiResponse> => {
    if (fail) throw new Error("Owner requires service_forward_v1 support.");
    return { services: [service], forwards: [] };
  });
  await act(async () => { render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />); });
  fail = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  fireEvent.click(screen.getByRole("button", { name: "Ports (0)" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Owner requires");
  expect(screen.queryByRole("button", { name: "Forward Port" })).not.toBeInTheDocument();
});

it("explains before a click that the owner has forwarding switched off", async () => {
  const api = vi.fn(async (_request: ServiceUiRequest): Promise<ServiceUiResponse> => ({ services: [service], forwards: [], forwarding: "blocked" }));
  render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" ownerLabel="Fixture Mac" />);
  const toggle = await screen.findByRole("button", { name: "Ports (1)" });
  expect(toggle).toHaveAccessibleDescription("Forwarding is off on Fixture Mac");
  fireEvent.click(toggle);
  const forward = screen.getByRole("button", { name: "Forward Port" });
  expect(forward).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(forward);
  expect(api.mock.calls.map(([request]) => request.action)).not.toContain("connect");
  expect(screen.getByText("Turn on Allow port forwarding in Fixture Mac’s Federation settings.", { selector: "p" })).toBeInTheDocument();
});

it("shows the owner which peers are forwarding its port and links to Settings when it is off", async () => {
  let state: ServiceUiResponse = { services: [service], forwards: [], forwarding: "allowed", inbound: [{ serviceId: service.serviceId, peerLabels: ["Fixture Laptop"] }] };
  const api = vi.fn(async (): Promise<ServiceUiResponse> => state);
  const openSettings = vi.fn();
  const view = render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" onOpenFederationSettings={openSettings} />);
  const toggle = await screen.findByRole("button", { name: "Ports (1)" });
  expect(toggle).toHaveAccessibleDescription("Forwarded to Fixture Laptop");
  fireEvent.click(toggle);
  expect(screen.getByText("In use by Fixture Laptop")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Forward Port" })).not.toBeInTheDocument();
  view.unmount();
  state = { services: [service], forwards: [], forwarding: "blocked", inbound: [] };
  render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" onOpenFederationSettings={openSettings} />);
  const blocked = await screen.findByRole("button", { name: "Ports (1)" });
  expect(blocked).toHaveAccessibleDescription("Forwarding is off on this machine");
  fireEvent.click(blocked);
  fireEvent.click(screen.getByRole("button", { name: "Federation Settings" }));
  expect(openSettings).toHaveBeenCalledTimes(1);
});

it("restores an invalidated watch after a runtime restart without reconnecting forwards", async () => {
  vi.useFakeTimers();
  let registered = false;
  let state: ServiceUiResponse = { services: [service], forwards: [] };
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "watch") registered = true;
    if (!registered) throw new Error("Service viewer closed or changed thread.");
    if (request.action === "connect") state = { ...state, forwards: [{ forwardId: "forward", service, localPort: 43210,
      url: "http://127.0.0.1:43210/", sentBytes: 0, receivedBytes: 0 }] };
    return state;
  });
  await act(async () => { render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />); });
  fireEvent.click(screen.getByRole("button", { name: "Ports (1)" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Forward Port" })); });
  expect(screen.getByRole("button", { name: "Stop Forwarding" })).toBeInTheDocument();
  // A runtime restart drops watches and forwards while the renderer stays mounted.
  registered = false;
  state = { services: [service], forwards: [] };
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole("button", { name: "Forward Port" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(api.mock.calls.map(([request]) => request.action)).toEqual(["watch", "connect", "watch"]);
  expect(api.mock.calls[2]![0].viewId).toBe(api.mock.calls[0]![0].viewId);
});

it("ignores a cancelled watch response without clearing state or disturbing a newer mounted view", async () => {
  vi.useFakeTimers();
  let nextCancelled = false;
  const pendingFirst = Promise.withResolvers<ServiceUiResponse>();
  const service2: ThreadService = { ...service, threadId: "fixture-thread-2", serviceId: "fixture-service-2", port: 3001, name: "Second app" };
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "leave") return { services: [], forwards: [] };
    if (request.threadId === "fixture-thread") return await pendingFirst.promise;
    if (nextCancelled) return { services: [], forwards: [], cancelled: true };
    return { services: [service2], forwards: [] };
  });

  // Mount thread 1 with an in-flight watch, then switch to thread 2 before it settles.
  const view = render(<ThreadServices key="t1" api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />);
  await act(async () => {
    view.rerender(<ThreadServices key="t2" api={api} backend="codex" threadId="fixture-thread-2" instanceId="fixture-owner" />);
  });
  expect(screen.getByRole("button", { name: "Ports (1)" })).toBeInTheDocument();

  // The stale watch resolves as cancelled; thread 2 stays intact with no error.
  await act(async () => {
    pendingFirst.resolve({ services: [], forwards: [], cancelled: true });
    await Promise.resolve();
  });
  expect(screen.getByRole("button", { name: "Ports (1)" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();

  // While mounted, a cancelled poll response leaves existing services intact and keeps polling.
  nextCancelled = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByRole("button", { name: "Ports (1)" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();

  nextCancelled = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(api.mock.calls.filter(([request]) => request.threadId === "fixture-thread-2" && request.action === "watch")).toHaveLength(3);
});

it("does not let an earlier in-flight watch overwrite a newer manual connect response", async () => {
  vi.useFakeTimers();
  const stalePoll = Promise.withResolvers<ServiceUiResponse>();
  let watchCount = 0;
  const connectedForward: ServiceUiResponse["forwards"][number] = {
    forwardId: "forward-1",
    service,
    localPort: 43210,
    url: "http://127.0.0.1:43210/",
    sentBytes: 0,
    receivedBytes: 0,
  };
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "watch") {
      watchCount += 1;
      if (watchCount === 1) return { services: [service], forwards: [] };
      return await stalePoll.promise;
    }
    if (request.action === "connect") {
      return { services: [service], forwards: [connectedForward] };
    }
    return { services: [], forwards: [] };
  });

  await act(async () => {
    render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />);
  });
  fireEvent.click(screen.getByRole("button", { name: "Ports (1)" }));

  // Start the 3-second background watch poll before clicking Forward Port.
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(watchCount).toBe(2);

  // Manual connect finishes while the earlier watch is still in flight.
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Forward Port" })); });
  expect(screen.getByRole("button", { name: "Stop Forwarding" })).toBeInTheDocument();

  // Earlier watch resolves with stale pre-connect state: must not revert Stop Forwarding.
  await act(async () => {
    stalePoll.resolve({ services: [service], forwards: [] });
    await Promise.resolve();
  });
  expect(screen.getByRole("button", { name: "Stop Forwarding" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("backs off watch polling exponentially on consecutive failures and resets to 3s on recovery", async () => {
  vi.useFakeTimers();
  let shouldFail = true;
  let watchCalls = 0;
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "watch") {
      watchCalls += 1;
      if (shouldFail) throw new Error("Federation request timed out: services.v1.list");
      return { services: [service], forwards: [] };
    }
    return { services: [], forwards: [] };
  });

  await act(async () => {
    render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" />);
  });
  expect(watchCalls).toBe(1);

  // First failure backs off to 6s (not 3s).
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(watchCalls).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(watchCalls).toBe(2);

  // Second failure backs off to 12s.
  await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
  expect(watchCalls).toBe(2);
  shouldFail = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(watchCalls).toBe(3);

  // Recovery resets poll cadence back to 3s.
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(watchCalls).toBe(4);
});

it("offers a server nobody declared: opens it through a forward, and stops it", async () => {
  let servers: ServiceUiResponse["servers"] = [{ serverId: "200:start", port: 5173, command: "node" }];
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "open_link") return { services: [], forwards: [], linkUrl: "http://127.0.0.1:43210/" };
    if (request.action === "stop_server") servers = [];
    return { services: [], forwards: [], servers };
  });
  render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" instanceId="fixture-owner" ownerLabel="Fixture Mac" />);
  fireEvent.click(await screen.findByRole("button", { name: "Ports (1)" }));
  expect(screen.getByText("localhost:5173 on Fixture Mac")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open Port 5173 in Browser" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "open_link", url: "http://localhost:5173/", instanceId: "fixture-owner" })));
  // The link's own reply lists no ports, and must not empty the panel.
  await waitFor(() => expect(screen.getByRole("button", { name: "Stop Server on Port 5173" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Stop Server on Port 5173" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Thread ports" })).not.toBeInTheDocument());
  expect(api).toHaveBeenCalledWith(expect.objectContaining({ action: "stop_server", serverId: "200:start", port: 5173 }));
});

it("shows a declared port once, with Stop Server while its process runs", async () => {
  const api = vi.fn(async (): Promise<ServiceUiResponse> => ({
    services: [service], forwards: [], forwarding: "allowed", servers: [{ serverId: "200:start", port: 3000, command: "node" }],
  }));
  render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" />);
  fireEvent.click(await screen.findByRole("button", { name: "Ports (1)" }));
  expect(screen.getByText("Preview app")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Stop Server on Port 3000" })).toBeInTheDocument();
});

it("does not look for servers while the window is hidden, and keeps the ones it found", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const api = vi.fn(async (request: ServiceUiRequest): Promise<ServiceUiResponse> => ({
    services: [], forwards: [], ...(request.discover ? { servers: [{ serverId: "200:start", port: 5173, command: "node" }] } : {}),
  }));
  try {
    await act(async () => { render(<ThreadServices api={api} backend="codex" threadId="fixture-thread" />); });
    expect(screen.getByRole("button", { name: "Ports (1)" })).toHaveAccessibleDescription("Running on this machine");
    hidden.mockReturnValue(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(api.mock.calls.map(([request]) => request.discover)).toEqual([true, false]);
    expect(screen.getByRole("button", { name: "Ports (1)" })).toBeInTheDocument();
  } finally {
    hidden.mockRestore();
  }
});
