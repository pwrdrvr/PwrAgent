import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { startInProcessFederationGateway } from "./fixtures/federation-gateway";

test("remote thread services explicitly connect real HTTP and WS and release on disconnect", async ({ browserName: _browserName }, testInfo) => {
  const http = createServer((_request, response) => response.end("Invented preview data"));
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => socket.on("message", (data) => socket.send(`reload:${data}`)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const ownerPort = (http.address() as AddressInfo).port;
  const gateway = await startInProcessFederationGateway({
    instanceLabel: "Fixture development host",
    threads: [{ id: "service-fixture", title: "Preview development app", updatedAt: 2000 }],
    threadServices: [{ threadId: "service-fixture", args: { port: ownerPort, name: "Development preview", protocol: "http", description: "Invented HTTP and WebSocket fixture" } }],
  });
  let app: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
  let browserSocket: WebSocket | undefined;
  try {
    app = await launchElectronApp({ fixturePath: path.join(process.cwd(), "e2e/fixtures/smoke/replay.fixture.json"), secretStorage: "memory" });
    const { window, electronApp } = app;
    await window.getByRole("button", { name: "Open settings" }).click();
    await window.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Federation", exact: true }).click();
    await window.getByText("Full invites", { exact: true }).click();
    await window.getByLabel("Import invite").fill(gateway.invite);
    await window.getByRole("button", { name: "Import invite" }).click();
    await gateway.waitForConnection();
    await expect(window.getByRole("region", { name: "Connection" }).getByText("Connected", { exact: true })).toBeVisible();
    const opened = electronApp.waitForEvent("window");
    await window.getByRole("button", { name: "Browse remote threads" }).click();
    const remote = await opened;
    await remote.waitForLoadState("domcontentloaded");
    await remote.getByRole("button", { name: "Preview development app", exact: true }).click();
    const services = remote.getByRole("region", { name: "Thread ports" });
    const rail = remote.locator(".context-rail");
    await expect(rail).toBeVisible();
    const railBefore = await rail.boundingBox();
    expect(railBefore).not.toBeNull();
    await services.getByRole("button", { name: "Ports (1)", exact: true }).click();
    await expect(services.getByText("Development preview", { exact: true })).toBeVisible();
    const railAfter = await rail.boundingBox();
    const servicesBox = await services.boundingBox();
    expect(railAfter).not.toBeNull();
    expect(servicesBox).not.toBeNull();
    // Expanding services must neither move the rail nor put controls beneath it.
    expect(railAfter!.y).toBeCloseTo(railBefore!.y, 0);
    expect(servicesBox!.x + servicesBox!.width).toBeLessThanOrEqual(railAfter!.x + 1);
    await expect(services.getByRole("button", { name: "Open in Browser", exact: true })).toHaveCount(0);
    await remote.screenshot({ path: testInfo.outputPath("services-available.png") });
    await services.getByRole("button", { name: "Forward Port", exact: true }).click();
    await expect(services.getByRole("button", { name: "Stop Forwarding", exact: true })).toBeVisible();
    // The collapsed bar's Open button names the live local address. Read the
    // port from its accessible name, not from the row's flex layout text.
    const openLabel = await services
      .getByRole("button", { name: /^Open 127\.0\.0\.1:\d+ in Browser$/ })
      .getAttribute("aria-label");
    const localPort = Number(openLabel?.match(/127\.0\.0\.1:(\d+)/)?.[1]);
    expect(localPort).toBeGreaterThan(0);
    expect(localPort).not.toBe(ownerPort);
    const url = `http://127.0.0.1:${localPort}/`;
    expect(await (await fetch(url)).text()).toBe("Invented preview data");
    browserSocket = new WebSocket(url.replace("http:", "ws:"));
    await once(browserSocket, "open");
    const message = once(browserSocket, "message");
    browserSocket.send("fixture-change");
    expect(String((await message)[0])).toBe("reload:fixture-change");
    await remote.screenshot({ path: testInfo.outputPath("services-connected.png") });
    const closed = once(browserSocket, "close");
    await services.getByRole("button", { name: "Stop Forwarding", exact: true }).click();
    await closed;
    await expect(services.getByRole("button", { name: "Forward Port", exact: true })).toBeVisible();
    await expect(fetch(url)).rejects.toThrow();
    await services.getByRole("button", { name: "Remove Advertisement", exact: true }).click();
    await expect(services).toHaveCount(0);
  } finally {
    browserSocket?.terminate();
    await app?.close();
    await gateway.close();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

test("a localhost link in a remote thread opens through a forward the agent never declared", async ({ browserName: _browserName }, testInfo) => {
  const http = createServer((request, response) => response.end(`Invented page at ${request.url}`));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const ownerPort = (http.address() as AddressInfo).port;
  const link = `http://127.0.0.1:${ownerPort}/connect?device=a`;
  const message = { type: "message" as const, id: "link-message", role: "assistant" as const, text: `The test page is ready: [open the test page](${link})` };
  const gateway = await startInProcessFederationGateway({
    instanceLabel: "Fixture development host",
    threads: [{
      id: "link-fixture", title: "Check device sign-in", updatedAt: 2000,
      replay: { entries: [message], messages: [message], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }],
  });
  let app: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
  try {
    app = await launchElectronApp({ fixturePath: path.join(process.cwd(), "e2e/fixtures/smoke/replay.fixture.json"), secretStorage: "memory" });
    const { window, electronApp } = app;
    // Record what would reach the operating system's browser.
    await electronApp.evaluate(({ shell }) => {
      const urls: string[] = [];
      (globalThis as unknown as { openedUrls: string[] }).openedUrls = urls;
      shell.openExternal = async (url) => { urls.push(url); };
    });
    const openedUrls = async () => await electronApp.evaluate(() => (globalThis as unknown as { openedUrls: string[] }).openedUrls);
    await window.getByRole("button", { name: "Open settings" }).click();
    await window.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Federation", exact: true }).click();
    await window.getByText("Full invites", { exact: true }).click();
    await window.getByLabel("Import invite").fill(gateway.invite);
    await window.getByRole("button", { name: "Import invite" }).click();
    await gateway.waitForConnection();
    await expect(window.getByRole("region", { name: "Connection" }).getByText("Connected", { exact: true })).toBeVisible();
    const opened = electronApp.waitForEvent("window");
    await window.getByRole("button", { name: "Browse remote threads" }).click();
    const remote = await opened;
    await remote.waitForLoadState("domcontentloaded");
    await remote.getByRole("button", { name: "Check device sign-in", exact: true }).click();
    const services = remote.getByRole("region", { name: "Thread ports" });
    const pageLink = remote.getByRole("link", { name: "open the test page" });
    await expect(pageLink).toBeVisible();
    await expect(services).toHaveCount(0);

    await pageLink.click();
    await expect.poll(async () => (await openedUrls()).length).toBe(1);
    const [forwarded] = await openedUrls();
    // The owner shares this host, so its port is taken and the forward gets another.
    expect(forwarded).not.toBe(link);
    expect(new URL(forwarded!).pathname + new URL(forwarded!).search).toBe("/connect?device=a");
    expect(await (await fetch(forwarded!)).text()).toBe("Invented page at /connect?device=a");
    await expect(services.getByRole("button", { name: "Ports (1)", exact: true })).toBeVisible();
    await remote.screenshot({ path: testInfo.outputPath("link-forwarded.png") });

    await services.getByRole("button", { name: "Ports (1)", exact: true }).click();
    await services.getByRole("button", { name: "Remove Advertisement", exact: true }).click();
    await expect(services).toHaveCount(0);
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await pageLink.click();
    const alert = remote.getByRole("alert").filter({ hasText: `Nothing is listening on port ${ownerPort}` });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole("button", { name: "Open Here Anyway" })).toBeVisible();
    await remote.screenshot({ path: testInfo.outputPath("link-refused.png") });
    expect(await openedUrls()).toHaveLength(1);
  } finally {
    await app?.close();
    await gateway.close();
    if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});
