import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "./fixtures/electron-test";
import {
  recordDomTrajectory,
  type DomTrajectoryRecorder,
} from "./fixtures/dom-trajectory";
import { launchElectronApp } from "./fixtures/electron-app";
import { startInProcessFederationGateway } from "./fixtures/federation-gateway";
import { openStarMapWindow } from "./fixtures/star-map-window";

const specDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(
  specDir,
  "fixtures/star-map/composer-attachments.fixture.json",
);
const LOCAL_THREAD_TITLE = "Star map attention thread";
const REMOTE_THREAD_TITLE = "Remote attachment thread";

type StartTurnInputItem = {
  mimeType?: string;
  name?: string;
  path?: string;
  text?: string;
  textPreview?: string;
  type: string;
};

type StartTurnRequest = {
  input: StartTurnInputItem[];
  threadId: string;
};

async function openChatCard(
  mapWindow: Page,
  title: string,
): Promise<Locator> {
  const starMap = mapWindow.getByRole("region", {
    name: "Star Map",
    exact: true,
  });
  await expect(starMap).toBeVisible();
  const threadCard = starMap.getByRole("button", {
    name: `Open thread: ${title}`,
  });
  await expect(threadCard).toBeVisible({ timeout: 30_000 });
  await threadCard.click();

  const chatCard = mapWindow.getByRole("region", {
    name: `Chat: ${title}`,
  });
  await expect(chatCard).toBeVisible();
  return chatCard;
}

async function attachPng(
  messageInput: Locator,
  options: { color: string; event: "drop" | "paste"; name: string },
): Promise<void> {
  await messageInput.evaluate(async (input, params) => {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 16;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas context not available");
    context.fillStyle = params.color;
    context.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value) resolve(value);
        else reject(new Error("Could not create PNG blob"));
      }, "image/png");
    });
    const file = new File([blob], params.name, { type: "image/png" });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    input.dispatchEvent(
      params.event === "paste"
        ? new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dataTransfer,
          })
        : new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
    );
  }, options);
}

/**
 * Watch every attribute the card publishes about its composer gate.
 *
 * `StarMapChatCard` publishes `data-composer-block` whenever it withholds
 * the composer, plus `data-card-mount` and `data-detail-identity` to say
 * WHY it holds no detail — it remounted, or the identity it asks for
 * changed. Those were previously read twice, once before the attachments
 * and once after the keystroke was refused, which cannot see a value that
 * changed and changed back; Windows reported `mount=1->1
 * identity=[...]->[...]` while the block reason was `detail:none`, a state
 * the card only reaches with no completed read for that identity. Exactly
 * one of the two named causes must therefore have round-tripped, and two
 * samples cannot say which.
 *
 * `editable` is the composer's own answer rather than the card's, because
 * the two disagreeing is itself a finding — and measured locally they do
 * NOT disagree: the gate opening, `contenteditable` flipping, and the
 * `is-disabled` class clearing all land within 3ms of each other. So a
 * barrier that passed against `contenteditable` saw a gate that was open
 * at that moment, and a later `detail:none` is a withdrawal rather than a
 * composer that was never authorized.
 */
async function recordComposerTrajectory(
  mapWindow: Page,
): Promise<DomTrajectoryRecorder> {
  return await recordDomTrajectory(mapWindow, {
    attributes: [
      "data-composer-block",
      "data-card-mount",
      "data-detail-identity",
    ],
    editableSelector: ".composer-tiptap-input__editor",
    selector: ".star-map-chat-card",
  });
}

/**
 * Wait until the card itself says the composer is authorized.
 *
 * NOT `expect(messageInput).toBeEditable()`, which this spec used and which
 * asserts nothing here: Playwright's editable check is "enabled and not
 * read-only", and a `<div role="textbox">` has neither attribute, so it
 * passes in 5ms against `contenteditable="false"` with
 * `isContentEditable === false`. `contenteditable` only gates the FILL
 * action's element-type check — which is why the keystroke below could
 * refuse an element this barrier had just accepted.
 *
 * `data-composer-block` is the card's own answer and the thing that
 * actually governs the editor: measured locally, the gate clearing,
 * `contenteditable` flipping to `true` and the `is-disabled` class going
 * away all land within 3ms of each other. Absent means authorized.
 */
async function waitForAuthorizedComposer(chatCard: Locator): Promise<void> {
  // `/.+/` rather than the bare presence form, so an authorized card that
  // ever rendered the attribute empty still reads as authorized. Today
  // `composerBlockReason` is `undefined` when the composer is live and a
  // non-empty reason otherwise, so the two agree; this one keeps agreeing if
  // that ever becomes an empty string.
  await expect(chatCard).not.toHaveAttribute("data-composer-block", /.+/);
}

/**
 * Type into the card's composer, reporting the whole gate history if it is
 * closed.
 *
 * Reading `data-composer-block` at the instant the keystroke is refused
 * turns "element is not editable" into the specific term — an unresolved
 * exact identity, a failed read, a non-present thread, or a queue
 * projection that is not ready. The trajectory then says whether that term
 * held the whole time or the composer was withdrawn after this spec had
 * already seen it live, and `RECORDER_LOST` separates both from a renderer
 * that reloaded underneath the spec (which resets the module-scoped mount
 * counter, and so forges `mount=1` for a card that is not the first one).
 */
async function fillReportingComposerBlock(
  chatCard: Locator,
  messageInput: Locator,
  text: string,
  trajectory: DomTrajectoryRecorder,
): Promise<void> {
  try {
    await messageInput.fill(text);
  } catch (error) {
    const block = await chatCard.getAttribute("data-composer-block");
    throw new Error(
      [
        `Composer refused the keystroke: block=${
          block ?? "<absent, so it believed the composer was live>"
        }`,
        "  composer gate trajectory (mutation-driven, identical snapshots"
        + " collapsed):",
        await trajectory.report(),
      ].join("\n"),
      { cause: error },
    );
  }
}

async function attachFilesystemFile(
  mapWindow: Page,
  messageInput: Locator,
  localPath: string,
): Promise<void> {
  await mapWindow.evaluate(() => {
    const fileInput = document.createElement("input");
    fileInput.id = "star-map-e2e-file-input";
    fileInput.type = "file";
    document.body.append(fileInput);
  });
  const fileInput = mapWindow.locator("#star-map-e2e-file-input");
  await fileInput.setInputFiles(localPath);
  await messageInput.evaluate((input) => {
    const file = document.querySelector<HTMLInputElement>(
      "#star-map-e2e-file-input",
    )?.files?.[0];
    if (!file) throw new Error("Filesystem-backed test file was not selected");
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    input.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer,
      }),
    );
  });
}

test("sends pasted, dropped, and local-file attachments from a Star Map chat card", async () => {
  test.slow();
  const fileRoot = await mkdtemp(
    path.join(os.tmpdir(), "pwragent-star-map-attachments-"),
  );
  const notesPath = path.join(fileRoot, "star-map-notes.txt");
  await writeFile(notesPath, "renderer preload attachment evidence\n", "utf8");
  const worktreePath = path.join(fileRoot, "worktree");
  await mkdir(worktreePath);
  const localFixturePath = path.join(fileRoot, "attachments.fixture.json");
  const replay = (await readFile(fixturePath, "utf8")).replace(
    JSON.stringify("/repo/PwrAgent/.worktrees/feature-star-map-audit"),
    JSON.stringify(worktreePath),
  );
  await writeFile(localFixturePath, replay, "utf8");
  const app = await launchElectronApp({ fixturePath: localFixturePath });
  // Hoisted so the `finally` can stop it on the failing path too. Left
  // running, its 250ms backstop and its subtree observer keep sampling
  // through teardown — while the report they produced is being read.
  let trajectory: DomTrajectoryRecorder | undefined;

  try {
    // On macOS, lazy thread startup can replace the loading header between
    // mouse-down and mouse-up. Scope the click to the settled thread header
    // or the persistent title bar on platforms that use it.
    const header = app.window.locator(
      ".thread-header:not(.thread-header--placeholder), .app-titlebar",
    );
    const mapWindow = await openStarMapWindow(app, { header });
    // Armed BEFORE the card opens: the composer's first `detail:none` is the
    // card's own opening state, and a report that cannot show that one has
    // no baseline to call a later `detail:none` a regression against.
    trajectory = await recordComposerTrajectory(mapWindow);
    const chatCard = await openChatCard(mapWindow, LOCAL_THREAD_TITLE);
    const messageInput = chatCard.getByRole("textbox", {
      name: `Message ${LOCAL_THREAD_TITLE}`,
    });
    // The card enables its composer once the exact detail read and the queue
    // both report ready, and attaching never consults that state, so without
    // this the attachment steps below run against a dead composer.
    //
    // It has to be an explicit wait rather than letting `fill` handle it:
    // Playwright rejects a `contenteditable="false"` node as the wrong
    // element type outright instead of retrying until it becomes editable.
    //
    // This barrier is why the Windows failure looked impossible for four CI
    // rounds. It was `expect(messageInput).toBeEditable()`, which passed in
    // 5ms on every Windows run while the recorder above showed the composer
    // blocked from mount to keystroke — so the composer appeared to be live
    // here and dead 300ms later. It was never live: `toBeEditable()` asserts
    // nothing against a `<div role="textbox">` (see the helper), and DOM
    // editability can also observe an editor's initial state before its
    // disabled option is applied. Windows simply takes longer than macOS and
    // Linux to complete the card's exact detail read, and this is the wait
    // that was supposed to cover that.
    await waitForAuthorizedComposer(chatCard);

    await attachPng(messageInput, {
      color: "#2255aa",
      event: "paste",
      name: "pasted-star-map.png",
    });
    const pastedPreview = chatCard.getByRole("img", {
      name: "pasted-star-map.png",
    });
    await expect(pastedPreview).toBeVisible();
    await expect(pastedPreview).toHaveAttribute("src", /^data:image\/png;base64,/);

    await attachPng(messageInput, {
      color: "#aa5522",
      event: "drop",
      name: "dropped-star-map.png",
    });
    const droppedPreview = chatCard.getByRole("img", {
      name: "dropped-star-map.png",
    });
    await expect(droppedPreview).toBeVisible();
    await expect(droppedPreview).toHaveAttribute("src", /^data:image\/png;base64,/);

    await attachFilesystemFile(mapWindow, messageInput, notesPath);
    await expect(
      chatCard.locator('[aria-label="Attached files"]'),
    ).toContainText("star-map-notes.txt");

    // Not a retry: `fill` is attempted exactly once, and a failure is rethrown.
    // It only names the term that withheld the composer, because the bare
    // "element is not editable" this otherwise reports is undiagnosable from an
    // Electron trace.
    await fillReportingComposerBlock(
      chatCard,
      messageInput,
      "Inspect these Star Map attachments",
      trajectory,
    );
    await chatCard.getByRole("button", { name: "Send" }).click();

    // `.toBeDefined()`, not `.not.toBeNull()`: the replay driver returns
    // `undefined` when no turn has been recorded and never `null`, so the
    // null form passes on the first poll and gates nothing — the read below
    // then races the turn it is meant to wait for.
    await expect.poll(async () => await app.getLastStartTurn()).toBeDefined();
    const request = await app.getLastStartTurn() as StartTurnRequest;
    expect(request.threadId).toBe("thread-star-map-attachments");

    const textInput = request.input.find((item) => item.type === "text");
    expect(textInput?.text).toContain("Inspect these Star Map attachments");
    const notesReference = textInput?.text?.match(/\[@star-map-notes\.txt\]\(([^)]+)\)/);
    expect(notesReference).toBeTruthy();
    // Ownership rewrites the explicit reference along with the file's path.
    const referencedNotesPath = decodeURIComponent(notesReference![1]!);

    const imageInputs = request.input.filter(
      (item) => item.type === "localImage",
    );
    expect(imageInputs.map((item) => item.name)).toEqual([
      "pasted-star-map.png",
      "dropped-star-map.png",
    ]);
    for (const imageInput of imageInputs) {
      expect(imageInput.path).toBeTruthy();
      const imageBytes = await readFile(imageInput.path!);
      expect(imageBytes.subarray(0, 8).toString("hex")).toBe(
        "89504e470d0a1a0a",
      );
    }

    const localFileInput = request.input.find(
      (item) => item.type === "localFile",
    );
    expect(localFileInput).toEqual(
      expect.objectContaining({
        mimeType: "text/plain",
        name: "star-map-notes.txt",
        path: expect.stringContaining(path.join("thread-assets", "codex", "thread-star-map-attachments")),
        textPreview: "renderer preload attachment evidence\n",
        type: "localFile",
      }),
    );
    expect(localFileInput?.path).not.toBe(notesPath);
    if (!localFileInput?.path) throw new Error("Expected a thread-owned local file.");
    expect(referencedNotesPath).toBe(localFileInput.path);
    expect(await readFile(localFileInput.path, "utf8")).toBe("renderer preload attachment evidence\n");
  } finally {
    await trajectory?.stop();
    await app.close();
    await rm(fileRoot, { recursive: true, force: true });
  }
});

test("rejects a local file on a remote Star Map chat card", async () => {
  test.slow();
  const fileRoot = await mkdtemp(
    path.join(os.tmpdir(), "pwragent-star-map-remote-attachment-"),
  );
  const notesPath = path.join(fileRoot, "remote-notes.txt");
  await writeFile(notesPath, "must remain local\n", "utf8");
  const gateway = await startInProcessFederationGateway({
    threads: [
      {
        id: "remote-attachment-thread",
        title: REMOTE_THREAD_TITLE,
        threadStatus: "active",
        updatedAt: Date.now(),
      },
    ],
  });
  const app = await launchElectronApp({
    fixturePath,
    secretStorage: "memory",
  });

  try {
    await app.window.getByRole("button", { name: "Open settings" }).click();
    await app.window
      .getByRole("navigation", { name: "Settings sections" })
      .getByRole("button", { name: "Federation", exact: true })
      .click();
    await app.window.getByText("Full invites", { exact: true }).click();
    await app.window.getByLabel("Import invite").fill(gateway.invite);
    await app.window.getByRole("button", { name: "Import invite" }).click();
    await gateway.waitForConnection(30_000);
    await expect(
      app.window
        .getByRole("region", { name: "Connection" })
        .getByText("Connected", { exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await app.window.getByRole("button", { name: "Exit Settings" }).click();

    const mapWindow = await openStarMapWindow(app);
    const chatCard = await openChatCard(mapWindow, REMOTE_THREAD_TITLE);
    const messageInput = chatCard.getByRole("textbox", {
      name: `Message ${REMOTE_THREAD_TITLE}`,
    });
    await waitForAuthorizedComposer(chatCard);
    await attachFilesystemFile(mapWindow, messageInput, notesPath);

    await expect(chatCard.getByRole("alert")).toContainText(
      "Local files cannot be attached to a thread on another instance.",
    );
    await expect(
      chatCard.locator('[aria-label="Attached files"]'),
    ).toHaveCount(0);
    await expect(chatCard.locator(".compact-composer__send")).toBeDisabled();
  } finally {
    await app.close();
    await gateway.close();
    await rm(fileRoot, { recursive: true, force: true });
  }
});
