import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

type IconTone = "dark" | "light" | "mixed" | "opaque";

const iconToneCache = new Map<string, IconTone>();
const themeSubscribers = new Set<() => void>();
let sharedThemeObserver: MutationObserver | undefined;

function subscribeDocumentDarkTheme(callback: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => undefined;
  }
  themeSubscribers.add(callback);
  if (!sharedThemeObserver) {
    sharedThemeObserver = new MutationObserver(() => {
      for (const listener of themeSubscribers) listener();
    });
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
  return () => {
    themeSubscribers.delete(callback);
    if (themeSubscribers.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect();
      sharedThemeObserver = undefined;
    }
  };
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function isDocumentDarkTheme(): boolean {
  if (typeof document === "undefined") return true;
  const theme = document.documentElement.dataset.theme;
  if (theme === "light") return false;
  if (theme === "dark") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return !window.matchMedia("(prefers-color-scheme: light)").matches;
  }
  return true;
}

/**
 * Inspect an already-decoded icon image once per data URL on a 32x32 canvas so
 * a monochrome dark glyph on dark mode (or light glyph on light mode) sits on
 * an inverted plate, and a full-bleed square icon fills the badge.
 */
function measureIconTone(dataUrl: string, img: HTMLImageElement): IconTone {
  const cached = iconToneCache.get(dataUrl);
  if (cached) return cached;
  try {
    if (typeof document === "undefined") return "mixed";
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d");
    if (!context) return "mixed";
    context.clearRect(0, 0, 32, 32);
    context.drawImage(img, 0, 0, 32, 32);
    const { data } = context.getImageData(0, 0, 32, 32);
    const pixelCount = 32 * 32;
    let opaquePixels = 0;
    let alphaWeight = 0;
    let luminanceSum = 0;
    for (let index = 0; index < data.length; index += 4) {
      const alpha = data[index + 3]! / 255;
      if (alpha >= 0.95) opaquePixels += 1;
      if (alpha > 0.05) {
        const r = data[index]! / 255;
        const g = data[index + 1]! / 255;
        const b = data[index + 2]! / 255;
        const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        luminanceSum += luminance * alpha;
        alphaWeight += alpha;
      }
    }
    let tone: IconTone = "mixed";
    if (opaquePixels / pixelCount >= 0.9) {
      tone = "opaque";
    } else if (alphaWeight > 0) {
      const mean = luminanceSum / alphaWeight;
      if (mean < 0.2) tone = "dark";
      else if (mean > 0.8) tone = "light";
    }
    if (iconToneCache.size >= 256) {
      const oldest = iconToneCache.keys().next().value;
      if (oldest !== undefined) iconToneCache.delete(oldest);
    }
    iconToneCache.set(dataUrl, tone);
    return tone;
  } catch {
    return "mixed";
  }
}

function monogramChar(displayName: string): string | undefined {
  const match = /[A-Za-z0-9]/.exec(displayName);
  return match ? match[0].toUpperCase() : undefined;
}

function McpPlugGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="16" viewBox="0 0 16 16" width="16">
      <path
        d="M5.5 2.5v3M10.5 2.5v3M4 5.5h8v2a4 4 0 0 1-8 0v-2ZM8 11.5v2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function McpServerIconBadge(props: {
  displayName: string;
  /** Safe `data:image/...` URL fetched by main process. */
  iconDataUrl?: string;
  /** Vendored brand mark for built-in connections (GitHub, Sandboxer, PwrSuite). */
  builtinIcon?: ReactNode;
  size?: "sm" | "lg" | "xl";
  /** Render the connection's health dot on the badge's bottom-right corner. */
  showPip?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string>();
  const [tone, setTone] = useState<IconTone>(() =>
    props.iconDataUrl ? (iconToneCache.get(props.iconDataUrl) ?? "mixed") : "mixed",
  );
  const validDataUrl = props.iconDataUrl && failedSrc !== props.iconDataUrl
    ? props.iconDataUrl
    : undefined;
  // Share a single document theme observer across all icon badges, and only
  // subscribe when this badge actually renders an image that needs tone plating.
  const isDark = useSyncExternalStore(
    validDataUrl ? subscribeDocumentDarkTheme : noopSubscribe,
    isDocumentDarkTheme,
    () => true,
  );

  useEffect(() => {
    if (!props.iconDataUrl) {
      setTone("mixed");
      return;
    }
    setTone(iconToneCache.get(props.iconDataUrl) ?? "mixed");
  }, [props.iconDataUrl]);

  const inverse = Boolean(validDataUrl) && (
    (tone === "dark" && isDark) || (tone === "light" && !isDark)
  );
  const opaque = Boolean(validDataUrl) && tone === "opaque";
  const sizeClass = props.size === "lg"
    ? " settings-mcp-icon--lg"
    : props.size === "xl"
      ? " settings-mcp-icon--xl"
      : "";
  const plateClass = opaque
    ? " settings-mcp-icon--opaque"
    : inverse
      ? " settings-mcp-icon--inverse"
      : "";
  const monogram = monogramChar(props.displayName);

  return (
    <span
      aria-hidden="true"
      className={`settings-mcp-icon${sizeClass}${plateClass}`}
    >
      {props.builtinIcon ? (
        props.builtinIcon
      ) : validDataUrl ? (
        <img
          alt=""
          src={validDataUrl}
          onError={() => setFailedSrc(validDataUrl)}
          onLoad={(event) => {
            const detected = measureIconTone(validDataUrl, event.currentTarget);
            setTone(detected);
          }}
        />
      ) : monogram ? (
        <span className="settings-mcp-icon__mono">{monogram}</span>
      ) : (
        <McpPlugGlyph />
      )}
      {props.showPip ? <span className="settings-mcp-icon__pip" /> : null}
    </span>
  );
}
