import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/react";
import type { FetchLinearPastedImagesResponse } from "@pwragent/shared/contracts/mcp-connections";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { normalizeImageFile } from "../../../lib/image-normalization";
import { resetHashReferencePreferencesForTests } from "../../../lib/hash-reference-preferences";
import { buildInstanceReferenceUrl } from "../../../lib/instance-references";
import {
  chooseEffort,
  chooseModelSettingsOption,
  chooseSpeed,
  modelSettingsPill,
  openModelSettings,
} from "../../../test/model-settings";
import { setFollowUpBehaviorForTests } from "../../../test/follow-up-behavior";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { ProviderAccessModeOption } from "@pwragent/shared/provider-access-mode";
import {
  CompactComposer,
  type CompactComposerAccess,
  type CompactComposerModelSettings,
} from "../CompactComposer";
import {
  accessStopValues,
  accessTrigger,
  allowAccessStop,
  chooseAccessStop,
  openAccessPicker,
  queryAccessTriggers,
} from "../../../test/access-picker";

vi.mock("../../../lib/image-normalization", () => ({
  normalizeImageFile: vi.fn(),
}));

type NormalizedImage = Awaited<ReturnType<typeof normalizeImageFile>>;

function normalizedImage(file: File): NormalizedImage {
  return {
    conversionPath: "renderer",
    dataUrl: `data:image/png;base64,${file.name}`,
    height: 24,
    mimeType: "image/png",
    original: {
      height: 24,
      mimeType: file.type,
      name: file.name,
      size: file.size,
      width: 32,
    },
    size: file.size,
    width: 32,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function pasteImage(input: HTMLElement, file: File): void {
  fireEvent.paste(input, {
    clipboardData: {
      files: [file],
      getData: () => "",
      items: [
        {
          getAsFile: () => file,
          kind: "file",
          type: file.type,
        },
      ],
      types: ["Files"],
    },
  });
}

function modelSettings(
  overrides: Partial<CompactComposerModelSettings> = {},
): CompactComposerModelSettings {
  return {
    provider: { label: "Codex", note: "Fixed for this thread" },
    model: {
      value: "gpt-5-codex",
      label: "gpt-5-codex",
      kind: "codex",
      models: [
        { id: "gpt-5-codex", label: "gpt-5-codex", supportsReasoning: true },
        { id: "gpt-5-spark", supportsReasoning: true },
      ],
      onChange: vi.fn(),
    },
    effort: { stops: ["low", "medium", "high"], value: "high", onChange: vi.fn() },
    ...overrides,
  };
}

function renderComposer(overrides: Partial<Parameters<typeof CompactComposer>[0]> = {}) {
  const onSend = vi.fn();
  const view = render(
    <CompactComposer onSend={onSend} threadTitle="Thread t1" {...overrides} />,
  );
  return { ...view, onSend };
}

/**
 * Paste is how the Tiptap suite drives markdown in: jsdom does not run the
 * `beforeinput` machinery typing-based input rules need, and the paste rules
 * exercise the same markdown parser.
 */
function pasteMarkdown(input: HTMLElement, text: string): void {
  fireEvent.paste(input, {
    clipboardData: {
      files: [],
      getData: (type: string) => (type === "text/plain" ? text : ""),
      items: [],
      types: ["text/plain"],
    },
  });
}

describe("CompactComposer", () => {
  beforeEach(() => {
    resetHashReferencePreferencesForTests();
    vi.mocked(normalizeImageFile).mockImplementation(async (file) =>
      normalizedImage(file),
    );
  });

  it("sends on Enter and clears the draft", async () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "ship it" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(onSend).toHaveBeenCalledWith("ship it");
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps Shift+Enter as a newline", () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "line one" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not send whitespace", () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("takes no pasted or dropped image while disabled", async () => {
    // A screenshot accepted mid-send became a "newer draft" that made a
    // failed send drop the operator's text.
    renderComposer({ disabled: true });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const file = new File(["a"], "a.png", { type: "image/png" });
    await act(async () => {
      pasteImage(input, file);
      fireEvent.drop(input, { dataTransfer: { files: [file], items: [{ getAsFile: () => file, kind: "file", type: file.type }], types: ["Files"] } });
    });
    expect(normalizeImageFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Pasted images" })).toBeNull();
  });

  it("does not send on Enter while disabled", () => {
    // The button checks `disabled`; the key path has to agree. A disabled
    // `<textarea>` used to swallow the keydown natively, but the editor only
    // stops taking new text — a field focused before it was disabled still
    // forwards Enter.
    const { onSend } = renderComposer({ disabled: true });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "should not go" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("inserts a slash command from the shared autocomplete", async () => {
    renderComposer({
      mentionSources: {
        commands: [
          {
            name: "session-info",
            description: "Show ACP session details",
            sourceLabel: "Grok",
          },
        ],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "/ses" } });
    fireEvent.click(
      screen.getByRole("option", { name: /\/session-info/i }),
    );

    await waitFor(() => {
      expect((input as HTMLTextAreaElement).value).toBe("/session-info ");
    });
  });

  it("opens slash skill provenance with Shift+F10 in the compact composer", () => {
    renderComposer({
      mentionSources: {
        commands: [{
          name: "release",
          sourceLabel: "Antigravity",
          skill: {
            name: "release", path: "/garden/.agents/skills/release/SKILL.md",
            origin: { kind: "project", label: "Garden", directoryIndex: 0 },
          },
        }],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    input.focus();
    fireEvent.change(input, { target: { value: "/rele" } });
    fireEvent.keyDown(input, { key: "F10", shiftKey: true });
    const copy = screen.getByRole("button", { name: "Copy path" });
    expect(document.activeElement).toBe(copy);
    fireEvent.keyDown(copy, { key: "Escape" });
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("button", { name: "Copy path" })).toBeNull();
  });

  it("draws a chipped command and its arguments once the menu closes, and nothing for an unchipped one", async () => {
    const { container } = renderComposer({
      mentionSources: {
        commands: [
          {
            argumentHint: "[low|high] [--fix]",
            chip: true,
            name: "code-review",
            description: "Review the diff",
            sourceLabel: "Claude",
          },
          { name: "compact", description: "Compact", sourceLabel: "Codex" },
        ],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const field = screen.getByTestId("composer-tiptap-input");
    fireEvent.change(input, { target: { value: "/code" } });
    // The menu owns the space after the draft while it is open.
    expect(screen.getByRole("option", { name: /\/code-review/i }).textContent).toContain("[low|high] [--fix]");
    expect(field.getAttribute("data-inline-hint")).toBeNull();
    fireEvent.change(input, { target: { value: "/code-review " } });

    await waitFor(() => {
      expect(field.getAttribute("data-inline-hint")).toBe("[low|high] [--fix]");
    });
    expect(container.querySelector("[data-command-chip]")?.textContent).toBe("/code-review");
    expect((input as HTMLTextAreaElement).value).toBe("/code-review ");

    fireEvent.change(input, { target: { value: "/code-review high" } });
    await waitFor(() => {
      expect(field.getAttribute("data-inline-hint")).toBeNull();
    });

    fireEvent.change(input, { target: { value: "/compact " } });
    await waitFor(() => {
      expect(container.querySelector("[data-command-chip]")).toBeNull();
    });
  });

  it("sends the highlighted slash command on the first Enter", async () => {
    const { onSend } = renderComposer({
      mentionSources: {
        commands: [
          {
            name: "review",
            description: "Review current changes",
            sourceLabel: "PwrAgent",
          },
          {
            name: "mcp",
            description: "List MCP tools",
            sourceLabel: "Codex",
          },
        ],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "/" } });
    expect(
      screen.getByRole("option", { name: /\/review/i }).getAttribute(
        "aria-selected",
      ),
    ).toBe("true");

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith("/review");
    });
  });

  it.each([
    ["review", "PwrAgent"],
    ["compact", "Codex"],
  ])("sends exact /%s on the first Enter", async (command, sourceLabel) => {
    const { onSend } = renderComposer({
      mentionSources: {
        commands: [
          {
            name: command,
            description: `Run ${command}`,
            sourceLabel,
          },
        ],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: `/${command}` } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenCalledWith(`/${command}`);
    });
  });

  it("keeps Tab as autocomplete insertion for an exact slash command", async () => {
    const { onSend } = renderComposer({
      mentionSources: {
        commands: [
          {
            name: "review",
            description: "Review current changes",
            sourceLabel: "PwrAgent",
          },
        ],
      },
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Tab" });

    await waitFor(() => {
      expect((input as HTMLTextAreaElement).value).toBe("/review ");
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps send disabled until every overlapping image batch finishes", async () => {
    const first = deferred<NormalizedImage>();
    const second = deferred<NormalizedImage>();
    vi.mocked(normalizeImageFile)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const firstFile = new File(["first"], "first.png", {
      type: "image/png",
    });
    const secondFile = new File(["second"], "second.png", {
      type: "image/png",
    });

    pasteImage(input, firstFile);
    pasteImage(input, secondFile);
    fireEvent.change(input, { target: { value: "Send both" } });
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    await act(async () => first.resolve(normalizedImage(firstFile)));
    await screen.findByRole("img", { name: "first.png" });
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => second.resolve(normalizedImage(secondFile)));
    await screen.findByRole("img", { name: "second.png" });
    await waitFor(() => expect(send.disabled).toBe(false));
    await act(async () => {
      fireEvent.click(send);
    });

    expect(onSend).toHaveBeenCalledWith(
      "Send both",
      expect.arrayContaining([
        expect.objectContaining({ name: "first.png" }),
        expect.objectContaining({ name: "second.png" }),
      ]),
      [],
    );
  });

  it("exposes pasted image and attached file containers with valid ARIA group roles", async () => {
    const imageFile = new File(["img"], "shot.png", { type: "image/png" });
    vi.mocked(normalizeImageFile).mockResolvedValueOnce(normalizedImage(imageFile));
    renderComposer({
      getPathForFile: (file) => `/repo/${file.name}`,
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    pasteImage(input, imageFile);
    await screen.findByRole("img", { name: "shot.png" });

    const textFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(input, {
      dataTransfer: {
        files: [textFile],
        items: [{ kind: "file", type: textFile.type, getAsFile: () => textFile }],
      },
    });
    await screen.findByText("notes.txt");

    for (const label of ["Pasted images", "Attached files"]) {
      const group = screen.getByLabelText(label);
      const results = await axe.run(group, {
        runOnly: ["aria-prohibited-attr", "aria-allowed-role"],
      });
      expect(results.violations).toEqual([]);
      expect(results.incomplete).toEqual([]);
      expect(screen.getByRole("group", { name: label })).toBe(group);
    }
  });

  it("rejects pasted and dropped images when image input is unsupported", () => {
    vi.mocked(normalizeImageFile).mockClear();
    const onAttachmentError = vi.fn();
    const { container } = renderComposer({
      imagesSupported: false,
      imagesUnsupportedLabel: "GPT-5.3-Codex-Spark",
      onAttachmentError,
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const pasted = new File(["pasted"], "pasted.png", {
      type: "image/png",
    });
    const dropped = new File(["dropped"], "dropped.png", {
      type: "image/png",
    });

    pasteImage(input, pasted);
    fireEvent.drop(input, {
      dataTransfer: {
        files: [dropped],
        items: [
          {
            getAsFile: () => dropped,
            kind: "file",
            type: dropped.type,
          },
        ],
      },
    });

    expect(onAttachmentError).toHaveBeenLastCalledWith(
      "GPT-5.3-Codex-Spark doesn't support image attachments.",
    );
    expect(normalizeImageFile).not.toHaveBeenCalled();
    expect(container.querySelector(".compact-composer__attachment")).toBeNull();
  });

  it("stops an attached image from sending when image support changes", async () => {
    const onAttachmentError = vi.fn();
    const onSend = vi.fn();
    const view = render(
      <CompactComposer
        imagesSupported
        imagesUnsupportedLabel="Visionless model"
        onAttachmentError={onAttachmentError}
        onSend={onSend}
        threadTitle="Thread t1"
      />,
    );
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const image = new File(["image"], "image.png", { type: "image/png" });

    pasteImage(input, image);
    await screen.findByRole("img", { name: "image.png" });

    view.rerender(
      <CompactComposer
        imagesSupported={false}
        imagesUnsupportedLabel="Visionless model"
        onAttachmentError={onAttachmentError}
        onSend={onSend}
        threadTitle="Thread t1"
      />,
    );
    fireEvent.change(input, { target: { value: "Describe this" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    expect(onAttachmentError).toHaveBeenLastCalledWith(
      "Visionless model doesn't support image attachments.",
    );
  });

  it("shows the model pill beside the access chip", () => {
    renderComposer({
      executionMode: "full-access",
      modelSettings: modelSettings(),
    });
    // The pill is the thread composer's: model, effort meter and name.
    const pill = modelSettingsPill();
    expect(pill.textContent).toContain("gpt-5-codex");
    expect(pill.textContent).toContain("high");
    expect(pill.getAttribute("data-effort")).toBe("high");
    // Access keeps its own chip and warning treatment. Labels come from
    // formatExecutionModeLabel so every surface names the modes identically.
    expect(screen.getByText("Full Access")).toBeTruthy();
  });

  it("omits optional chip and menu chrome when unconfigured", () => {
    renderComposer();
    expect(
      screen.getByRole("textbox", { name: "Message Thread t1" }),
    ).toBeTruthy();
    expect(screen.queryByText(/·/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Thread settings" }),
    ).toBeNull();
  });

  it("keeps the chip informational when there is nothing to open", () => {
    // Access info with no settings callbacks and no actions: readout only,
    // no menu trigger.
    renderComposer({ executionMode: "full-access" });
    expect(screen.getByText("Full Access")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Thread settings" }),
    ).toBeNull();
  });

  it("offers Queue alongside Stop while a turn is running", () => {
    const onInterrupt = vi.fn();
    renderComposer({ busy: true, onInterrupt, onSteer: vi.fn() });
    // Stop used to be the only control, which read as "you cannot say
    // anything until this finishes". Queue is the primary, as in the main
    // composer; steering is the chord its tooltip names, not a button.
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.getByRole("button", { name: "Queue" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });

  it("queues the typed text behind the running turn", async () => {
    const onSteer = vi.fn();
    const { onSend } = renderComposer({
      busy: true,
      onInterrupt: vi.fn(),
      onSteer,
    });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "after this, deploy" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith("after this, deploy");
    });
    expect(onSteer).not.toHaveBeenCalled();
  });

  it("queues on Enter while a turn is running", async () => {
    const onSteer = vi.fn();
    const { onSend } = renderComposer({ busy: true, onSteer });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "after this, deploy" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(onSend).toHaveBeenCalledWith("after this, deploy");
    expect(onSteer).not.toHaveBeenCalled();
  });

  describe("the steer chord", () => {
    type PwrWindow = Window & { pwragent?: { platform?: string } };
    afterEach(() => {
      delete (window as PwrWindow).pwragent;
    });

    // An empty draft disables Queue, and React fires no mouse events on a
    // disabled button, so the hint shows once there is something to queue.
    function typeDraft(): void {
      const input = screen.getByRole("textbox", { name: "Message Thread t1" });
      fireEvent.change(input, { target: { value: "after this, deploy" } });
    }

    async function pressEnter(
      modifiers: { ctrlKey?: boolean; metaKey?: boolean },
      props: Partial<Parameters<typeof CompactComposer>[0]> = { busy: true },
      text = "also check the logs",
    ) {
      const onSteer = vi.fn();
      const { onSend } = renderComposer({ onSteer, ...props });
      const input = screen.getByRole("textbox", { name: "Message Thread t1" });
      fireEvent.change(input, { target: { value: text } });
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter", ...modifiers });
      });
      return { onSend, onSteer };
    }

    it.each([false, true])("Follow-up behavior Steer: respects Ctrl on Windows (ctrlKey=%s)", async (ctrlKey) => {
      (window as PwrWindow).pwragent = { platform: "win32" };
      setFollowUpBehaviorForTests("steer");
      try {
        const { onSend, onSteer } = await pressEnter({ ctrlKey });
        expect(onSend).toHaveBeenCalledTimes(ctrlKey ? 1 : 0);
        expect(onSteer).toHaveBeenCalledTimes(ctrlKey ? 0 : 1);
      } finally {
        setFollowUpBehaviorForTests("queue");
      }
    });

    it.each([
      ["cannot steer", { busy: true, canSteer: false }],
      ["knows a steer would fail", { busy: true, steerBlockedReason: "Kimi can't take messages mid-turn" }],
    ])("Follow-up behavior Steer: queues on either key when the host %s", async (_state, props) => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      setFollowUpBehaviorForTests("steer");
      try {
        for (const metaKey of [false, true]) {
          const { onSend, onSteer } = await pressEnter({ metaKey }, props);
          expect(onSend).toHaveBeenCalledTimes(1);
          expect(onSteer).not.toHaveBeenCalled();
          expect(screen.getByRole("button", { name: "Queue" })).toBeTruthy();
          cleanup();
        }
      } finally {
        setFollowUpBehaviorForTests("queue");
      }
    });

    it("Follow-up behavior Steer: queues a highlighted slash command, as its button says", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      setFollowUpBehaviorForTests("steer");
      try {
        const { onSend, onSteer } = await pressEnter({}, {
          busy: true,
          mentionSources: {
            commands: [{ name: "simplify", description: "Simplify the change", sourceLabel: "Claude" }],
          },
        }, "/sim");
        expect(onSend).toHaveBeenCalledWith("/simplify");
        expect(onSteer).not.toHaveBeenCalled();
      } finally {
        setFollowUpBehaviorForTests("queue");
      }
    });

    it("Follow-up behavior Steer: queues a typed provider command with its arguments", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      setFollowUpBehaviorForTests("steer");
      try {
        const { onSend, onSteer } = await pressEnter({}, {
          busy: true,
          mentionSources: {
            commands: [{ chip: true, name: "compact", description: "Free up context", sourceLabel: "Claude" }],
          },
        }, "/compact keep the plan");
        expect(onSend).toHaveBeenCalledWith("/compact keep the plan");
        expect(onSteer).not.toHaveBeenCalled();
      } finally {
        setFollowUpBehaviorForTests("queue");
      }
    });

    it("updates the primary action and tooltip when another window enables steering", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const onSteer = vi.fn();
      const { onSend } = renderComposer({ busy: true, onSteer });
      typeDraft();
      // Main pushes the file's new contents to every window.
      setFollowUpBehaviorForTests("steer");
      try {
        const button = screen.getByRole("button", { name: "Steer" });
        fireEvent.mouseEnter(button);
        expect((await screen.findByRole("tooltip")).textContent).toBe(
          "Steer this turn · ⌘↵ to queue after it",
        );
        await act(async () => { fireEvent.click(button); });
        expect(onSteer).toHaveBeenCalledWith("after this, deploy");
        expect(onSend).not.toHaveBeenCalled();
      } finally {
        setFollowUpBehaviorForTests("queue");
      }
    });

    it("steers on Cmd+Enter on macOS, as the main composer does", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const { onSend, onSteer } = await pressEnter({ metaKey: true });
      expect(onSteer).toHaveBeenCalledWith("also check the logs");
      expect(onSend).not.toHaveBeenCalled();
    });

    it("leaves Ctrl+Enter inert on macOS", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const { onSend, onSteer } = await pressEnter({ ctrlKey: true });
      expect(onSteer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
    });

    it("steers on Ctrl+Enter on Windows", async () => {
      (window as PwrWindow).pwragent = { platform: "win32" };
      const { onSend, onSteer } = await pressEnter({ ctrlKey: true });
      expect(onSteer).toHaveBeenCalledWith("also check the logs");
      expect(onSend).not.toHaveBeenCalled();
    });

    it("leaves the Windows key's Enter inert on Windows", async () => {
      (window as PwrWindow).pwragent = { platform: "win32" };
      const { onSend, onSteer } = await pressEnter({ metaKey: true });
      expect(onSteer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
    });

    it("sends when no turn is running", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const { onSend, onSteer } = await pressEnter({ metaKey: true }, {});
      expect(onSend).toHaveBeenCalledWith("also check the logs");
      expect(onSteer).not.toHaveBeenCalled();
    });

    it("does nothing, rather than queue, when the turn cannot take a steer", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      const { onSend, onSteer } = await pressEnter(
        { metaKey: true },
        { busy: true, canSteer: false },
      );
      expect(onSteer).not.toHaveBeenCalled();
      expect(onSend).not.toHaveBeenCalled();
    });

    it("is named in Queue's tooltip for this platform", async () => {
      (window as PwrWindow).pwragent = { platform: "darwin" };
      renderComposer({ busy: true, onSteer: vi.fn() });
      typeDraft();
      fireEvent.mouseEnter(screen.getByRole("button", { name: "Queue" }));
      expect((await screen.findByRole("tooltip")).textContent).toBe(
        "Queue after this turn · ⌘↵ to steer it in",
      );
    });

    it("is named as Ctrl+Enter on Windows", async () => {
      (window as PwrWindow).pwragent = { platform: "win32" };
      renderComposer({ busy: true, onSteer: vi.fn() });
      typeDraft();
      fireEvent.mouseEnter(screen.getByRole("button", { name: "Queue" }));
      expect((await screen.findByRole("tooltip")).textContent).toBe(
        "Queue after this turn · Ctrl+Enter to steer it in",
      );
    });
  });

  it("takes Queue's tooltip down when the turn ends under the pointer", async () => {
    const onSend = vi.fn();
    const onSteer = vi.fn();
    const { rerender } = renderComposer({ busy: true, onSend, onSteer });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "after this, deploy" } });
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Queue" }));
    expect(await screen.findByRole("tooltip")).toBeTruthy();

    rerender(
      <CompactComposer onSend={onSend} onSteer={onSteer} threadTitle="Thread t1" />,
    );

    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  it("keeps Queue's tooltip off when the turn cannot take a steer", () => {
    renderComposer({ busy: true, canSteer: false, onSteer: vi.fn() });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "after this, deploy" } });
    const queue = screen.getByRole("button", { name: "Queue" }) as HTMLButtonElement;
    expect(queue.disabled).toBe(false);
    fireEvent.mouseEnter(queue);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("names a steer in flight on the button", async () => {
    let resolveSteer: (delivered: boolean) => void = () => undefined;
    const onSteer = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveSteer = resolve; }),
    );
    renderComposer({ busy: true, onSteer });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "also check the logs" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    });
    const button = screen.getByRole("button", {
      name: "Steering…",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await act(async () => {
      resolveSteer(true);
    });
    expect(screen.getByRole("button", { name: "Queue" })).toBeTruthy();
  });

  it("keeps Stop hidden when the host offers no way to interrupt", () => {
    renderComposer({ busy: true });
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("runs a secondary action and closes the menu", () => {
    const onSelect = vi.fn();
    renderComposer({
      secondaryActions: [{ key: "a", label: "Compact thread", onSelect }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compact thread" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes the menu on Escape without running anything", () => {
    const onSelect = vi.fn();
    renderComposer({
      secondaryActions: [{ key: "a", label: "Compact thread", onSelect }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("renders a disabled action as unclickable", () => {
    const onSelect = vi.fn();
    renderComposer({
      secondaryActions: [
        { disabled: true, key: "a", label: "Compact thread", onSelect },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Compact thread" }));
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("CompactComposer settings menu", () => {
  const executionOption = (
    mode: ThreadExecutionMode,
    label: string,
  ): ProviderAccessModeOption => ({
    kind: "execution",
    value: mode,
    label,
    executionMode: mode,
    available: true,
    requiresFullAccessConfirmation: mode === "full-access",
    ...(mode === "full-access" ? { tone: "danger" as const } : {}),
  });
  const accessSlot = (
    value: ThreadExecutionMode = "default",
    overrides: Partial<CompactComposerAccess> = {},
  ): CompactComposerAccess => {
    const options = [
      executionOption("default", "Default Access"),
      executionOption("auto", "Auto"),
      executionOption("full-access", "Full Access"),
    ];
    return {
      backend: "codex",
      control: {
        kind: "execution",
        ariaLabel: "Access mode",
        value,
        selectedOption: options.find((option) => option.value === value),
        options,
      },
      needsConfirmation: (option) => option.requiresFullAccessConfirmation,
      onCommit: vi.fn(),
      ...overrides,
    };
  };

  it("asks the host to load options when the menu or the picker opens", () => {
    // Lazy on purpose: a card the operator only reads must not pay for a
    // backend describe it never shows.
    const onOpen = vi.fn();
    renderComposer({
      secondaryActions: [{ key: "a", label: "Compact thread", onSelect: vi.fn() }],
      settingsMenu: { onOpen, access: accessSlot() },
    });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document, { key: "Escape" });
    openAccessPicker();
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("puts Access on the strip as the composer's shield, not in the menu", () => {
    renderComposer({
      executionMode: "default",
      modelSettings: modelSettings(),
      secondaryActions: [{ key: "a", label: "Compact thread", onSelect: vi.fn() }],
      settingsMenu: { access: accessSlot("auto") },
    });
    expect(accessTrigger().getAttribute("aria-label")).toBe("Access: Auto");
    expect(accessTrigger().getAttribute("aria-haspopup")).toBe("dialog");
    // The level is named on the chip, beside the shield.
    expect(accessTrigger().textContent).toContain("Auto");
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    expect(screen.queryByRole("menuitem", { name: /Access/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Model/ })).toBeNull();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Fast mode" })).toBeNull();
  });

  it("picks a model and an effort in the pill's panel", () => {
    const settings = modelSettings();
    renderComposer({ modelSettings: settings });
    chooseModelSettingsOption("Model", "gpt-5-spark");
    expect(settings.model.onChange).toHaveBeenCalledWith("gpt-5-spark");
    chooseEffort("medium");
    expect(settings.effort?.onChange).toHaveBeenCalledWith("medium");
    // Choosing keeps the panel open, as in the thread composer.
    expect(openModelSettings()).toBeTruthy();
  });

  it("picks Ultrafast from the pill's Speed row and lights the bolt", () => {
    const onChange = vi.fn();
    const { rerender } = renderComposer({ modelSettings: modelSettings({
      speed: { options: ["standard", "fast", "ultrafast"], value: "standard", onChange },
    }) });
    chooseSpeed("Ultrafast");
    expect(onChange).toHaveBeenCalledWith("ultrafast");
    rerender(
      <CompactComposer
        modelSettings={modelSettings({
          speed: { options: ["standard", "fast", "ultrafast"], value: "ultrafast", onChange },
        })}
        onSend={vi.fn()}
        threadTitle="Thread t1"
      />,
    );
    expect(modelSettingsPill().getAttribute("data-speed")).toBe("ultrafast");
    expect(modelSettingsPill().querySelector(".model-settings__pill-bolt")).toBeTruthy();
  });

  it("commits Auto from the level bar at once", () => {
    const access = accessSlot();
    renderComposer({ settingsMenu: { access } });
    expect(accessStopValues()).toEqual(["default", "auto", "full-access"]);
    chooseAccessStop("auto");
    expect(access.onCommit).toHaveBeenCalledWith(
      expect.objectContaining({ value: "auto" }),
      false,
    );
  });

  it("holds Full Access until Allow, then commits it as confirmed", () => {
    const access = accessSlot();
    renderComposer({ settingsMenu: { access } });
    chooseAccessStop("full-access");
    expect(access.onCommit).not.toHaveBeenCalled();
    allowAccessStop();
    expect(access.onCommit).toHaveBeenCalledTimes(1);
    expect(access.onCommit).toHaveBeenCalledWith(
      expect.objectContaining({ value: "full-access" }),
      true,
    );
  });

  it("opens the picker under the card, portalled out of it", () => {
    const onCardPointerDown = vi.fn();
    const { container } = render(
      <div onPointerDown={onCardPointerDown}>
        <CompactComposer
          onSend={vi.fn()}
          settingsMenu={{ access: accessSlot() }}
          threadTitle="Thread t1"
        />
      </div>,
    );
    const panel = openAccessPicker();
    expect(container.contains(panel)).toBe(false);
    expect(panel.classList.contains("access-picker__panel--below")).toBe(true);
    // A drag on the level bar must not reach the card's ancestors, which
    // pan the Star Map under it.
    onCardPointerDown.mockClear();
    fireEvent.pointerDown(within(panel).getByRole("slider"), { button: 0, pointerId: 1 });
    expect(onCardPointerDown).not.toHaveBeenCalled();
  });

  it("returns focus to the chip when Tab leaves either end of the portalled panel", () => {
    // The panel is portalled to the end of the body, so the browser's own
    // Tab order would carry focus away from the card.
    renderComposer({ settingsMenu: { access: accessSlot() } });
    let panel = openAccessPicker();
    const slider = within(panel).getByRole("slider");
    expect(document.activeElement).toBe(slider);
    fireEvent.keyDown(slider, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(accessTrigger());
    expect(accessTrigger().getAttribute("aria-expanded")).toBe("false");

    chooseAccessStop("full-access");
    panel = openAccessPicker();
    const cancel = within(panel).getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(accessTrigger());
    expect(accessTrigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("shows access as a readout when the host offers no picker", () => {
    renderComposer({
      executionMode: "full-access",
      secondaryActions: [{ key: "open-full", label: "Open in full view", onSelect: vi.fn() }],
      settingsMenu: {},
    });
    expect(queryAccessTriggers()).toEqual([]);
    expect(screen.getByRole("img", { name: "Access: Full Access" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    expect(screen.getByRole("menuitem", { name: "Open in full view" })).toBeTruthy();
  });

  it("keeps only the host's actions in the menu", () => {
    const onSelect = vi.fn();
    renderComposer({
      secondaryActions: [
        { key: "open-full", label: "Open in full view", onSelect },
      ],
      settingsMenu: { access: accessSlot() },
    });
    fireEvent.click(screen.getByRole("button", { name: "Thread settings" }));
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.getAllByRole("menuitem")).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Open in full view" }),
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("CompactComposer markdown", () => {
  it("formats inline code rather than leaving the backticks literal", async () => {
    const { container } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    pasteMarkdown(input, "Can you deploy `pr-13598-3f3b862d1163`");

    // The card renders a fully formatted transcript; a reply box that
    // cannot format teaches the operator that markdown does not work here.
    await waitFor(() => {
      expect(container.querySelector("code")?.textContent).toBe(
        "pr-13598-3f3b862d1163",
      );
    });
  });

  it("sends the markdown source, not the rendered text", async () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    pasteMarkdown(input, "run `pnpm test` first");

    await waitFor(() => {
      expect(input.textContent).toContain("pnpm test");
    });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    await waitFor(() => {
      // The backend reads markdown, so the backticks have to survive the
      // trip through the editor.
      expect(onSend).toHaveBeenCalledWith("run `pnpm test` first");
    });
  });

  it("keeps a fenced block intact across the send", async () => {
    const { onSend } = renderComposer();
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    pasteMarkdown(input, "```sh\npnpm lint\n```");

    await waitFor(() => {
      expect(input.querySelector("pre code")?.textContent).toContain(
        "pnpm lint",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith("```sh\npnpm lint\n```");
    });
  });

  describe("mentions", () => {
    const SKILLS = [
      { name: "deploy", path: "/skills/deploy.md", shortDescription: "Ship it" },
      { name: "debug", path: "/skills/debug.md" },
    ];
    function thread(
      overrides: Partial<NavigationThreadSummary>,
    ): NavigationThreadSummary {
      return {
        titleSource: "generated",
        source: "codex",
        linkedDirectories: [],
        inbox: { inInbox: false },
        updatedAt: 1,
        ...overrides,
      } as NavigationThreadSummary;
    }

    function openPicker(value: string) {
      const input = screen.getByRole("textbox", { name: "Message Thread t1" });
      fireEvent.change(input, { target: { value } });
      return input;
    }

    it("leaves every trigger literal when no sources are supplied", async () => {
      // The default has to stay exactly what it was before mentions
      // existed: `CompactComposer` is shared, and a host that knows
      // nothing about `mentionSources` must not start opening pickers.
      const { onSend } = renderComposer();
      const input = openPicker("ask $deploy about @app and #42");
      expect(screen.queryByRole("listbox")).toBeNull();
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("ask $deploy about @app and #42");
    });

    it("opens the skill picker on $ and serializes the chip as markdown", async () => {
      const { container, onSend } = renderComposer({
        mentionSources: { skills: SKILLS },
      });
      const input = openPicker("run $dep");
      const options = screen.getAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual([
        "$deployShip it",
      ]);

      fireEvent.click(options[0]!);
      // The chip is zero-width in the plain draft, so the rendered mention
      // node is the only evidence it landed as a chip and not as text.
      expect(
        container.querySelector(".composer-tiptap-input__mention")?.textContent,
      ).toBe("$deploy");

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("run [$deploy](/skills/deploy.md)");
    });

    it("opens the directory picker on @ and serializes a tilde link", async () => {
      const { onSend } = renderComposer({
        mentionSources: {
          directories: [
            {
              key: "d-app",
              kind: "directory",
              label: "app",
              path: "/dev/app",
            } as NavigationDirectorySummary,
          ],
        },
      });
      const input = openPicker("look in @ap");
      fireEvent.click(screen.getByRole("option"));
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("look in [@app](/dev/app)");
    });

    it.each(["click", "keyboard"])("selects a Federation machine/profile with %s and sends its identity", async (method) => {
      const { onSend, container } = renderComposer({
        mentionSources: {
          instances: [{
            kind: "instance", key: "instance:windows-dev", instanceId: "windows-dev",
            label: "DESKTOP-LAB / dev", path: buildInstanceReferenceUrl("windows-dev"), status: "connected",
          }],
        },
      });
      const input = openPicker("Investigate @DESK");
      expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe("Projects and instances");
      if (method === "click") fireEvent.click(screen.getByRole("option"));
      else fireEvent.keyDown(input, { key: "Enter" });
      expect(container.querySelector('[data-mention-kind="instance"]')?.textContent).toBe("@DESKTOP-LAB / dev");
      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(onSend).toHaveBeenCalledWith("Investigate [@DESKTOP-LAB / dev](pwragent://instance/windows-dev)");
    });

    it("lists and inserts a Federation machine by its short name, with the full label on hover", async () => {
      const { onSend, container } = renderComposer({
        mentionSources: {
          instances: [{
            kind: "instance", key: "instance:mini-1", instanceId: "mini-1",
            label: "Lab-Mac-Mini-1 / dev", shortLabel: "Mini 1 / dev",
            path: buildInstanceReferenceUrl("mini-1"), status: "connected",
          }],
        },
      });
      const input = openPicker("Hand off to @mac");
      const option = screen.getByRole("option");
      expect(option.querySelector(".compact-composer__mention-title")?.textContent).toBe("Mini 1 / dev");
      expect(option.getAttribute("title")).toBe("Lab-Mac-Mini-1 / dev · connected");
      fireEvent.click(option);
      const chip = container.querySelector('[data-mention-kind="instance"]');
      expect(chip?.textContent).toBe("@Mini 1 / dev");
      expect(chip?.getAttribute("data-tooltip")).toContain("Lab-Mac-Mini-1 / dev");
      await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
      expect(onSend).toHaveBeenCalledWith("Hand off to [@Mini 1 / dev](pwragent://instance/mini-1)");
    });

    it.each([
      ["code block", "\n\n```sh\npnpm lint\n```"],
      ["blockquote", "\n\n> Quoted text"],
    ])("keeps typing after an @ project reference before a %s", async (_label, suffix) => {
      renderComposer({
        mentionSources: {
          directories: [{
            key: "directory:/dev/app",
            kind: "directory",
            label: "app",
            path: "/dev/app",
            latestUpdatedAt: 1,
          }],
        },
      });
      const input = screen.getByRole("textbox", { name: "Message Thread t1" }) as HTMLInputElement & { editor: Editor };
      fireEvent.change(input, { target: { value: `Look in ${suffix}` } });
      const followingBlocks = input.editor.getJSON().content!.slice(1);
      act(() => {
        input.setSelectionRange("Look in ".length, "Look in ".length);
        input.editor.view.dispatch(input.editor.state.tr.insertText("@ap"));
      });
      await screen.findByRole("listbox", { name: "Projects and instances" });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Tab" });
      await waitFor(() => expect(input.selectionStart).toBe("Look in  ".length));
      act(() => input.editor.view.dispatch(input.editor.state.tr.insertText("continue")));
      expect(input.editor.getJSON().content![0].content).toEqual([
        { type: "text", text: "Look in " },
        expect.objectContaining({ type: "mention", attrs: expect.objectContaining({ kind: "directory", name: "app" }) }),
        { type: "text", text: " continue" },
      ]);
      expect(input.editor.getJSON().content!.slice(1)).toEqual(followingBlocks);
    });

    it("offers threads on # and serializes the thread url", async () => {
      const { onSend } = renderComposer({
        mentionSources: {
          threads: [thread({ id: "t-42", title: "Ship the release" })],
        },
      });
      const input = openPicker("see #Ship");
      fireEvent.click(screen.getByRole("option"));
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        "see [Ship the release](pwragent://thread/t-42?backend=codex)",
      );
    });

    it("selects the current thread's attached PR first even outside search results", async () => {
      const { onSend } = renderComposer({
        mentionSources: {
          currentThread: thread({ id: "current", title: "Dugite", prs: [{
            provider: "github.com", org: "huntharo", repo: "dugite", number: 2,
            state: "passing", url: "https://github.com/huntharo/dugite/pull/2",
          }] }),
          threads: [thread({ id: "other", title: "Other #2" })],
        },
      });
      const input = openPicker("about #2");
      expect(screen.getAllByRole("option")[0]?.textContent).toContain("#2");
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        "about [huntharo/dugite#2](https://github.com/huntharo/dugite/pull/2)",
      );
    });

    it("offers a pull request on a numeric # and keeps its url", async () => {
      const { onSend } = renderComposer({
        mentionSources: {
          threads: [
            thread({
              id: "t-42",
              title: "Ship the release",
              prs: [
                {
                  provider: "github.com",
                  state: "passing",
                  number: 118,
                  org: "pwrdrvr",
                  repo: "PwrAgnt",
                  title: "Fix the thing",
                  url: "https://github.com/pwrdrvr/PwrAgnt/pull/118",
                },
              ],
            }),
          ],
        },
      });
      const input = openPicker("about #118");
      const pullRequest = screen
        .getAllByRole("option")
        .find((option) => option.textContent?.startsWith("#118"));
      fireEvent.click(pullRequest!);
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        "about [pwrdrvr/PwrAgnt#118](https://github.com/pwrdrvr/PwrAgnt/pull/118)",
      );
    });

    it("labels each skill row with its origin and opens the path card from the chip", async () => {
      renderComposer({
        mentionSources: {
          skills: [
            {
              name: "release",
              description: "Release Northwind",
              path: "/src/Northwind/.agents/skills/release/SKILL.md",
              origin: { kind: "project", label: "Northwind", directoryIndex: 0 },
            },
            {
              name: "release",
              description: "Release Harbor",
              path: "/src/Harbor/.agents/skills/release/SKILL.md",
              origin: { kind: "project", label: "Harbor", directoryIndex: 1 },
            },
          ],
        },
      });
      openPicker("run $rel");
      const options = screen.getAllByRole("option");
      expect(options.map((option) => option.textContent)).toEqual([
        "$releaseNorthwindRelease Northwind",
        "$releaseHarborRelease Harbor",
      ]);

      fireEvent.pointerEnter(options[1]!.querySelector(".skill-origin-chip")!);
      const card = await screen.findByRole("group", { name: "Where $release comes from" });
      expect(card.textContent).toContain("/src/Harbor/.agents/skills/release/SKILL.md");
      expect(within(card).getByRole("button", { name: "Copy path" })).toBeTruthy();
      // Outside the Star Map card's DOM, so no camera guard has to learn it.
      expect(screen.getByRole("listbox").contains(card)).toBe(false);
    });

    it("keeps a picked same-named skill's origin on its chip, and out of the sent text", async () => {
      const { container, onSend } = renderComposer({
        mentionSources: {
          skills: [
            {
              name: "release",
              description: "Release Northwind",
              path: "/src/Northwind/.agents/skills/release/SKILL.md",
              origin: { kind: "project", label: "Northwind", directoryIndex: 0 },
            },
            {
              name: "release",
              description: "Release Harbor",
              path: "/src/Harbor/.agents/skills/release/SKILL.md",
              origin: { kind: "project", label: "Harbor", directoryIndex: 1 },
            },
          ],
        },
      });
      const input = openPicker("run $rel");
      fireEvent.click(screen.getAllByRole("option")[1]!);

      const chip = container.querySelector<HTMLElement>(
        ".composer-tiptap-input__mention",
      )!;
      expect(chip.querySelector(".skill-chip__origin")?.textContent).toBe("Harbor");

      // The popover is closed; the chip's card has to live somewhere else.
      expect(screen.queryByRole("listbox")).toBeNull();
      fireEvent.pointerOver(chip);
      const card = await screen.findByRole("group", { name: "Where $release comes from" });
      expect(card.textContent).toContain("/src/Harbor/.agents/skills/release/SKILL.md");

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        "run [$release](/src/Harbor/.agents/skills/release/SKILL.md)",
      );
    });

    it("keeps a trigger with no matches as literal text", async () => {
      const { onSend } = renderComposer({
        mentionSources: { skills: SKILLS },
      });
      const input = openPicker("run $nothinghere");
      expect(screen.queryByRole("listbox")).toBeNull();
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("run $nothinghere");
    });

    it("gives arrows and Enter to the picker before the send path", async () => {
      const { onSend } = renderComposer({
        mentionSources: { skills: SKILLS },
      });
      const input = openPicker("run $de");
      expect(screen.getAllByRole("option")).toHaveLength(2);

      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter" });
      // Enter committed the second row instead of sending the draft.
      expect(onSend).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("run [$debug](/skills/debug.md)");
    });

    it("wraps the picker cursor from the first row to the last and back", () => {
      renderComposer({ mentionSources: { skills: SKILLS } });
      const input = openPicker("run $de");
      const selectedIndex = () =>
        screen
          .getAllByRole("option")
          .findIndex((option) => option.getAttribute("aria-selected") === "true");
      expect(screen.getAllByRole("option")).toHaveLength(2);
      expect(selectedIndex()).toBe(0);

      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(selectedIndex()).toBe(1);

      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(selectedIndex()).toBe(0);
    });

    it("hands Enter back to the send path once Escape closes the picker", async () => {
      const { onSend } = renderComposer({
        mentionSources: { skills: SKILLS },
      });
      const input = openPicker("run $dep");
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith("run $dep");
    });

    it("reopens for the same query later in the same message", () => {
      // Dismissing one `$dep` must not retire every later `$dep`. Keyed on
      // the query alone, Escape poisoned that word for the rest of the
      // message and the picker silently refused to open again.
      const { onSend } = renderComposer({ mentionSources: { skills: SKILLS } });
      const input = openPicker("run $dep");
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();

      fireEvent.change(input, { target: { value: "run $dep and $dep" } });
      expect(screen.getByRole("listbox")).toBeTruthy();
      expect(onSend).not.toHaveBeenCalled();
    });

    it("reopens after backspacing over a dismissed trigger and retyping", () => {
      const { onSend } = renderComposer({ mentionSources: { skills: SKILLS } });
      const input = openPicker("run $dep");
      fireEvent.keyDown(input, { key: "Escape" });

      // Same offsets as the dismissed trigger, so only retiring the
      // dismissal when the trigger moves gets this right.
      fireEvent.change(input, { target: { value: "run $de" } });
      fireEvent.change(input, { target: { value: "run $dep" } });
      expect(screen.getByRole("listbox")).toBeTruthy();
      expect(onSend).not.toHaveBeenCalled();
    });

    it("still closes on Escape once focus has left the editor", () => {
      // The popover deliberately survives a blur, so the editor's key
      // handler is out of the loop — without a window-scope listener the
      // list sits over the card's transcript with no way to dismiss it.
      renderComposer({ mentionSources: { skills: SKILLS } });
      openPicker("run $dep");
      expect(screen.getByRole("listbox")).toBeTruthy();

      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("does not open a picker on a disabled composer", () => {
      // A disabled composer still forwards keys from a field focused
      // before it was disabled, so an un-gated popover would let Enter
      // commit a chip into a composer that is refusing new text.
      renderComposer({ disabled: true, mentionSources: { skills: SKILLS } });
      const input = screen.getByRole("textbox", {
        name: "Message Thread t1",
      });
      fireEvent.change(input, { target: { value: "run $dep" } });
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("keeps a consumed Escape from reaching the host", () => {
      // The star map layer's Escape handler sits on an ancestor and clears
      // the operator's gathered card selection. Closing a popover is not
      // also a request to drop that selection.
      const onKeyDown = vi.fn();
      render(
        <div onKeyDown={onKeyDown}>
          <CompactComposer
            mentionSources={{ skills: SKILLS }}
            onSend={vi.fn()}
            threadTitle="Thread t1"
          />
        </div>,
      );
      const input = screen.getByRole("textbox", {
        name: "Message Thread t1",
      });
      fireEvent.change(input, { target: { value: "run $dep" } });
      onKeyDown.mockClear();

      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it("points the editor at the open listbox and its active row", () => {
      renderComposer({ mentionSources: { skills: SKILLS } });
      const input = openPicker("run $de");
      const listbox = screen.getByRole("listbox");
      expect(input.getAttribute("aria-controls")).toBe(listbox.id);
      expect(input.getAttribute("aria-activedescendant")).toBe(
        screen.getAllByRole("option")[0]!.id,
      );
    });

    it("asks the host to load a population when a trigger opens", () => {
      // Lazy on purpose: a card the operator only reads must not pay for a
      // skill list or a navigation snapshot it never shows.
      const ensureSkillsLoaded = vi.fn();
      const ensureNavigationLoaded = vi.fn();
      renderComposer({
        mentionSources: { ensureNavigationLoaded, ensureSkillsLoaded },
      });
      expect(ensureSkillsLoaded).not.toHaveBeenCalled();
      expect(ensureNavigationLoaded).not.toHaveBeenCalled();

      openPicker("run $de");
      expect(ensureSkillsLoaded).toHaveBeenCalled();
      expect(ensureNavigationLoaded).not.toHaveBeenCalled();

      openPicker("look in @ap");
      expect(ensureNavigationLoaded).toHaveBeenCalled();
    });

    it("keeps two chips at their own offsets in one draft", async () => {
      // Where the index math breaks if it breaks: a chip is zero-width in
      // the plain draft, so the second insert has to shift nothing and the
      // serializer has to splice both back at the right offsets.
      const { onSend } = renderComposer({
        mentionSources: {
          directories: [
            {
              key: "d-app",
              kind: "directory",
              label: "app",
              path: "/dev/app",
            } as NavigationDirectorySummary,
          ],
          skills: SKILLS,
        },
      });
      const input = openPicker("run $dep");
      fireEvent.click(screen.getByRole("option"));

      // Paste, not `change`: the test-only value setter replaces the whole
      // document and would drop the chip already in it.
      pasteMarkdown(input, "over @ap");
      fireEvent.click(await screen.findByRole("option"));

      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(onSend).toHaveBeenCalledWith(
        "run [$deploy](/skills/deploy.md) over [@app](/dev/app)",
      );
    });

    it("puts a bounced send back with its chips intact", async () => {
      const onSend = vi.fn(async () => false);
      const { container } = render(
        <CompactComposer
          mentionSources={{ skills: SKILLS }}
          onSend={onSend}
          threadTitle="Thread t1"
        />,
      );
      const input = openPicker("run $dep");
      fireEvent.click(screen.getByRole("option"));
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => {
        expect(
          container.querySelector(".composer-tiptap-input__mention")?.textContent,
        ).toBe("$deploy");
      });
    });
  });
});

describe("CompactComposer Linear pastes", () => {
  const LINEAR_TEXT = `<issue identifier="PWR-5"><description>${
    '<linear-image>{"type":"image","attrs":{"src":"https://uploads.linear.app/o/i/f","alt":"shot.png"}}</linear-image>'
  }</description></issue>`;
  const FETCHED: FetchLinearPastedImagesResponse = {
    status: "fetched",
    failed: 0,
    images: [{ name: "shot.png", mimeType: "image/png", dataBase64: btoa("png-bytes") }],
  };

  beforeEach(() => {
    resetHashReferencePreferencesForTests();
    vi.mocked(normalizeImageFile).mockImplementation(async (file) =>
      normalizedImage(file),
    );
  });

  it("attaches the images and holds Send while they download", async () => {
    const download = deferred<FetchLinearPastedImagesResponse>();
    const fetchLinearPastedImages = vi.fn(() => download.promise);
    const { onSend } = renderComposer({ fetchLinearPastedImages });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });

    pasteMarkdown(input, LINEAR_TEXT);
    fireEvent.change(input, { target: { value: "Look at this" } });
    expect(fetchLinearPastedImages).toHaveBeenCalledWith({ text: LINEAR_TEXT });
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    await act(async () => download.resolve(FETCHED));
    await screen.findByRole("img", { name: "shot.png" });
    await waitFor(() => expect(send.disabled).toBe(false));
    await act(async () => {
      fireEvent.click(send);
    });
    expect(onSend).toHaveBeenCalledWith(
      "Look at this",
      [expect.objectContaining({ name: "shot.png" })],
      [],
    );
  });

  it("says why when the links expired and there is no Linear connection", async () => {
    const onAttachmentError = vi.fn();
    renderComposer({
      fetchLinearPastedImages: vi.fn(async () => ({ status: "unavailable" as const })),
      onAttachmentError,
    });

    pasteMarkdown(screen.getByRole("textbox", { name: "Message Thread t1" }), LINEAR_TEXT);

    await waitFor(() => {
      expect(onAttachmentError).toHaveBeenCalledWith(
        expect.stringMatching(/^Linear images not attached\. Linear image links expire/),
      );
    });
  });

  it("names a partial download and still attaches what arrived", async () => {
    const onAttachmentError = vi.fn();
    renderComposer({
      fetchLinearPastedImages: vi.fn(async () => ({ ...FETCHED, failed: 2 })),
      onAttachmentError,
    });

    pasteMarkdown(screen.getByRole("textbox", { name: "Message Thread t1" }), LINEAR_TEXT);

    await screen.findByRole("img", { name: "shot.png" });
    expect(onAttachmentError).toHaveBeenCalledWith(
      "Some Linear images not attached. 2 images could not be downloaded from Linear.",
    );
  });

  it("drops images that arrive after the composer moved to another thread", async () => {
    const download = deferred<FetchLinearPastedImagesResponse>();
    const fetchLinearPastedImages = vi.fn(() => download.promise);
    const { rerender } = renderComposer({ draftScopeKey: "t1", fetchLinearPastedImages });
    const normalizedBefore = vi.mocked(normalizeImageFile).mock.calls.length;

    pasteMarkdown(screen.getByRole("textbox", { name: "Message Thread t1" }), LINEAR_TEXT);
    rerender(
      <CompactComposer
        draftScopeKey="t2"
        fetchLinearPastedImages={fetchLinearPastedImages}
        onSend={vi.fn()}
        threadTitle="Thread t1"
      />,
    );
    await act(async () => download.resolve(FETCHED));

    expect(screen.queryByRole("img", { name: "shot.png" })).toBeNull();
    expect(vi.mocked(normalizeImageFile).mock.calls.length).toBe(normalizedBefore);
  });

  it("leaves the paste as text when the setting is off or the text names no image", async () => {
    const onAttachmentError = vi.fn();
    const fetchLinearPastedImages = vi.fn(async () => ({ status: "disabled" as const }));
    renderComposer({ fetchLinearPastedImages, onAttachmentError });
    const input = screen.getByRole("textbox", { name: "Message Thread t1" });

    pasteMarkdown(input, "plain words");
    expect(fetchLinearPastedImages).not.toHaveBeenCalled();
    pasteMarkdown(input, LINEAR_TEXT);
    await waitFor(() => expect(fetchLinearPastedImages).toHaveBeenCalledOnce());
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "hi" } });
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(onAttachmentError).not.toHaveBeenCalledWith(expect.any(String));
  });

  it("keeps an Escaped `#` popover closed while typing on, until the caret leaves", async () => {
    // Escape names the `#`, not its query. Typing on keeps it closed, and
    // the hidden rows must not retire the `#` as cold: leaving the reference
    // and returning lists the thread again.
    renderComposer({
      mentionSources: {
        threads: [{
          id: "factory-pilot",
          source: "codex" as const,
          title: "Factory pilot live walkthrough",
          titleSource: "explicit" as const,
          updatedAt: 100,
          linkedDirectories: [],
        }],
      },
    });

    const input = screen.getByRole("textbox", { name: "Message Thread t1" }) as HTMLTextAreaElement;
    const listbox = () =>
      screen.queryByRole("listbox", { name: "Threads and pull requests" });

    fireEvent.change(input, { target: { value: "Fix #Factory" } });
    await screen.findByRole("listbox", { name: "Threads and pull requests" });

    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(listbox()).toBeNull());

    fireEvent.change(input, { target: { value: "Fix #Factory pilot" } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(listbox()).toBeNull();

    act(() => input.setSelectionRange(2, 2));
    await waitFor(() => expect(listbox()).toBeNull());
    act(() => input.setSelectionRange(18, 18));
    expect(
      within(
        await screen.findByRole("listbox", { name: "Threads and pull requests" }),
      ).getByRole("option", { name: /#Factory pilot live walkthrough/ }),
    ).toBeTruthy();
  });

  it("keeps a `#` popover closed after Escape reaches it through the window", async () => {
    // With focus outside the editor, Escape arrives through the
    // window-level listener rather than the editor's key handler. It must
    // dismiss the `#` itself, not just the current query.
    renderComposer({
      mentionSources: {
        threads: [{
          id: "factory-pilot",
          source: "codex" as const,
          title: "Factory pilot live walkthrough",
          titleSource: "explicit" as const,
          updatedAt: 100,
          linkedDirectories: [],
        }],
      },
    });

    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    const listbox = () =>
      screen.queryByRole("listbox", { name: "Threads and pull requests" });

    fireEvent.change(input, { target: { value: "Fix #Factory" } });
    await screen.findByRole("listbox", { name: "Threads and pull requests" });

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(listbox()).toBeNull());

    fireEvent.change(input, { target: { value: "Fix #Factory p" } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(listbox()).toBeNull();
  });

  it("preserves highlighted # option across async reorder and toggles sticky PRs/MRs vs Threads order", () => {
    const pr12345 = {
      provider: "github.com" as const,
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 12345,
      state: "pending" as const,
      title: "Fix search ranking",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/12345",
    };
    const loaded1 = {
      id: "loaded-1",
      source: "codex" as const,
      title: "Older match",
      titleSource: "explicit" as const,
      updatedAt: 100,
      linkedDirectories: [],
      prs: [pr12345],
    };
    const loaded2 = {
      id: "loaded-2",
      source: "codex" as const,
      title: "Second match",
      titleSource: "explicit" as const,
      updatedAt: 50,
      linkedDirectories: [],
      prs: [pr12345],
    };
    const newerOwner = {
      id: "owner-top",
      source: "codex" as const,
      title: "Newest match",
      titleSource: "explicit" as const,
      updatedAt: 900,
      linkedDirectories: [],
      prs: [pr12345],
    };

    const { rerender } = renderComposer({
      mentionSources: {
        threads: [loaded1, loaded2],
        navigationLoading: true,
      },
    });

    const input = screen.getByRole("textbox", { name: "Message Thread t1" });
    fireEvent.change(input, { target: { value: "Check #12345" } });
    const listbox = screen.getByRole("listbox", { name: "Threads and pull requests" });

    // Default numeric order is PRs/MRs first.
    expect(within(listbox).getAllByRole("option")[0]?.textContent).toContain("#12345");
    expect(screen.getByRole("button", { name: "PRs/MRs" }).getAttribute("aria-pressed")).toBe("true");

    // Arrow down twice onto Second match (index 2: PR, Older, Second).
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(within(listbox).getByRole("option", { selected: true }).textContent).toContain("Second match");

    // Async owner search prepends Newest match: highlight stays pinned on Second match.
    rerender(
      <CompactComposer
        onSend={vi.fn()}
        threadTitle="Thread t1"
        mentionSources={{
          threads: [newerOwner, loaded1, loaded2],
          navigationLoading: false,
          navigationSettledQuery: "12345",
        }}
      />,
    );
    expect(within(listbox).getByRole("option", { selected: true }).textContent).toContain("Second match");

    // Flipping the sticky toggle to Threads moves threads first and resets highlight to row 0.
    fireEvent.click(screen.getByRole("button", { name: "Threads" }));
    expect(screen.getByRole("button", { name: "Threads" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(listbox).getAllByRole("option")[0]?.textContent).toContain("Newest match");
    expect(within(listbox).getByRole("option", { selected: true }).textContent).toContain("Newest match");
  });
});
