import { mkdtemp, mkdir, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { deleteThreadAssets, threadAssetRoot, withAssetDirectory } from "../app-server/thread-assets";
import { captureVisualizations, completedVisualization, readVisualizationSnapshot } from "../visualization-snapshots";

const owner = { backend: "codex", threadId: "one" } as const;
let root: string;
let project: string;
const resolve = vi.fn(async () => ({
  id: owner.threadId, source: owner.backend, projectKey: project, linkedDirectories: [],
} as unknown as AppServerThreadSummary));
const line = (path: string) => "::visualize" + JSON.stringify({ path });
const key = (path: string, id = "one") => ({ path, visualizationMessageId: id, visualizationTurnId: "turn" });
const save = (text: string, messageId = "one") =>
  captureVisualizations({ owner, turnId: "turn", text, messageId }, resolve, { codexHome: root });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "vis-snapshot-")));
  project = join(root, "project");
  await mkdir(project);
  vi.stubEnv("PWRAGENT_HOME", join(root, "profile"));
  resolve.mockClear();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("captures only completed assistant messages, across all providers", () => {
  for (const backend of ["codex", "claude", "acp:grok", "acp:antigravity"] as const) {
    for (const method of ["item/started", "item/completed"] as const) {
      for (const type of ["userMessage", "agentMessage", "commandExecution"]) {
        const item = { type, id: "reply", text: line("/example.html") };
        const result = completedVisualization({ backend, notification: {
          method, params: { threadId: "thread", turnId: "turn", item },
        } });
        expect(Boolean(result)).toBe(method === "item/completed" && type === "agentMessage");
      }
    }
  }
});

it("checks permissions at capture and on each read, with no cross-owner or cross-message lookup", async () => {
  const path = join(root, "visualizations", "2026", "12", "29", owner.threadId, "file.html");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "codex");
  await save("\x60\x60\x60\n" + line(path) + "\n\x60\x60\x60");
  expect(resolve).not.toHaveBeenCalled();
  await save("\ue200visualize\ue202" + JSON.stringify({ path }) + "\ue201");
  await rm(path);
  for (const threadId of ["one", "two"]) {
    for (const backend of ["codex", "claude"] as const) {
      for (const id of ["one", "two"]) {
        for (const remote of [undefined, { filePullOutsideThreadDirectories: false }, { filePullOutsideThreadDirectories: true }]) {
          const bytes = await readVisualizationSnapshot({ backend, threadId }, key(path, id), remote);
          const allowed = backend === "codex" && threadId === "one" && id === "one"
            && (!remote || remote.filePullOutsideThreadDirectories);
          expect(bytes?.toString()).toBe(allowed ? "codex" : undefined);
        }
      }
    }
  }
});

it("does not retain an escaped, non-HTML or oversized source", async () => {
  const outside = join(root, "other.html");
  const alias = join(project, "alias.html");
  const large = join(project, "oversized.html");
  await writeFile(large, Buffer.alloc(1048577, "x"));
  await writeFile(outside, "other");
  if (process.platform !== "win32") await symlink(outside, alias);
  await save([outside, alias, large, join(project, "data.txt")].map(line).join("\n"));
  await expect(readdir(threadAssetRoot(owner))).rejects.toMatchObject({ code: "ENOENT" });
});

it("bounds capture work and disk even across replays, then removes it with the thread", async () => {
  const dir = join(threadAssetRoot(owner), "visualizations-v1");
  const paths = Array.from({ length: 16 }, (_, i) => join(project, i + ".html"));
  await Promise.all(paths.map((path) => writeFile(path, "1234")));
  for (const n of [4, 8, 16]) {
    await save(paths.slice(0, n).map(line).join("\n"), String(n));
    expect((await readdir(dir)).length).toBe(resolve.mock.calls.length * 4);
  }
  const text = paths.map(line).join("\n");
  for (let i = 0; i < 6; i++) await save(text, "reply-" + i);
  const files = await readdir(dir);
  expect(files).toHaveLength(32);
  const sizes = await Promise.all(files.map(async (file) => (await stat(join(dir, file))).size));
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(32 * (97 + 4));
  expect(await readVisualizationSnapshot(owner, key(paths[0]!, "4"))).toBeUndefined();
  expect((await readVisualizationSnapshot(owner, key(paths[0]!, "reply-5")))?.toString()).toBe("1234");
  await writeFile(paths[0]!, "overwritten");
  await save(line(paths[0]!), "4");
  expect(await readVisualizationSnapshot(owner, key(paths[0]!, "4"))).toBeUndefined();
  expect((await readdir(dir)).sort()).toEqual(files.sort());
  const history = (await readdir(threadAssetRoot(owner))).filter((name) => name.includes(".retired-"));
  const metadata = await Promise.all(history.map(async (name) => (await stat(join(threadAssetRoot(owner), name))).size));
  expect(metadata.reduce((sum, size) => sum + size, 0)).toBe(4 * 32); // Four evictions, no extra write on replay.
  await deleteThreadAssets(owner);
  expect(await readVisualizationSnapshot(owner, key(paths[0]!, "reply-5"))).toBeUndefined();
});

it("orders deletion behind an in-flight capture, even when thread resolution suspends", async () => {
  const path = join(project, "chart.html");
  await writeFile(path, "original");
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const capture = captureVisualizations({ owner, messageId: "one", text: line(path) }, async () => {
    started.resolve();
    await held.promise;
    return resolve();
  }, {});
  await started.promise;
  const deletion = deleteThreadAssets(owner);
  held.resolve();
  await Promise.all([capture, deletion]);
  await expect(readdir(threadAssetRoot(owner))).rejects.toMatchObject({ code: "ENOENT" });
});

it("releases message delivery on timeout without later freezing the wrong version", async () => {
  const path = join(project, "slow.html");
  await writeFile(path, "new");
  const held = Promise.withResolvers<void>();
  vi.useFakeTimers();
  try {
    const capture = captureVisualizations({ owner, messageId: "one", text: line(path) }, async () => {
      await held.promise;
      return resolve();
    }, {});
    await vi.advanceTimersByTimeAsync(2000);
    await capture;
    const queued = vi.fn(async () => undefined);
    const next = withAssetDirectory(threadAssetRoot(owner), queued);
    await vi.advanceTimersByTimeAsync(0);
    expect(queued).toHaveBeenCalledOnce();
    await next;
    await deleteThreadAssets(owner);
    held.resolve();
    await save(line(path), "two");
    expect(await readVisualizationSnapshot(owner, key(path))).toBeUndefined();
    expect((await readVisualizationSnapshot(owner, key(path, "two")))?.toString()).toBe("new");
  } finally {
    held.resolve();
    vi.useRealTimers();
  }
});

it("saves only the first four displayed chart references even when paths repeat", async () => {
  const shown = join(project, "shared.html");
  const hidden = join(project, "hidden.html");
  await writeFile(shown, "shown");
  await writeFile(hidden, "hidden");
  await save([shown, shown, shown, shown, hidden].map(line).join("\n"));
  expect((await readVisualizationSnapshot(owner, key(shown)))?.toString()).toBe("shown");
  expect(await readVisualizationSnapshot(owner, key(hidden))).toBeUndefined();
});
