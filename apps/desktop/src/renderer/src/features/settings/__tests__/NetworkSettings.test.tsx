import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopNetworkSettingsSnapshot,
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { NetworkSettings } from "../NetworkSettings";

afterEach(cleanup);

type Proxy = DesktopNetworkSettingsSnapshot["proxy"];

function snapshot(overrides: Partial<Proxy> = {}): DesktopSettingsSnapshot {
  const unset = { configured: false, source: "unset", writable: true } as const;
  const proxy: Proxy = {
    mode: { value: "manual", source: "config" },
    httpProxy: { value: "", source: "default" },
    httpsProxy: { value: "", source: "default" },
    allProxy: { value: "", source: "default" },
    noProxy: { value: [".corp.example"], source: "config" },
    passwords: { http: unset, https: unset, all: unset },
    inherited: [],
    ...overrides,
  };
  return { network: { proxy } } as unknown as DesktopSettingsSnapshot;
}

function renderPane(proxy: Partial<Proxy> = {}) {
  const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch, _onError?: (message: string) => void) => true);
  const onReplaceSecret = vi.fn(async () => true);
  const onClearSecret = vi.fn(async () => true);
  render(
    <NetworkSettings
      saving={false}
      snapshot={snapshot(proxy)}
      onWriteConfig={onWriteConfig}
      onReplaceSecret={onReplaceSecret}
      onClearSecret={onClearSecret}
    />,
  );
  return { onWriteConfig, onReplaceSecret, onClearSecret };
}

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

describe("NetworkSettings", () => {
  it("shows loopback as always bypassed, with no way to remove it", () => {
    renderPane();
    const always = screen.getByRole("list", { name: "Always bypassed" });
    expect(within(always).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "localhost",
      "127.0.0.1",
      "::1",
    ]);
    expect(within(always).queryAllByRole("button")).toEqual([]);
    const own = screen.getByRole("list", { name: "Your bypass entries" });
    expect(within(own).getByRole("button", { name: "Remove .corp.example" })).toBeInTheDocument();
  });

  it("moves a password typed into a URL to its own field, and saves it only as a secret", async () => {
    const { onWriteConfig, onReplaceSecret } = renderPane();
    const url = screen.getByRole("textbox", { name: "HTTPS proxy URL" });
    fireEvent.change(url, { target: { value: "http://alice:Pa%24%24word@proxy.corp.example:3128" } });
    fireEvent.blur(url);
    expect(url).toHaveValue("http://alice@proxy.corp.example:3128");
    expect(screen.getByLabelText("HTTPS proxy password")).toHaveValue("Pa$$word");
    expect(screen.getByText(/Password moved to its own field/)).toBeInTheDocument();

    save();
    await waitFor(() => expect(onReplaceSecret).toHaveBeenCalledWith("networkHttpsProxyPassword", "Pa$$word"));
    expect(onWriteConfig).toHaveBeenCalledWith(
      { network: { proxy: { httpsProxy: "http://alice@proxy.corp.example:3128" } } },
      expect.any(Function),
    );
    expect(JSON.stringify(onWriteConfig.mock.calls)).not.toContain("Pa$$word");
  });

  it("refuses to save an invalid URL and says why", () => {
    const { onWriteConfig } = renderPane();
    fireEvent.change(screen.getByRole("textbox", { name: "HTTP proxy URL" }), {
      target: { value: "proxy.corp.example:3128" },
    });
    save();
    expect(onWriteConfig).not.toHaveBeenCalled();
    expect(screen.getByText(/Start with a scheme/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "HTTP proxy URL" })).toHaveAttribute("aria-invalid", "true");
  });

  it("adds valid bypass entries, reports invalid ones and repeats, and saves the list", async () => {
    const { onWriteConfig } = renderPane();
    const add = screen.getByRole("textbox", { name: "Add hosts to bypass" });
    fireEvent.change(add, { target: { value: "bad host!" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(screen.getByText(/Not a host name, domain, IP address or CIDR range: host!/)).toBeInTheDocument();

    fireEvent.change(add, { target: { value: "10.0.0.0/8, .CORP.example localhost" } });
    fireEvent.keyDown(add, { key: "Enter" });
    expect(screen.getByText("Already listed: .corp.example, localhost")).toBeInTheDocument();
    save();
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith(
      { network: { proxy: { noProxy: [".corp.example", "10.0.0.0/8"] } } },
      expect.any(Function),
    ));
  });

  it("clears a stored password when its URL no longer names a user", async () => {
    const { onClearSecret, onWriteConfig } = renderPane({
      httpProxy: { value: "http://alice@proxy.corp.example:3128", source: "config" },
      passwords: {
        http: { configured: true, source: "keychain", writable: true },
        https: { configured: false, source: "unset", writable: true },
        all: { configured: false, source: "unset", writable: true },
      },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "HTTP proxy URL" }), {
      target: { value: "http://proxy.corp.example:3128" },
    });
    save();
    await waitFor(() => expect(onClearSecret).toHaveBeenCalledWith("networkHttpProxyPassword"));
    expect(onWriteConfig).toHaveBeenCalledWith(
      { network: { proxy: { httpProxy: "http://proxy.corp.example:3128" } } },
      expect.any(Function),
    );
  });

  it("does not delete a saved URL whose edit was left invalid behind another mode", async () => {
    const { onWriteConfig, onClearSecret } = renderPane({
      httpsProxy: { value: "http://alice@proxy.corp.example:3128", source: "config" },
      passwords: {
        http: { configured: false, source: "unset", writable: true },
        https: { configured: true, source: "keychain", writable: true },
        all: { configured: false, source: "unset", writable: true },
      },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "HTTPS proxy URL" }), {
      target: { value: "proxy.corp.example:3128" },
    });
    fireEvent.click(screen.getByRole("radio", { name: /System/ }));
    save();
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith(
      { network: { proxy: { mode: "system" } } },
      expect.any(Function),
    ));
    expect(onClearSecret).not.toHaveBeenCalled();
  });

  it("leaves hand-edited bypass entries alone on an unrelated save, and keeps them when adding", async () => {
    const { onWriteConfig } = renderPane({
      noProxy: { value: ["<local>", "Corp.Example"], source: "config" },
    });
    fireEvent.click(screen.getByRole("radio", { name: /System/ }));
    save();
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith(
      { network: { proxy: { mode: "system" } } },
      expect.any(Function),
    ));

    cleanup();
    renderPane({ noProxy: { value: ["<local>", "Corp.Example"], source: "config" } });
    const add = screen.getByRole("textbox", { name: "Add hosts to bypass" });
    fireEvent.change(add, { target: { value: "10.0.0.0/8" } });
    fireEvent.keyDown(add, { key: "Enter" });
    const own = screen.getByRole("list", { name: "Your bypass entries" });
    expect(within(own).getAllByRole("listitem").map((item) => item.firstChild?.textContent))
      .toEqual(["<local>", "Corp.Example", "10.0.0.0/8"]);
  });

  it("refuses to drop a typed password whose URL names no user", () => {
    const { onWriteConfig, onReplaceSecret } = renderPane({
      httpProxy: { value: "http://alice@proxy.corp.example:3128", source: "config" },
    });
    fireEvent.change(screen.getByLabelText("HTTP proxy password"), { target: { value: "s3cret" } });
    fireEvent.change(screen.getByRole("textbox", { name: "HTTP proxy URL" }), {
      target: { value: "http://proxy.corp.example:3128" },
    });
    save();
    expect(screen.getByText("HTTP proxy: add a user name to the URL to save its password.")).toBeInTheDocument();
    expect(onWriteConfig).not.toHaveBeenCalled();
    expect(onReplaceSecret).not.toHaveBeenCalled();
  });

  it("says where a password typed into config.toml lives, and previews it", () => {
    renderPane({
      httpsProxy: { value: "http://bob@proxy.corp.example:3128", source: "config" },
      passwordInConfig: { https: true },
    });
    expect(screen.getByText("Saved in config.toml. Type a new one to move it to the keychain.")).toBeInTheDocument();
    expect(screen.getByText(/HTTPS_PROXY=http:\/\/bob:\*\*\*@proxy\.corp\.example:3128/)).toBeInTheDocument();
  });

  it("lists the shell's proxy variables in System mode and previews loopback in front", () => {
    renderPane({
      mode: { value: "system", source: "default" },
      inherited: [{ name: "HTTPS_PROXY", value: "http://***@proxy.corp.example:3128" }],
    });
    expect(screen.getByText("HTTPS_PROXY")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "HTTP proxy URL" })).toBeNull();
    expect(screen.getByText(/NO_PROXY=localhost,127\.0\.0\.1,::1/)).toBeInTheDocument();
  });
});
