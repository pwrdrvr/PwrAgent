import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  combinedDeliveryPreamble,
  combinedDeliverySenderLine,
} from "@pwragent/shared/combined-delivery";
import type {
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import { ImageGalleryLayer, openImageGallery } from "../src/renderer/src/features/thread-detail/ImageGalleryLayer";
import { collectThreadImageGallery } from "../src/renderer/src/features/thread-detail/thread-image-gallery";
import "../src/renderer/src/styles/app.css";

// A realistic catalogue of transcript images: the shapes operators actually
// paste and agents actually produce, drawn as real PNG pixels so alpha probing
// and aspect classification run exactly as they do in the app.

type Draw = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

function png(width: number, height: number, draw: Draw): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext("2d")!, width, height);
  return canvas.toDataURL("image/png");
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  fill: string,
) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
}

function textLines(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  count: number,
  lineHeight: number,
  color: string,
) {
  for (let line = 0; line < count; line += 1) {
    const lineWidth = width * (0.55 + ((line * 37) % 40) / 100);
    roundRect(ctx, x, y + line * lineHeight, lineWidth, lineHeight * 0.42, lineHeight * 0.2, color);
  }
}

// iPhone 15 Pro portrait screenshot (1179×2556): a light settings-style list.
const iphonePortrait = png(1179, 2556, (ctx, width, height) => {
  ctx.fillStyle = "#f2f2f7";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#111";
  ctx.font = "600 52px -apple-system, sans-serif";
  ctx.fillText("9:41", 120, 110);
  roundRect(ctx, width / 2 - 190, 40, 380, 110, 55, "#000");
  ctx.font = "700 96px -apple-system, sans-serif";
  ctx.fillText("Threads", 60, 380);
  roundRect(ctx, 60, 440, width - 120, 110, 28, "#e3e3e8");
  for (let group = 0; group < 3; group += 1) {
    const top = 640 + group * 620;
    roundRect(ctx, 60, top, width - 120, 540, 36, "#fff");
    for (let row = 0; row < 4; row += 1) {
      const rowTop = top + 30 + row * 128;
      roundRect(ctx, 100, rowTop + 14, 84, 84, 20, ["#ff8a1f", "#34c759", "#0a84ff", "#af52de"][row]!);
      textLines(ctx, 220, rowTop + 26, width - 420, 2, 54, row === 0 ? "#1c1c1e" : "#8e8e93");
    }
  }
  roundRect(ctx, width / 2 - 200, height - 40, 400, 14, 7, "#111");
});

// macOS window screenshot at Retina scale (2880×1800, 16:10).
function macWindow(accent: string): Draw {
  return (ctx, width, height) => {
    ctx.fillStyle = "#1e1f22";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#2b2d31";
    ctx.fillRect(0, 0, width, 104);
    for (const [index, color] of ["#ff5f57", "#febc2e", "#28c840"].entries()) {
      ctx.beginPath();
      ctx.arc(52 + index * 52, 52, 18, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
    ctx.fillStyle = "#26282c";
    ctx.fillRect(0, 104, width * 0.24, height - 104);
    for (let row = 0; row < 14; row += 1) {
      roundRect(ctx, 40, 160 + row * 100, width * 0.24 - 80, 64, 14, row === 2 ? accent : "#32353a");
    }
    textLines(ctx, width * 0.28, 200, width * 0.6, 18, 80, "#9aa0a6");
    roundRect(ctx, width * 0.28, height - 260, width * 0.68, 180, 24, "#32353a");
  };
}

const macScreenshot = png(2880, 1800, macWindow("#ff8a1f"));
const macScreenshotBlue = png(2880, 1800, macWindow("#0a84ff"));

// 16:9 browser capture with a light page.
const browser169 = png(1920, 1080, (ctx, width, height) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#e9e9ed";
  ctx.fillRect(0, 0, width, 88);
  roundRect(ctx, 240, 22, width - 480, 44, 22, "#fff");
  roundRect(ctx, 160, 180, width * 0.45, 72, 12, "#111827");
  textLines(ctx, 160, 300, width * 0.5, 9, 56, "#9ca3af");
  roundRect(ctx, width * 0.62, 180, width * 0.3, height - 300, 24, "#ff8a1f");
});

// Portrait tablet/web capture (3:4), and a square chart.
const portraitDoc = png(1200, 1600, (ctx, width, height) => {
  ctx.fillStyle = "#fbfaf7";
  ctx.fillRect(0, 0, width, height);
  roundRect(ctx, 80, 90, width * 0.6, 70, 10, "#1f2937");
  textLines(ctx, 80, 220, width - 160, 22, 56, "#a3a3a3");
  roundRect(ctx, 80, height - 320, width - 160, 220, 18, "#0a84ff");
});

const squareChart = png(1200, 1200, (ctx, width, height) => {
  ctx.fillStyle = "#141518";
  ctx.fillRect(0, 0, width, height);
  for (let bar = 0; bar < 8; bar += 1) {
    const barHeight = height * (0.2 + ((bar * 29) % 60) / 100);
    roundRect(ctx, 110 + bar * 128, height - 120 - barHeight, 84, barHeight, 10, bar === 5 ? "#ff8a1f" : "#3a3f47");
  }
});

// Terminal strip, a bit wider than 2:1.
const terminalWide = png(2400, 1000, (ctx, width, height) => {
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, width, height);
  for (let line = 0; line < 12; line += 1) {
    roundRect(ctx, 60, 60 + line * 74, 40, 30, 6, "#34c759");
    textLines(ctx, 130, 60 + line * 74, width * 0.7, 1, 74, "#8b949e");
  }
});

// Full-page capture: much taller than wide.
const ultraTall = png(1200, 9000, (ctx, width, height) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  roundRect(ctx, 0, 0, width, 160, 0, "#111827");
  roundRect(ctx, 80, 240, width * 0.7, 90, 12, "#111827");
  for (let section = 0; section < 18; section += 1) {
    const top = 420 + section * 470;
    roundRect(ctx, 80, top, width - 160, 260, 20, section % 3 === 0 ? "#ff8a1f" : "#e5e7eb");
    textLines(ctx, 80, top + 300, width - 160, 3, 50, "#9ca3af");
  }
});

// A timeline ruler: far wider than tall.
const ultraWide = png(4000, 120, (ctx, width, height) => {
  ctx.fillStyle = "#16181c";
  ctx.fillRect(0, 0, width, height);
  for (let tick = 0; tick < 80; tick += 1) {
    roundRect(ctx, 20 + tick * 50, 20, 30, height - 40, 6, tick % 9 === 0 ? "#ff8a1f" : "#3a3f47");
  }
});

// App icon with real alpha corners, and a transparent logo/diagram.
function appIcon(size: number): string {
  return png(size, size, (ctx, width) => {
    roundRect(ctx, width * 0.06, width * 0.06, width * 0.88, width * 0.88, width * 0.2, "#ff8a1f");
    ctx.beginPath();
    ctx.arc(width / 2, width / 2, width * 0.22, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
  });
}

const iconLarge = appIcon(256);
const iconSmall = appIcon(32);
const transparentLogo = png(900, 600, (ctx, width, height) => {
  ctx.lineWidth = 28;
  ctx.strokeStyle = "#0a84ff";
  ctx.beginPath();
  ctx.arc(width * 0.35, height / 2, 180, 0, Math.PI * 2);
  ctx.stroke();
  roundRect(ctx, width * 0.55, height * 0.25, 260, 300, 36, "#ff8a1f");
});
const opaqueLogo = png(900, 600, (ctx, width, height) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.lineWidth = 28;
  ctx.strokeStyle = "#0a84ff";
  ctx.beginPath();
  ctx.arc(width * 0.35, height / 2, 180, 0, Math.PI * 2);
  ctx.stroke();
  roundRect(ctx, width * 0.55, height * 0.25, 260, 300, 36, "#ff8a1f");
});

export const transcriptImageSources = {
  iphonePortrait,
  macScreenshot,
  macScreenshotBlue,
  browser169,
  portraitDoc,
  squareChart,
  terminalWide,
  ultraTall,
  ultraWide,
  iconLarge,
  iconSmall,
  transparentLogo,
  opaqueLogo,
};

function image(url: string, alt: string): AppServerThreadImagePart {
  return { type: "image", url, alt };
}

const turn = { id: "images-turn", status: "completed", startedAt: 100, completedAt: 10_000 } as const;
const createdAt = Date.parse("2026-11-30T15:04:00Z");

const handoffOrigin: AppServerThreadMessageOrigin = {
  kind: "agent",
  sourceThread: {
    backend: "codex",
    threadId: "01a22dc4-0000-7000-8000-000000000001",
    title: "Polish the iOS thread list",
  },
};

const telegramOrigin: AppServerThreadMessageOrigin = {
  kind: "messaging",
  messaging: {
    platform: "telegram",
    surface: { kind: "dm", id: "dm-1" },
    actor: { platformUserId: "operator", displayName: "Operator" },
  },
};

type DeliveryPart = { type: "text"; text: string } | AppServerThreadImagePart;
const deliveryMembers: Array<{ origin: AppServerThreadMessageOrigin; parts: DeliveryPart[] }> = [
  { origin: handoffOrigin, parts: [{ type: "text", text: "Here is the list on device." }, image(iphonePortrait, "Delivery phone")] },
  { origin: { kind: "automation" }, parts: [{ type: "text", text: "Nightly visual check finished." }] },
];
const deliveredAt = createdAt + 30_000;
const deliveryParts = [
  { type: "text" as const, text: combinedDeliveryPreamble(deliveryMembers.length) },
  ...deliveryMembers.flatMap((member, index) => [
    {
      type: "text" as const,
      text: combinedDeliverySenderLine(index, deliveryMembers.length, member.origin, deliveredAt),
    },
    ...member.parts,
  ]),
];

const entries: AppServerThreadEntry[] = [
  {
    type: "message", id: "user-desktop", role: "user", createdAt,
    text: "The sidebar looks off in this capture.",
    parts: [{ type: "text", text: "The sidebar looks off in this capture." }, image(macScreenshot, "User macOS screenshot")],
  },
  {
    type: "message", id: "assistant-desktop", role: "assistant", phase: "final", turn,
    text: "Here is the fixed layout next to the browser view.",
    parts: [{ type: "text", text: "Here is the fixed layout next to the browser view." }, image(browser169, "Assistant 16:9 capture")],
  },
  {
    type: "message", id: "handoff-iphone", role: "user", createdAt, origin: handoffOrigin,
    text: "Handoff: the iOS thread list clips its last row. Screenshot from the device attached.",
    parts: [
      { type: "text", text: "Handoff: the iOS thread list clips its last row. Screenshot from the device attached." },
      image(iphonePortrait, "Handoff iPhone portrait"),
    ],
  },
  {
    type: "message", id: "telegram-iphone", role: "user", createdAt, origin: telegramOrigin,
    text: "From my phone",
    parts: [{ type: "text", text: "From my phone" }, image(iphonePortrait, "Telegram iPhone portrait")],
  },
  {
    type: "message", id: "user-image-only", role: "user", createdAt,
    text: "",
    parts: [image(iphonePortrait, "Image-only iPhone portrait")],
  },
  {
    type: "message", id: "user-grid-2", role: "user", createdAt,
    text: "Before and after",
    parts: [{ type: "text", text: "Before and after" }, image(macScreenshot, "Grid2 A"), image(macScreenshotBlue, "Grid2 B")],
  },
  {
    type: "message", id: "user-grid-3", role: "user", createdAt,
    text: "Three states",
    parts: [{ type: "text", text: "Three states" }, image(iphonePortrait, "Grid3 A"), image(macScreenshot, "Grid3 B"), image(squareChart, "Grid3 C")],
  },
  {
    type: "message", id: "assistant-grid-4", role: "assistant", phase: "final", turn,
    text: "Four variants of the chart:",
    parts: [
      { type: "text", text: "Four variants of the chart:" },
      image(squareChart, "Grid4 A"), image(browser169, "Grid4 B"), image(portraitDoc, "Grid4 C"), image(macScreenshotBlue, "Grid4 D"),
    ],
  },
  {
    type: "message", id: "user-grid-5", role: "user", createdAt,
    text: "All five screens",
    parts: [
      { type: "text", text: "All five screens" },
      image(macScreenshot, "Grid5 A"), image(iphonePortrait, "Grid5 B"), image(browser169, "Grid5 C"),
      image(portraitDoc, "Grid5 D"), image(squareChart, "Grid5 E"),
    ],
  },
  {
    type: "message", id: "delivery", role: "user", createdAt: deliveredAt,
    text: deliveryParts.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
    parts: deliveryParts,
    origin: {
      kind: "agent",
      deliveredMessages: deliveryMembers.map((member) => ({
        origin: member.origin,
        receivedAt: deliveredAt,
        inputItemCount: member.parts.length,
      })),
    },
  },
  {
    type: "activity", id: "tool-screenshot", turn, status: "completed", summary: "Captured the window",
    details: [{
      kind: "read", id: "tool-read", label: "Screenshot",
      images: [image(macScreenshotBlue, "Tool screenshot")],
    }],
  },
  {
    type: "message", id: "assistant-icons", role: "assistant", phase: "final", turn,
    text: "The app icon at both sizes:",
    parts: [{ type: "text", text: "The app icon at both sizes:" }, image(iconLarge, "Icon 256"), { type: "text", text: "and the menu-bar size:" }, image(iconSmall, "Icon 32")],
  },
  {
    type: "message", id: "assistant-alpha", role: "assistant", phase: "final", turn,
    text: "Transparent export:",
    parts: [{ type: "text", text: "Transparent export:" }, image(transparentLogo, "Transparent PNG"), { type: "text", text: "Opaque export:" }, image(opaqueLogo, "Opaque PNG")],
  },
  {
    type: "message", id: "assistant-extremes", role: "assistant", phase: "final", turn,
    text: "Full-page capture and the timeline ruler:",
    parts: [
      { type: "text", text: "Full-page capture and the timeline ruler:" },
      image(ultraTall, "Ultra tall page"),
      { type: "text", text: "Ruler:" },
      image(ultraWide, "Ultra wide ruler"),
      { type: "text", text: "Terminal:" },
      image(terminalWide, "Terminal wide"),
    ],
  },
];

const root = createRoot(document.getElementById("root")!);

function render(list: AppServerThreadEntry[], width: number, height: number) {
  flushSync(() => root.render(
    <>
      <section className="transcript-panel" style={{ display: "flex", width, height }}>
        <TranscriptList
          entries={list}
          loading={false}
          loadingMore={false}
          pendingStatusText=""
          prependAnchorId={list[0]?.id ?? "start"}
          threadId="codex:images"
          parentThreadBackend="codex"
          onOpenImage={(opened) => {
            const gallery = collectThreadImageGallery(list);
            const index = Math.max(0, gallery.findIndex((candidate) => candidate.url === opened.url));
            openImageGallery({
              items: gallery.map((item) => ({ src: item.url, alt: item.alt ?? "Transcript image" })),
              index,
            });
          }}
          onLoadOlder={async () => undefined}
        />
      </section>
      <ImageGalleryLayer />
    </>,
  ));
}

const transcriptImages = {
  entries,
  sources: transcriptImageSources,
  render(options: { ids?: string[]; width?: number; height?: number } = {}) {
    const list = options.ids
      ? entries.filter((entry) => options.ids!.includes(entry.id))
      : entries;
    render(list, options.width ?? 860, options.height ?? 5600);
  },
  renderEntries(list: AppServerThreadEntry[], options: { width?: number; height?: number } = {}) {
    render(list, options.width ?? 860, options.height ?? 2000);
  },
  setTheme(theme: "dark" | "light") {
    if (theme === "light") document.documentElement.setAttribute("data-theme", "light");
    else document.documentElement.removeAttribute("data-theme");
  },
};

Object.assign(window, { transcriptImages });
declare global {
  interface Window {
    transcriptImages: typeof transcriptImages;
  }
}
