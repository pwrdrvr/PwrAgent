import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import {
  FederationPeerCapabilities,
  federationCapabilityLabels,
} from "../FederationPeerCapabilities";

afterEach(() => {
  cleanup();
});

describe("federationCapabilityLabels", () => {
  it("lists remote actions once, capitalized and alphabetized, without negotiation details", () => {
    expect(federationCapabilityLabels([
      "transport_brotli",
      "thread_navigation",
      "remote_window",
      "navigation_page_deltas_v1",
      "remote_window",
    ])).toEqual(["Browse and create threads", "Open a remote workspace"]);
  });

  it("names protocol support as a protocol, never as an action the peer allows", () => {
    // Whether the peer allows these is its receiver permissions' call; the
    // capability only says the protocol is understood.
    expect(federationCapabilityLabels(["service_forward_v1", "service_forward_v2", "file_pull", "file_push", "remote_pty"]))
      .toEqual([
        "Fast port forwarding protocol",
        "File pull protocol",
        "File push protocol",
        "Port forwarding protocol",
        "Remote terminal protocol",
      ]);
  });

  it("names every capability as an action or leaves it out, never as text that is not a label", () => {
    const labels = federationCapabilityLabels([...FEDERATION_CAPABILITIES]);
    expect(labels.length).toBeGreaterThan(20);
    expect(labels).toEqual([...labels].sort((left, right) =>
      left.localeCompare(right, undefined, { sensitivity: "base" })));
    for (const label of labels) {
      expect(label).not.toMatch(/^(undefined|)$/);
      expect(label.charAt(0)).toBe(label.charAt(0).toUpperCase());
    }
  });
});

describe("FederationPeerCapabilities", () => {
  it("starts closed and opens the list the toggle controls", () => {
    render(
      <FederationPeerCapabilities
        peerLabel="Juniper build runner"
        capabilities={["remote_window", "thread_detail", "transport_brotli"]}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Capabilities 2 remote actions" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const list = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(list).not.toBeNull();
    expect(list).not.toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const shown = screen.getByRole("list", { name: "Capabilities of Juniper build runner" });
    expect(shown).toBe(list);
    expect(shown).toBeVisible();
    expect([...shown.querySelectorAll("li")].map((item) => item.textContent))
      .toEqual(["Open a remote workspace", "Read transcripts"]);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list).not.toBeVisible();
  });

  it("uses the singular for one action", () => {
    render(<FederationPeerCapabilities peerLabel="Cedar" capabilities={["thread_detail"]} />);
    expect(screen.getByRole("button", { name: "Capabilities 1 remote action" })).toBeInTheDocument();
  });

  it("says so in plain text, with nothing to open, when a peer advertises no remote action", () => {
    render(<FederationPeerCapabilities peerLabel="Birch" capabilities={["transport_brotli"]} />);
    expect(screen.getByText("Capabilities: no remote actions advertised")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
