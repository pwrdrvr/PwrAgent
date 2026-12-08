import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionGroup,
  SettingsSectionStack,
} from "../SettingsLayout";

afterEach(() => {
  cleanup();
});

let paneIndex = 0;

function renderSectionStack(paneId = `test-pane-${paneIndex++}`) {
  return render(
    <SettingsSectionStack paneId={paneId} aria-label="Test settings">
      <SettingsPanelHead
        eyebrow="Test"
        title="Settings"
        help="A compact test pane."
      />
      <SettingsSection eyebrow="Test" title="Alpha">
        <button type="button">Alpha action</button>
      </SettingsSection>
      <SettingsSection eyebrow="Test" title="Beta">
        <button type="button">Beta action</button>
      </SettingsSection>
    </SettingsSectionStack>,
  );
}

describe("SettingsLayout", () => {
  it("shows a section group exactly when it has sections", () => {
    const group = (showSection: boolean) => (
      <SettingsSectionGroup groupId="test-empty-group" title="Deprecated features">
        {showSection && (
          <SettingsSection title="Deprecated feature">
            A setting being phased out.
          </SettingsSection>
        )}
        {null}
      </SettingsSectionGroup>
    );
    const { rerender } = render(group(false));
    expect(screen.queryByRole("heading", { name: "Deprecated features" })).not.toBeInTheDocument();
    rerender(group(true));
    expect(screen.getByRole("heading", { name: "Deprecated features" })).toBeInTheDocument();
    rerender(group(false));
    expect(screen.queryByRole("heading", { name: "Deprecated features" })).not.toBeInTheDocument();
  });

  it("collapses and expands sections from the header", async () => {
    renderSectionStack("collapse-pane");

    const alpha = screen.getByRole("button", { name: /\bAlpha$/ });
    expect(alpha).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Alpha action" })).toBeEnabled();

    fireEvent.click(alpha);

    expect(alpha).toHaveAttribute("aria-expanded", "false");
    const body = document.querySelector("#settings-section-collapse-pane-alpha-body");
    expect(body).toHaveAttribute("aria-hidden", "true");
    expect(body).toHaveAttribute("inert");

    fireEvent.click(alpha);

    expect(alpha).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => {
      expect(body).toHaveAttribute("aria-hidden", "false");
    });
    expect(body).not.toHaveAttribute("inert");
  });

  it("supports collapse all and expand all at the pane top", async () => {
    renderSectionStack();

    const collapseAll = await screen.findByRole("button", {
      name: "Collapse all",
    });
    const expandAll = screen.getByRole("button", { name: "Expand all" });

    expect(collapseAll).toBeEnabled();
    expect(expandAll).toBeDisabled();

    fireEvent.click(collapseAll);

    expect(screen.getByRole("button", { name: /\bAlpha$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /\bBeta$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(collapseAll).toBeDisabled();
    expect(expandAll).toBeEnabled();

    fireEvent.click(expandAll);

    expect(screen.getByRole("button", { name: /\bAlpha$/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByRole("button", { name: /\bBeta$/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("handles keyboard activation and section-header focus movement", () => {
    renderSectionStack();

    const alpha = screen.getByRole("button", { name: /\bAlpha$/ });
    const beta = screen.getByRole("button", { name: /\bBeta$/ });

    alpha.focus();
    fireEvent.keyDown(alpha, { key: " " });
    expect(alpha).toHaveAttribute("aria-expanded", "false");

    fireEvent.keyDown(alpha, { key: "Enter" });
    expect(alpha).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    expect(beta).toHaveFocus();

    fireEvent.keyDown(beta, { key: "ArrowUp" });
    expect(alpha).toHaveFocus();

    fireEvent.keyDown(alpha, { key: "End" });
    expect(beta).toHaveFocus();

    fireEvent.keyDown(beta, { key: "Home" });
    expect(alpha).toHaveFocus();
  });

  it("scrolls a nav-requested section by its card, not its sticky header", async () => {
    // The header is `position: sticky`. Chromium aligns a sticky box where it
    // is painted, which for a section above the viewport is the card's bottom
    // edge, so aiming at the header left only the pinned header in view.
    const scrollTargets = new Set<Element>();
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value(this: HTMLElement) {
        scrollTargets.add(this);
      },
    });
    try {
      render(
        <SettingsSectionStack
          paneId={`focus-pane-${paneIndex++}`}
          aria-label="Test settings"
          focusSectionId="beta"
        >
          <SettingsSection eyebrow="Test" title="Alpha">
            <button type="button">Alpha action</button>
          </SettingsSection>
          <SettingsSection eyebrow="Test" title="Beta">
            <button type="button">Beta action</button>
          </SettingsSection>
        </SettingsSectionStack>,
      );

      const beta = screen.getByRole("button", { name: /\bBeta$/ });
      await waitFor(() => {
        expect(beta).toHaveFocus();
      });
      // Check the immediate and next-frame scrolls regardless of when focus settles.
      for (const frame of frames.splice(0)) {
        frame(0);
      }
      expect(scrollTargets).toEqual(new Set([beta.closest("section")]));
    } finally {
      requestFrame.mockRestore();
      delete (HTMLElement.prototype as { scrollIntoView?: unknown })
        .scrollIntoView;
    }
  });

  it("persists collapsed state and restores focus within the session", async () => {
    const paneId = `persistent-pane-${paneIndex++}`;
    const firstRender = renderSectionStack(paneId);

    fireEvent.click(await screen.findByRole("button", { name: "Collapse all" }));
    fireEvent.click(screen.getByRole("button", { name: /\bBeta$/ }));

    expect(screen.getByRole("button", { name: /\bAlpha$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /\bBeta$/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    firstRender.unmount();
    renderSectionStack(paneId);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /\bBeta$/ })).toHaveFocus();
    });
    expect(screen.getByRole("button", { name: /\bAlpha$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /\bBeta$/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});
