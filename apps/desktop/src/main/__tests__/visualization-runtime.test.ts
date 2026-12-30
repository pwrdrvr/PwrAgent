import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isThreadVisualizationOutput } from "../visualization-outputs";
import { PLOT_MODULE, withVisualizationRuntime } from "../visualization-runtime";

afterEach(() => vi.unstubAllGlobals());

describe("visualization outputs", () => {
  it("recognizes only the corresponding backend and thread’s own HTML folder", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "visual-home-")));
    try {
      const options = { homeDir: home, codexHome: home, agentSessionId: "other-session" };
      const codex = join(home, "visualizations", "2026", "12", "29", "one");
      const brain = join(home, ".gemini", "antigravity-cli", "brain");
      for (const backend of ["codex", "claude", "acp:antigravity", "acp:grok"] as const) {
        const thread = { backend, threadId: "one" };
        for (const [dir, owner] of [[codex, "codex"], [join(brain, "one"), "acp:antigravity"],
          [join(brain, "other-session"), "acp:antigravity"], [join(brain, "two"), undefined],
          [join(codex, "..", "two"), undefined], [join(codex, "nested"), undefined],
          [join(home, "one"), undefined]] as const) {
          expect(await isThreadVisualizationOutput(join(dir, "a.html"), thread, options)).toBe(backend === owner);
          expect(await isThreadVisualizationOutput(join(dir, "a.txt"), thread, options)).toBe(false);
        }
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("uses one fixed Plot request, rejects altered bytes and lets a later read retry", async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array(593089)));
    vi.stubGlobal("fetch", fetch);
    const plain = '<script src="https://other.test/plot.js"></script>';
    expect(await withVisualizationRuntime(plain)).toBe(plain);
    expect(fetch).not.toHaveBeenCalled();
    const chart = `<script type="module">import * as Plot from "${PLOT_MODULE}"</script>`;
    await expect(Promise.all([withVisualizationRuntime(chart), withVisualizationRuntime(chart)]))
      .rejects.toThrow("Unexpected Plot module");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(PLOT_MODULE, expect.objectContaining({ credentials: "omit", redirect: "error" }));
    await expect(withVisualizationRuntime(chart)).rejects.toThrow("Unexpected Plot module");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
