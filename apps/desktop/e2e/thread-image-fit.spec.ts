import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { expect, test, type Locator } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { writeFakeKimiExecutable, writeOwnerProfileConfig } from "./fixtures/fake-agent-executables";

const specDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureImagePath = path.resolve(
  specDir,
  "fixtures/thread-image-fit/thread-image.png"
);

async function seedSvgReplayProfile(homeRoot: string): Promise<void> {
  // Startup discovery can run a host Kimi version probe even in Codex replay.
  // Kimi extracts a native bundle into this fixture home during that probe.
  await writeOwnerProfileConfig({ homeRoot, contents: "[acp_agents.kimi]\nenabled = false\n" });
}

function createSvgImageDataUrl(params: {
  color: string;
  height: number;
  label: string;
  width: number;
}): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${params.width}" height="${params.height}" viewBox="0 0 ${params.width} ${params.height}"><rect width="100%" height="100%" fill="${params.color}"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="${Math.max(6, Math.min(params.height / 2, 18))}">${params.label}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

async function createThreadImageFitFixture(scrollProbe = false): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-thread-image-fit-"));
  const fixturePath = path.join(rootDir, "thread-image-fit.fixture.json");
  const imageBuffer = await readFile(fixtureImagePath);
  const imageUrl = `data:image/png;base64,${imageBuffer.toString("base64")}`;
  const smallImageUrl = createSvgImageDataUrl({
    color: "#2b6cb0",
    height: 40,
    label: "small",
    width: 80,
  });
  const tinyImageUrl = createSvgImageDataUrl({
    color: "#7c2d12",
    height: 8,
    label: "tiny",
    width: 12,
  });

  const secondMessageText = scrollProbe
    ? Array.from({ length: 60 }, (_, index) => `Scroll probe paragraph ${index + 1}.`).join("\n\n")
    : "Small pasted image should not be enlarged.";
  const offscreenImage = scrollProbe
    ? [{ type: "image", url: imageUrl, alt: "Offscreen scroll probe" }]
    : [];

  const bottomImages = [
    {
      type: "image",
      url: smallImageUrl,
      alt: "Small intrinsic screenshot",
    },
    {
      type: "image",
      url: tinyImageUrl,
      alt: "Tiny intrinsic screenshot",
    },
  ];
  const trailingMessage = scrollProbe
    ? [
        {
          type: "message",
          id: "message-image-fit-3",
          role: "user",
          text: "Small pasted image should not be enlarged.",
          parts: [
            {
              type: "text",
              text: "Small pasted image should not be enlarged.",
            },
            ...bottomImages,
          ],
        },
      ]
    : [];
  const trailingMessages = scrollProbe
    ? [
        {
          id: "message-image-fit-3",
          role: "user",
          text: "Small pasted image should not be enlarged.",
          parts: [
            {
              type: "text",
              text: "Small pasted image should not be enlarged.",
            },
            ...bottomImages,
          ],
        },
      ]
    : [];
  // User media groups lift above their own text bubble, so the scroll-probe
  // fixture places the bottom images in a trailing turn below the 60-paragraph
  // spacer while keeping "Offscreen scroll probe" above it.
  const secondMessageParts = scrollProbe
    ? [
        ...offscreenImage,
        {
          type: "text",
          text: secondMessageText,
        },
      ]
    : [
        {
          type: "text",
          text: secondMessageText,
        },
        ...bottomImages,
      ];

  await mkdir(rootDir, { recursive: true });
  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        metadata: {
          backend: "codex",
          scenario: "thread-image-fit",
          threadId: "019dd46b-1e50-7463-ab57-0a454b9c31a1",
        },
        steps: [
          {
            id: "initialize-1",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: { name: "Replay Codex", version: "1.0.0" },
              methods: ["thread/list", "thread/read", "skills/list"],
            },
          },
          {
            id: "thread-list-1",
            kind: "response",
            method: "thread/list",
            result: [
              {
                id: "019dd46b-1e50-7463-ab57-0a454b9c31a1",
                title: "Fix Composer Auto Saves",
                titleSource: "explicit",
                source: "codex",
                executionMode: "default",
                linkedDirectories: [],
                updatedAt: 1777386113422,
              },
            ],
          },
          {
            id: "skills-list-1",
            kind: "response",
            method: "skills/list",
            result: [],
          },
          {
            id: "thread-read-1",
            kind: "response",
            method: "thread/read",
            result: {
              entries: [
                {
                  type: "message",
                  id: "message-image-fit-1",
                  role: "user",
                  text: "Add this: when renaming a thread, the popup should have the text selected by default with focus in the text entry.",
                  parts: [
                    {
                      type: "text",
                      text: "Add this: when renaming a thread, the popup should have the text selected by default with focus in the text entry.",
                    },
                    {
                      type: "image",
                      url: imageUrl,
                      alt: "Thread rename focus screenshot",
                    },
                  ],
                },
                {
                  type: "message",
                  id: "message-image-fit-2",
                  role: "user",
                  text: secondMessageText,
                  parts: secondMessageParts,
                },
                ...trailingMessage,
              ],
              messages: [
                {
                  id: "message-image-fit-1",
                  role: "user",
                  text: "Add this: when renaming a thread, the popup should have the text selected by default with focus in the text entry.",
                  parts: [
                    {
                      type: "text",
                      text: "Add this: when renaming a thread, the popup should have the text selected by default with focus in the text entry.",
                    },
                    {
                      type: "image",
                      url: imageUrl,
                      alt: "Thread rename focus screenshot",
                    },
                  ],
                },
                {
                  id: "message-image-fit-2",
                  role: "user",
                  text: secondMessageText,
                  parts: secondMessageParts,
                },
                ...trailingMessages,
              ],
              lastUserMessage: "Add this: when renaming a thread, the popup should have the text selected by default with focus in the text entry.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );

  return {
    fixturePath,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function readImageMetrics(image: Locator) {
  return await image.evaluate((element) => {
    const img = element as HTMLImageElement;
    const rect = img.getBoundingClientRect();
    const buttonRect = img
      .closest(".transcript-message__image-button")
      ?.getBoundingClientRect();

    return {
      buttonHeight: buttonRect?.height ?? 0,
      buttonWidth: buttonRect?.width ?? 0,
      naturalHeight: img.naturalHeight,
      naturalWidth: img.naturalWidth,
      renderedHeight: rect.height,
      renderedWidth: rect.width,
    };
  });
}

async function readLoadedImageMetrics(image: Locator) {
  // A lazy image can have a visible placeholder before its intrinsic size is
  // available. Fit assertions need loaded pixels, unlike the lazy-load probes.
  await expect.poll(() => image.evaluate((element) => {
    const img = element as HTMLImageElement;
    return img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
  }), { message: "Transcript image must load before measuring its fit" }).toBe(true);
  return await readImageMetrics(image);
}

test("fits wide, small, and tiny pasted transcript images", async () => {
  const fixture = await createThreadImageFitFixture();
  const app = await launchElectronApp({
    fixturePath: fixture.fixturePath,
    windowSize: {
      width: 1280,
      height: 720,
    },
  });

  try {
    await test.step("open the replay-backed image thread", async () => {
      await app.window
        .getByRole("button", { name: /Fix Composer Auto Saves/i })
        .first()
        .click();

      await expect(
        app.window.getByRole("heading", {
          level: 2,
          name: "Fix Composer Auto Saves",
        })
      ).toBeVisible();
    });

    await test.step("fit the wide image without cropping", async () => {
      const image = app.window.getByAltText("Thread rename focus screenshot");
      await expect(image).toBeVisible();

      const metrics = await readLoadedImageMetrics(image);
      const naturalRatio = metrics.naturalWidth / metrics.naturalHeight;
      const renderedRatio = metrics.renderedWidth / metrics.renderedHeight;

      expect(metrics.naturalWidth).toBe(848);
      expect(metrics.naturalHeight).toBe(372);
      expect(Math.abs(renderedRatio - naturalRatio)).toBeLessThan(0.05);
      // The frame hugs the picture: no letterbox bars around it.
      expect(Math.abs(metrics.renderedWidth - metrics.buttonWidth)).toBeLessThan(1);
      expect(Math.abs(metrics.renderedHeight - metrics.buttonHeight)).toBeLessThan(1);
    });

    await test.step("keep the small image at intrinsic size inside its square 2-col tile", async () => {
      const image = app.window.getByAltText("Small intrinsic screenshot");
      await expect(image).toBeVisible();

      const metrics = await readLoadedImageMetrics(image);
      expect(metrics.naturalWidth).toBe(80);
      expect(metrics.naturalHeight).toBe(40);
      expect(metrics.renderedWidth).toBeCloseTo(80, 0);
      expect(metrics.renderedHeight).toBeCloseTo(40, 0);
      // A 2-col tile is a 180px square, scaled down with the whole gallery
      // when the transcript column is narrower (as with the right rail open).
      expect(metrics.buttonWidth).toBeLessThanOrEqual(180.5);
      expect(metrics.buttonWidth).toBeGreaterThan(120);
      expect(Math.abs(metrics.buttonHeight - metrics.buttonWidth)).toBeLessThan(1);
    });

    await test.step("keep the tiny image intrinsic inside its square 2-col tile", async () => {
      const image = app.window.getByAltText("Tiny intrinsic screenshot");
      await expect(image).toBeVisible();

      const metrics = await readLoadedImageMetrics(image);
      expect(metrics.naturalWidth).toBe(12);
      expect(metrics.naturalHeight).toBe(8);
      expect(metrics.renderedWidth).toBeCloseTo(12, 0);
      expect(metrics.renderedHeight).toBeCloseTo(8, 0);
      // A 2-col tile is a 180px square, scaled down with the whole gallery
      // when the transcript column is narrower (as with the right rail open).
      expect(metrics.buttonWidth).toBeLessThanOrEqual(180.5);
      expect(metrics.buttonWidth).toBeGreaterThan(120);
      expect(Math.abs(metrics.buttonHeight - metrics.buttonWidth)).toBeLessThan(1);
    });
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});

test("copies a transcript SVG as PNG for the composer", async () => {
  const fixture = await createThreadImageFitFixture();
  const app = await launchElectronApp({ fixturePath: fixture.fixturePath });

  try {
    await app.window.getByRole("button", { name: /Fix Composer Auto Saves/i }).first().click();
    await app.window.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: async (items: ClipboardItem[]) => {
            const blob = await items[0].getType("image/png");
            (window as Window & { testCopiedImage?: Blob }).testCopiedImage = blob;
          },
        },
      });
    });

    await app.window.getByAltText("Small intrinsic screenshot").click();
    await app.window.getByRole("button", { name: "Copy image" }).click();
    await expect(app.window.getByText("Copy image succeeded")).toBeAttached();
    const image = await app.window.evaluate(async () => {
      const blob = (window as Window & { testCopiedImage?: Blob }).testCopiedImage;
      return blob ? { type: blob.type, size: blob.size } : undefined;
    });
    expect(image?.type).toBe("image/png");
    expect(image?.size).toBeGreaterThan(0);

    await app.window.getByRole("dialog", { name: "Expanded image" })
      .getByRole("button", { name: "Close" }).click();
    await app.window.evaluate(() => {
      const blob = (window as Window & { testCopiedImage?: Blob }).testCopiedImage;
      const composer = document.querySelector("#thread-composer");
      if (!blob || !composer) throw new Error("Copied image or composer unavailable");
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], "copied-flamegraph.png", { type: "image/png" }));
      composer.dispatchEvent(new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      }));
    });
    await expect(app.window.getByAltText("copied-flamegraph.png")).toBeVisible();
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});

test("runs SVG flamegraph controls in an isolated lightbox frame", async () => {
  const fixture = await createThreadImageFitFixture();
  const homeRoot = path.join(path.dirname(fixture.fixturePath), "home");
  const codexHome = path.join(homeRoot, ".codex");
  const svgPath = path.join(codexHome, "worktrees", "flamegraph.svg");
  const replay = JSON.parse(await readFile(fixture.fixturePath, "utf8"));
  const read = replay.steps.find((step: { method?: string }) => step.method === "thread/read");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160" onload="init(evt)">
    <script><![CDATA[
      function init() {
        document.getElementById("state").textContent = "Ready";
        document.getElementById("frame").setAttribute("fill", "lime");
      }
      window.addEventListener("mouseover", function(event) {
        if (event.target.id === "frame") document.getElementById("details").textContent = "Function: frame";
      });
      window.addEventListener("click", function(event) {
        if (event.target.id === "frame") {
          document.getElementById("state").textContent = "Zoomed";
          history.replaceState(null, null, "?x=1");
        }
        if (event.target.id === "search") search_prompt();
      });
      function search_prompt() { prompt("Search", ""); }
      function search(term) {
        history.replaceState(null, null, "?s=" + term);
        document.getElementById("matched").textContent = term;
      }
    ]]></script>
    <rect id="frame" x="20" y="30" width="180" height="60" fill="orange"/>
    <text id="state" x="20" y="115">Loading</text>
    <text id="details" x="20" y="135"> </text>
    <text id="search" x="230" y="35">Search</text>
    <text id="matched" x="230" y="55"> </text>
  </svg>`;
  await mkdir(path.dirname(svgPath), { recursive: true });
  await writeFile(svgPath, svg);
  const image = {
    type: "image",
    url: pathToFileURL(svgPath).toString(),
    alt: "Interactive flamegraph",
  };
  for (const message of [...read.result.entries, ...read.result.messages]) {
    if (message.id === "message-image-fit-2") message.parts[2] = image;
  }
  await writeFile(fixture.fixturePath, JSON.stringify(replay));
  const invocationLogPath = path.join(path.dirname(fixture.fixturePath), "kimi-invocations.jsonl");
  const fakeBin = path.join(homeRoot, "bin");
  await writeFile(invocationLogPath, "");
  await writeFakeKimiExecutable(path.join(fakeBin, "kimi"), { invocationLogPath });
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const app = await launchElectronApp({
    fixturePath: fixture.fixturePath,
    homeRoot,
    env: {
      CODEX_HOME: codexHome,
      [pathKey]: [fakeBin, path.dirname(process.execPath), process.env[pathKey]].filter(Boolean).join(path.delimiter),
    },
    preLaunchHook: seedSvgReplayProfile,
  });

  try {
    await app.window.getByRole("button", { name: /Fix Composer Auto Saves/i }).first().click();
    await app.window.getByAltText("Interactive flamegraph").click();
    await expect(app.window.getByText("This SVG has interactive controls")).toBeVisible();
    // The picture itself is the way in, and its scripts wait for the notice.
    const lightbox = app.window.getByRole("dialog", { name: "Expanded image" });
    await lightbox.getByRole("img", { name: "Interactive flamegraph" }).click();
    const notice = app.window.getByRole("dialog", { name: "Run this SVG\u2019s scripts?" });
    await expect(notice.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(app.window.locator('iframe[title="Interactive SVG: Interactive flamegraph"]')).toHaveCount(0);
    await notice.getByRole("button", { name: "Run Once" }).click();
    await expect(notice).toBeHidden();
    const frame = app.window.frameLocator('iframe[title="Interactive SVG: Interactive flamegraph"]');
    await expect(frame.locator("#state")).toHaveText("Ready");
    // A child document's paint entry can precede embedding its surface in
    // the window compositor. Only the running SVG turns the frame green, so
    // read back its hover point to distinguish it from the orange preview
    // before sending the single pointer move into the isolated frame.
    const frameBox = await frame.locator("#frame").boundingBox();
    if (!frameBox) throw new Error("Interactive SVG frame has no bounds");
    const nativeWindow = await app.electronApp.browserWindow(app.window);
    const hoverPoint = {
      x: Math.floor(frameBox.x + frameBox.width / 2),
      y: Math.floor(frameBox.y + frameBox.height / 2),
    };
    const opaqueLime = [0, 255, 0, 255]; // The same bytes in RGBA and BGRA.
    await expect.poll(async () => {
      const pixel = await nativeWindow.evaluate(async (window, point) => {
        const image = await window.webContents.capturePage({ ...point, width: 1, height: 1 });
        return [...image.toBitmap().subarray(0, 4)];
      }, hoverPoint);
      // Software capture on macOS has returned [0, 255, 1, 255] for lime.
      // Allow one level in RGB and still require full opacity.
      return pixel.map((channel, index) =>
        index < 3 && Math.abs(channel - opaqueLime[index]) <= 1 ? opaqueLime[index] : channel,
      );
    }, { message: "Window compositor has presented the SVG hover target" }).toEqual(opaqueLime);
    await frame.locator("#frame").hover();
    await expect(frame.locator("#details")).toHaveText("Function: frame");
    await frame.locator("#frame").click();
    await expect(frame.locator("#state")).toHaveText("Zoomed");

    await frame.locator("#search").click();
    await app.window.getByRole("textbox", { name: "Search SVG frames" }).press("Escape");
    await expect(app.window.getByRole("dialog", { name: "Expanded image" })).toBeVisible();
    await expect(app.window.getByRole("textbox", { name: "Search SVG frames" })).toBeHidden();
    await frame.locator("#search").click();
    await app.window.getByRole("textbox", { name: "Search SVG frames" }).fill("frame");
    await app.window.getByRole("button", { name: "Find" }).click();
    await expect(frame.locator("#matched")).toHaveText("frame");
    const isolation = await frame.locator("html").evaluate(async () => {
      let parentDomAccessible = true;
      try {
        void window.parent.document.body;
      } catch {
        parentDomAccessible = false;
      }
      const popupOpened = window.open("about:blank") !== null;
      const fetchAllowed = await fetch("data:text/plain,probe")
        .then(() => true, () => false);
      return { origin: location.origin, parentDomAccessible, popupOpened, fetchAllowed };
    });
    expect(isolation).toEqual({
      origin: "null",
      parentDomAccessible: false,
      popupOpened: false,
      fetchAllowed: false,
    });
    // The replay thread can open before startup ACP discovery finishes.
    await expect.poll(() => app.window.evaluate(async () => {
      const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
      const { providerRefresh } = await api.listBackends!();
      return providerRefresh?.state;
    }), { message: "Startup provider discovery completed" }).toEqual(expect.stringMatching(/^(ready|degraded)$/));
    expect(await readFile(invocationLogPath, "utf8"), "SVG replay must never invoke Kimi").toBe("");
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});

// Two shapes a flame graph arrives in. inferno's fluid layout removes the
// root's `width` and `viewBox` on load, so the frame's own CSS is all that
// sizes it; a fixed flamegraph.pl export keeps both and must scale without
// distortion. Neither may be upscaled past its declared width.
const INTERACTIVE_SVG_SHAPES = [
  {
    name: "a fluid flame graph that removes its own width and viewBox",
    height: 390,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="390" viewBox="0 0 1200 390" onload="init(evt)">
      <script><![CDATA[
        function init() {
          var svg = document.getElementsByTagName("svg")[0];
          svg.removeAttribute("width");
          svg.removeAttribute("viewBox");
        }
      ]]></script>
      <rect width="100%" height="390" fill="#eeeeb0"/>
      <text x="50%" y="24" text-anchor="middle">Fluid flame graph</text>
    </svg>`,
  },
  {
    name: "a fixed flame graph with a viewBox",
    height: undefined,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="330" viewBox="0 0 1200 330" onload="init(evt)">
      <script><![CDATA[ function init() {} ]]></script>
      <rect width="1200" height="330" fill="#eeeeb0"/>
    </svg>`,
  },
];

for (const shape of INTERACTIVE_SVG_SHAPES) {
  test(`keeps the aspect ratio of ${shape.name} in the interactive frame`, async () => {
    const fixture = await createThreadImageFitFixture();
    const homeRoot = path.join(path.dirname(fixture.fixturePath), "home");
    const codexHome = path.join(homeRoot, ".codex");
    const svgPath = path.join(codexHome, "worktrees", "aspect.svg");
    const replay = JSON.parse(await readFile(fixture.fixturePath, "utf8"));
    const read = replay.steps.find((step: { method?: string }) => step.method === "thread/read");
    await mkdir(path.dirname(svgPath), { recursive: true });
    await writeFile(svgPath, shape.svg);
    const image = { type: "image", url: pathToFileURL(svgPath).toString(), alt: "Aspect flame graph" };
    for (const message of [...read.result.entries, ...read.result.messages]) {
      if (message.id === "message-image-fit-2") message.parts[2] = image;
    }
    await writeFile(fixture.fixturePath, JSON.stringify(replay));
    const app = await launchElectronApp({
      fixturePath: fixture.fixturePath,
      homeRoot,
      env: { CODEX_HOME: codexHome },
      preLaunchHook: seedSvgReplayProfile,
      windowSize: { width: 1280, height: 900 },
    });

    try {
      await app.window.getByRole("button", { name: /Fix Composer Auto Saves/i }).first().click();
      await app.window.getByAltText("Aspect flame graph").click();
      await app.window.getByRole("button", { name: "Interact with SVG" }).click();
      await app.window.getByRole("button", { name: "Run Once" }).click();
      const frame = app.window.frameLocator('iframe[title="Interactive SVG: Aspect flame graph"]');
      const root = frame.locator("body > svg");
      await expect(root).toBeVisible();
      // Read after the SVG's own load handler has run: the fluid shape only
      // loses its width and viewBox there.
      await expect.poll(() => root.evaluate(() => document.readyState)).toBe("complete");
      const box = await root.evaluate((svg) => {
        const rect = svg.getBoundingClientRect();
        return { width: rect.width, height: rect.height, frameWidth: document.documentElement.clientWidth };
      });

      const expectedWidth = Math.min(box.frameWidth, 1200);
      expect(Math.abs(box.width - expectedWidth)).toBeLessThanOrEqual(1);
      const expectedHeight = shape.height ?? expectedWidth * 330 / 1200;
      expect(Math.abs(box.height - expectedHeight)).toBeLessThanOrEqual(1);
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });
}

test("loads an offscreen transcript image only after scrolling it into view", async () => {
  const fixture = await createThreadImageFitFixture(true);
  const app = await launchElectronApp({
    fixturePath: fixture.fixturePath,
    windowSize: { width: 1280, height: 720 },
  });

  try {
    await app.window.getByRole("button", { name: /Fix Composer Auto Saves/i }).first().click();
    const bottomImage = app.window.getByAltText("Tiny intrinsic screenshot");
    await expect.poll(async () => (await readImageMetrics(bottomImage)).naturalWidth).toBe(12);

    const offscreenImage = app.window.getByAltText("Offscreen scroll probe");
    await expect(offscreenImage).toBeAttached();
    await expect(offscreenImage).not.toBeInViewport();
    expect(await offscreenImage.getAttribute("src")).toBeNull();
    expect((await readImageMetrics(offscreenImage)).naturalWidth).toBe(0);

    // A user scroll detaches bottom-follow. Programmatic scrolling alone
    // can be undone by the transcript's pending bottom-follow frame.
    await app.window.locator(".transcript-list__items").press("Home");
    await offscreenImage.scrollIntoViewIfNeeded();
    await expect(offscreenImage).toBeInViewport();
    await expect.poll(async () => (await readImageMetrics(offscreenImage)).naturalWidth).toBe(848);
    await expect(offscreenImage).toHaveAttribute("src", /^pwragent-image:/);
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});

// Contrived mixed media, held active until both real browser decodes complete.
// This distinguishes missing parts from lazy images without a source or box.
test("shows GIF and PNG thumbnails before turn completion and keeps them after refresh", async () => {
  const fixture = await createThreadImageFitFixture();
  const script = JSON.parse(await readFile(fixture.fixturePath, "utf8"));
  const read = script.steps.find((step: { method: string }) => step.method === "thread/read");
  const threadId = script.metadata.threadId;
  const png = read.result.entries[0].parts[1];
  const parts = [
    { type: "text", text: "Inspect both attachments" },
    { type: "image", url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", alt: "Mixed GIF" },
    { ...png, alt: "Mixed PNG" },
  ];
  const entry = { type: "message", id: "mixed-input", role: "user", text: "Inspect both attachments", parts,
    turn: { id: "mixed-turn", status: "inProgress" } };
  read.result = { entries: [entry], messages: [entry], pagination: { supportsPagination: false, hasPreviousPage: false } };
  // The mixed fixture does not exercise skill discovery; an unconsumed
  // optional response must not block manual turn notifications.
  script.steps = script.steps.filter((step: { method?: string }) => step.method !== "skills/list");
  script.steps.push(
    { id: "mixed-start", kind: "notification", notification: { method: "turn/started", params: { threadId, turn: { id: "mixed-turn", status: "inProgress" } } } },
    { id: "mixed-complete", kind: "notification", notification: { method: "turn/completed", params: { threadId, turnId: "mixed-turn", turn: { id: "mixed-turn", status: "completed", output: [] } } } },
  );
  await writeFile(fixture.fixturePath, JSON.stringify(script));
  const app = await launchElectronApp({ fixturePath: fixture.fixturePath, windowSize: { width: 1280, height: 900 } });
  try {
    await app.window.getByRole("button", { name: /Fix Composer Auto Saves/i }).first().click();
    await expect(app.window.getByAltText("Mixed PNG", { exact: true })).toBeVisible();
    await app.advance({ stepId: "mixed-start" });
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    const verify = async () => {
      for (const alt of ["Mixed GIF", "Mixed PNG"]) {
        const image = app.window.getByAltText(alt, { exact: true });
        await expect(image).toBeVisible();
        await expect.poll(() => image.evaluate((element) => {
          const img = element as HTMLImageElement;
          const rect = img.getBoundingClientRect();
          return Boolean(img.src && img.complete && img.naturalWidth > 0 && rect.width > 0 && rect.height > 0);
        })).toBe(true);
      }
    };
    await verify();
    await app.advance({ stepId: "mixed-complete" });
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await verify();
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});
