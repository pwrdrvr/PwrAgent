import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryReturnState } from "@pwragent/shared/factory-settings-return";
import { FactoryReturnBar } from "../FactoryReturnBar";

afterEach(cleanup);

function returnApi(initial: FactoryReturnState | null) {
  let held = initial;
  let reroute: (() => void) | undefined;
  const api = {
    readFactorySettingsReturn: vi.fn(async () => held),
    completeFactorySettingsReturn: vi.fn(async (_returnToFactory: boolean) => {
      held = null;
    }),
    onOpenSettingsRequested: vi.fn((listener: () => void) => {
      reroute = listener;
      return () => {
        reroute = undefined;
      };
    }),
  };
  return {
    api,
    hold(next: FactoryReturnState | null) {
      held = next;
    },
    reroute: () => reroute?.(),
  };
}

const backlogPlace: FactoryReturnState = {
  projectKey: "directory:/work/acme-app",
  projectLabel: "acme-app",
  view: "backlog",
  tracker: "linear",
};

describe("Settings Back to Factory bar (I5)", () => {
  it("shows nothing while main holds no Factory place", async () => {
    const { api } = returnApi(null);
    render(<FactoryReturnBar desktopApi={api as never} />);
    await waitFor(() => expect(api.readFactorySettingsReturn).toHaveBeenCalled());
    expect(screen.queryByTestId("settings-factory-return")).toBeNull();
  });

  it("names the held place and returns to Factory on Back", async () => {
    const { api } = returnApi(backlogPlace);
    render(<FactoryReturnBar desktopApi={api as never} />);
    const bar = await screen.findByTestId("settings-factory-return");
    expect(bar).toHaveTextContent("Connecting Linear · acme-app · Backlog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back to Factory" }));
    });
    expect(api.completeFactorySettingsReturn).toHaveBeenCalledExactlyOnceWith(true);
    expect(screen.queryByTestId("settings-factory-return")).toBeNull();
  });

  it("drops the held place without leaving Settings on Stay in Settings", async () => {
    const { api } = returnApi(backlogPlace);
    render(<FactoryReturnBar desktopApi={api as never} />);
    const stay = await screen.findByRole("button", { name: "Stay in Settings" });
    await act(async () => {
      fireEvent.click(stay);
    });
    expect(api.completeFactorySettingsReturn).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.queryByTestId("settings-factory-return")).toBeNull();
  });

  it("offers the setup step when Connect started inside guided setup", async () => {
    const { api } = returnApi({ ...backlogPlace, tracker: "atlassian", step: "workflow" });
    render(<FactoryReturnBar desktopApi={api as never} />);
    const back = await screen.findByRole("button", { name: "Back to Factory setup" });
    expect(screen.getByTestId("settings-factory-return")).toHaveTextContent("Connecting Jira · acme-app · Setup step 2");
    await act(async () => {
      fireEvent.click(back);
    });
    expect(api.completeFactorySettingsReturn).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("re-reads the held place when a later Connect re-routes open Settings", async () => {
    const { api, hold, reroute } = returnApi(null);
    render(<FactoryReturnBar desktopApi={api as never} />);
    await waitFor(() => expect(api.readFactorySettingsReturn).toHaveBeenCalledTimes(1));
    hold({ ...backlogPlace, tracker: "github", view: "queue" });
    await act(async () => {
      reroute();
    });
    expect(await screen.findByTestId("settings-factory-return")).toHaveTextContent(
      "Connecting GitHub Issues · acme-app · Queue",
    );
  });
});
