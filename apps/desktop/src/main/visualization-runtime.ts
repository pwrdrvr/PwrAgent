import { createHash } from "node:crypto";

// The only external dependency supported by the inline viewer. Neither the
// destination nor a query string comes from the model. Never forward a path,
// cookies or page data. A failed download is retryable, a success is shared.
export const PLOT_MODULE = "https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/plot.js";
const PLOT_SHA256 = "0e18471ff907f74f47f6be94a0d31a3b38696ee9ee0ae83fb75c87970ac28058";
const PLOT_BYTES = 593089;
let plot: Promise<string> | undefined;

async function loadPlot(): Promise<string> {
  const response = await fetch(PLOT_MODULE, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw new Error("Plot unavailable");
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(PLOT_BYTES);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== PLOT_BYTES || createHash("sha256").update(bytes).digest("hex") !== PLOT_SHA256) {
    throw new Error("Unexpected Plot module");
  }
  return `data:text/javascript;base64,${bytes.toString("base64")}`;
}

export async function withVisualizationRuntime(content: string): Promise<string> {
  if (!content.includes(PLOT_MODULE)) return content;
  plot ??= loadPlot().catch((error: unknown) => {
    plot = undefined;
    throw error;
  });
  const imports = { [PLOT_MODULE]: await plot };
  return `<script type="importmap">${JSON.stringify({ imports })}</script>${content}`;
}
