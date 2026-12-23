import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { OpenThreadLinkProvider, useOpenThreadLink, useThreadLinks } from "../thread-links";

const LINK = "http://127.0.0.1:43117/";
const openWindow = vi.fn();
beforeEach(() => { vi.stubGlobal("open", openWindow); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  openWindow.mockReset();
});

function TerminalStandIn() {
  const open = useOpenThreadLink();
  return <button type="button" onClick={() => open(LINK)}>terminal link</button>;
}

function Thread({ api, instanceId, threadId = "thread" }: {
  api: (request: ServiceUiRequest) => Promise<ServiceUiResponse>;
  instanceId?: string;
  threadId?: string;
}) {
  const links = useThreadLinks({ api, backend: "claude", threadId, instanceId, ownerLabel: "Fixture Mac" });
  return (
    <OpenThreadLinkProvider value={links.open}>
      <section onClickCapture={links.onLinkClick} onAuxClickCapture={links.onLinkClick}>
        {links.notice}
        <a href={LINK} target="_blank" rel="noreferrer"><b>the page</b></a>
        <a href="https://example.com/" target="_blank" rel="noreferrer">the site</a>
        <TerminalStandIn />
      </section>
    </OpenThreadLinkProvider>
  );
}

const opened = async (): Promise<ServiceUiResponse> => ({ services: [], forwards: [], linkUrl: LINK });

describe("links in a thread that runs on another machine", () => {
  it("opens loopback links through a forward from primary, middle and terminal clicks", async () => {
    const api = vi.fn((_request: ServiceUiRequest) => opened());
    render(<Thread api={api} instanceId="owner" />);
    const page = screen.getByText("the page");
    // fireEvent returns false when the default (a browser window) was prevented.
    await act(async () => { expect(fireEvent.click(page)).toBe(false); });
    await act(async () => { expect(fireEvent(page, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }))).toBe(false); });
    await act(async () => { fireEvent.click(screen.getByText("terminal link")); });
    expect(api).toHaveBeenCalledTimes(3);
    expect(api).toHaveBeenLastCalledWith({ action: "open_link", viewId: "thread-link", backend: "claude", threadId: "thread", instanceId: "owner", url: LINK });
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("leaves other sites, context clicks, and this machine's own threads alone", () => {
    const api = vi.fn((_request: ServiceUiRequest) => opened());
    const view = render(<Thread api={api} instanceId="owner" />);
    expect(fireEvent.click(screen.getByText("the site"))).toBe(true);
    expect(fireEvent(screen.getByText("the page"), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }))).toBe(true);
    view.rerender(<Thread api={api} />);
    expect(fireEvent.click(screen.getByText("the page"))).toBe(true);
    fireEvent.click(screen.getByText("terminal link"));
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(LINK, "_blank", "noopener,noreferrer");
    expect(api).not.toHaveBeenCalled();
  });

  it("opens once for repeated clicks and reports only a slow forward", async () => {
    vi.useFakeTimers();
    const reply = Promise.withResolvers<ServiceUiResponse>();
    const api = vi.fn((_request: ServiceUiRequest) => reply.promise);
    render(<Thread api={api} instanceId="owner" />);
    fireEvent.click(screen.getByText("the page"));
    fireEvent.click(screen.getByText("the page"));
    expect(api).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(400); });
    expect(screen.getByRole("status")).toHaveTextContent("Forwarding port 43117 from Fixture Mac…");
    await act(async () => { reply.resolve(await opened()); });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says why a link did not open, offers the link as written, and forgets it on another thread", async () => {
    const api = vi.fn(async (_request: ServiceUiRequest): Promise<ServiceUiResponse> => {
      throw new Error("Error invoking remote method 'pwragent:services': Error: handler_failed: Nothing is listening on port 43117.");
    });
    const view = render(<Thread api={api} instanceId="owner" />);
    const click = async () => { await act(async () => { fireEvent.click(screen.getByText("the page")); }); };
    await click();
    expect(screen.getByRole("alert")).toHaveTextContent(/^Could not open port 43117 on Fixture Mac\. Nothing is listening on port 43117\./);
    expect(openWindow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open Here Anyway" }));
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await click();
    view.rerender(<Thread api={api} instanceId="owner" threadId="other" />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
