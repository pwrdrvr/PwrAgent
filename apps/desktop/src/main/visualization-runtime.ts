import { createHash } from "node:crypto";

// The only external dependency supported by the inline viewer. Neither the
// destination nor a query string comes from the model. Never forward a path,
// cookies or page data. A failed download is retryable, a success is shared.
export const PLOT_MODULE = "https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/plot.js";
const PLOT_SHA256 = "0e18471ff907f74f47f6be94a0d31a3b38696ee9ee0ae83fb75c87970ac28058";
const PLOT_BYTES = 593089;

async function loadPlot(size: number, sha256: string, fetchModule: typeof fetch): Promise<string> {
  const response = await fetchModule(PLOT_MODULE, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw new Error("Plot unavailable");
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(size);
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
  if (offset !== size || createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Unexpected Plot module");
  }
  return `data:text/javascript;base64,${bytes.toString("base64")}`;
}

export function createVisualizationRuntime(size: number, sha256: string, fetchModule?: typeof fetch) {
  let plot: Promise<string> | undefined;
  return async (content: string): Promise<string> => {
    if (!content.includes(PLOT_MODULE)) return content;
    plot ??= loadPlot(size, sha256, fetchModule ?? fetch).catch((error: unknown) => {
      plot = undefined;
      throw error;
    });
    const imports = { [PLOT_MODULE]: await plot };
    return `<script type="importmap">${JSON.stringify({ imports })}</script>${content}`;
  };
}

export const withVisualizationRuntime = createVisualizationRuntime(PLOT_BYTES, PLOT_SHA256);
