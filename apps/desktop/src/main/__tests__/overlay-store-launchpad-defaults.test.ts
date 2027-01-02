import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyNavigationLaunchpadProviderSettingsPatch,
  launchpadStorageKey,
  type NavigationLaunchpadDraft,
} from "@pwragent/shared/contracts/navigation";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import {
  createTempStateDb,
  openInMemoryStateDb,
  removeTempStateDbDir,
} from "./sqlite-test-utils";

let stateDb: StateDb;
let store: SqliteOverlayStore;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new SqliteOverlayStore(stateDb);
});

afterEach(() => {
  stateDb.close();
});

function listDefaultKeys(): string[] {
  return (
    stateDb.raw
      .prepare("SELECT key FROM launchpad_defaults ORDER BY key")
      .all() as { key: string }[]
  ).map((row) => row.key);
}

function readDefaultValue(key: string): unknown {
  const row = stateDb.raw
    .prepare("SELECT value FROM launchpad_defaults WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : undefined;
}

describe("SqliteOverlayStore - launchpad defaults", () => {
  it("applies viewer profile changes only to drafts the viewer owns", async () => {
    const local: NavigationLaunchpadDraft = {
      directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "Repo",
      backend: "codex", model: "local-old", reasoningEffort: "low", executionMode: "default",
      prompt: "unsent", workMode: "local", createdAt: 1, updatedAt: 1,
    };
    const owner = { scope: "remote", instanceId: "peer" } as const;
    const remote = { ...local, directoryKey: launchpadStorageKey(local.directoryKey, owner),
      model: "owner-only", settingsTouchedAt: 2,
      pendingModelPreference: { provider: "codex", model: "owner-only", reasoningEffort: "low" } };
    const child = { ...remote, directoryKey: "subthread:peer-parent", federationTarget: owner };
    for (const draft of [local, remote, child]) await store.upsertDirectoryLaunchpad(draft);
    const read = (draft: NavigationLaunchpadDraft) => store.getDirectoryLaunchpad({ directoryKey: draft.directoryKey });
    const peerBefore = await Promise.all([read(remote), read(child)]);

    expect(store.applyProviderModelDefaults({}, {
      codex: { model: "local-new", reasoningEffortsByModel: { "local-new": "high" }, executionMode: "full-access" },
    })).toBe(1);
    expect(await read(local)).toMatchObject({ model: "local-new", reasoningEffort: "high", executionMode: "full-access" });
    expect(await Promise.all([read(remote), read(child)])).toEqual(peerBefore);
  });

  it("persists endpoint defaults without replacing another Codex provider's draft", async () => {
    const base: NavigationLaunchpadDraft = {
      directoryKey: "directory:/mathos", directoryKind: "directory", directoryLabel: "MathOS",
      backend: "codex", model: "@mathos/one", reasoningEffort: "low", executionMode: "default",
      prompt: "unsent", workMode: "local", createdAt: 1, updatedAt: 1,
    };
    await store.upsertDirectoryLaunchpad(base);
    await store.upsertDirectoryLaunchpad({ ...base, directoryKey: "directory:/openai", model: "gpt-old", executionMode: "auto" });
    await store.setLaunchpadDefaults(base);
    const openAI = { model: "gpt-new", reasoningEffortsByModel: { "gpt-new": "high" }, executionMode: "full-access" as const };
    store.applyProviderModelDefaults({}, { codex: openAI });
    const reopened = new SqliteOverlayStore(stateDb);
    expect(await reopened.getDirectoryLaunchpad({ directoryKey: base.directoryKey })).toMatchObject({
      backend: "codex", model: "@mathos/one", reasoningEffort: "low", executionMode: "default", prompt: "unsent",
    });
    expect(await reopened.getLaunchpadDefaults()).toMatchObject({ model: "@mathos/one", executionMode: "default" });
    expect(await reopened.getDirectoryLaunchpad({ directoryKey: "directory:/openai" })).toMatchObject({ model: "gpt-new", executionMode: "full-access" });
    const mathos = { model: "@mathos/two", reasoningEffortsByModel: { "@mathos/two": "high" }, executionMode: "auto" as const };
    reopened.applyProviderModelDefaults({
      codex: openAI,
      "codex-provider:mathos": { reasoningEffortsByModel: {}, executionMode: "default" },
    }, { codex: openAI, "codex-provider:mathos": mathos });
    expect(await reopened.getDirectoryLaunchpad({ directoryKey: base.directoryKey })).toMatchObject({
      model: "@mathos/two", reasoningEffort: "high", executionMode: "auto", prompt: "unsent",
    });
    expect(await reopened.getDirectoryLaunchpad({ directoryKey: "directory:/openai" })).toMatchObject({ model: "gpt-new", executionMode: "full-access" });
  });

  it("replaces directory and learned model choices, including an inactive provider", async () => {
    const codex = { model: "gpt-6-sol", reasoningEffortsByModel: { "gpt-6-sol": "high" } };
    const next = { model: "gpt-6.1-sol", reasoningEffortsByModel: { "gpt-6.1-sol": "low" } };
    await store.setLaunchpadDefaults({ backend: "codex", model: codex.model, reasoningEffort: "high", fastMode: true });
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/repo",
      directoryKind: "directory",
      directoryLabel: "Repo",
      backend: "codex",
      executionMode: "full-access",
      workMode: "worktree",
      prompt: "unsent prompt",
      editorDocument: { type: "doc", content: [] },
      imageAttachments: [{ id: "image", name: "fixture.png", size: 10, type: "image/png", url: "data:image/png;base64,AA==" }],
      fileAttachments: [{ id: "file", label: "fixture.txt", path: "/fixture.txt" }],
      mcpConnectionIds: ["fixture-connection"],
      model: codex.model,
      reasoningEffort: "high",
      fastMode: true,
      codexEnvironmentId: "environment",
      createdAt: 1,
      updatedAt: 1,
    };
    await store.upsertDirectoryLaunchpad(launchpad);
    await store.upsertDirectoryLaunchpad(applyNavigationLaunchpadProviderSettingsPatch(
      { ...launchpad, directoryKey: "directory:/inactive" },
      { backend: "acp:kimi", model: "kimi-k3", reasoningEffort: "high" },
    ));
    await store.upsertDirectoryLaunchpad({ ...launchpad, directoryKey: "directory:/other", backend: "acp:grok", model: "grok-4" });
    await store.setThreadModelSettings({ backend: "codex", threadId: "existing", model: codex.model, reasoningEffort: "high" });

    expect(store.applyProviderModelDefaults({ codex }, { codex: next })).toBe(2);
    expect(await store.getLaunchpadDefaults()).toMatchObject({ model: next.model, reasoningEffort: "low", fastMode: true });
    const updated = await store.getDirectoryLaunchpad({ directoryKey: launchpad.directoryKey });
    expect(updated).toMatchObject({ ...launchpad, model: next.model, reasoningEffort: "low", updatedAt: expect.any(Number) });
    const inactive = await store.getDirectoryLaunchpad({ directoryKey: "directory:/inactive" });
    expect(inactive).toMatchObject({ backend: "acp:kimi", model: "kimi-k3", reasoningEffort: "high" });
    const switched = applyNavigationLaunchpadProviderSettingsPatch(inactive!, { backend: "codex" });
    expect(switched).toMatchObject({ model: next.model, reasoningEffort: "low", fastMode: true, codexEnvironmentId: "environment" });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/other" })).toMatchObject({ model: "grok-4", updatedAt: 1 });
    expect(await store.getThreadOverlayState({ backend: "codex", threadId: "existing" })).toMatchObject({ model: codex.model, reasoningEffort: "high" });
  });

  it("replaces remembered reasoning and clears saved choices when the default is reset", async () => {
    const before = { model: "gpt-6.1-sol", reasoningEffortsByModel: { "gpt-6.1-sol": "high" } };
    const after = { ...before, reasoningEffortsByModel: { "gpt-6.1-sol": "low" } };
    await store.setLaunchpadDefaults({ backend: "codex", executionMode: "full-access", model: before.model, reasoningEffort: "high" });
    await store.upsertDirectoryLaunchpad({
      directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "Repo",
      backend: "codex", executionMode: "full-access", workMode: "local", prompt: "draft",
      model: before.model, reasoningEffort: "high", createdAt: 1, updatedAt: 1,
    });
    store.applyProviderModelDefaults({ codex: before }, { codex: after });
    expect(await store.getLaunchpadDefaults()).toMatchObject({ model: before.model, reasoningEffort: "low" });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/repo" })).toMatchObject({ model: before.model, reasoningEffort: "low" });
    const advertisedReasoning = { model: before.model, reasoningEffortsByModel: {} };
    store.applyProviderModelDefaults({ codex: after }, { codex: advertisedReasoning });
    expect((await store.getLaunchpadDefaults()).reasoningEffort).toBeUndefined();
    expect((await store.getDirectoryLaunchpad({ directoryKey: "directory:/repo" }))?.reasoningEffort).toBeUndefined();
    store.applyProviderModelDefaults({ codex: advertisedReasoning }, {});
    const reopened = new SqliteOverlayStore(stateDb);
    for (const value of [await reopened.getLaunchpadDefaults(), await reopened.getDirectoryLaunchpad({ directoryKey: "directory:/repo" })]) {
      expect(value?.model).toBeUndefined();
      expect(value?.reasoningEffort).toBeUndefined();
      expect(value?.providerSettings?.codex?.reasoningEffortsByModel).toBeUndefined();
      expect(value?.executionMode).toBe("full-access");
    }
  });

  it("starts Codex, Claude, Grok, and Antigravity launchpads with Full Access when nothing is saved", async () => {
    expect((await store.getLaunchpadDefaults()).executionMode).toBe("full-access");
    expect(listDefaultKeys()).toEqual([]);
    const claude = await store.setLaunchpadDefaults({ backend: "claude" });
    expect(claude.executionMode).toBe("full-access");
    const grok = await store.setLaunchpadDefaults({ backend: "acp:grok" });
    expect(grok.executionMode).toBe("full-access");
    const kimi = await store.setLaunchpadDefaults({ backend: "acp:kimi" });
    expect(kimi.executionMode).toBe("default");
  });

  it("applies a provider access default to every launchpad without touching models or threads", async () => {
    await store.setLaunchpadDefaults({ backend: "codex", model: "gpt-6-sol" });
    const base = {
      directoryKind: "directory" as const,
      directoryLabel: "Repo",
      workMode: "local" as const,
      prompt: "draft",
      createdAt: 1,
      updatedAt: 1,
    };
    await store.upsertDirectoryLaunchpad({
      ...base, directoryKey: "directory:/claude", backend: "claude",
      executionMode: "auto", model: "opus",
    });
    // A launchpad that never used Claude still learns the new choice.
    await store.upsertDirectoryLaunchpad({
      ...base, directoryKey: "directory:/grok", backend: "acp:grok",
      executionMode: "default", model: "grok-4",
    });
    await store.setThreadExecutionMode({ backend: "claude", threadId: "existing", executionMode: "auto" });

    const claudeFull = { reasoningEffortsByModel: {}, executionMode: "full-access" as const };
    expect(store.applyProviderModelDefaults({}, { claude: claudeFull })).toBe(2);

    const claudeLaunchpad = await store.getDirectoryLaunchpad({ directoryKey: "directory:/claude" });
    expect(claudeLaunchpad).toMatchObject({ executionMode: "full-access", model: "opus", prompt: "draft" });
    const grokLaunchpad = await store.getDirectoryLaunchpad({ directoryKey: "directory:/grok" });
    expect(grokLaunchpad).toMatchObject({ backend: "acp:grok", executionMode: "default", model: "grok-4" });
    // A profile setting is not the operator touching this launchpad.
    expect(grokLaunchpad?.settingsTouchedAt).toBeUndefined();
    expect(applyNavigationLaunchpadProviderSettingsPatch(grokLaunchpad!, { backend: "claude" }).executionMode)
      .toBe("full-access");
    const defaults = await store.getLaunchpadDefaults();
    expect(defaults).toMatchObject({ backend: "codex", executionMode: "full-access", model: "gpt-6-sol" });
    expect(applyNavigationLaunchpadProviderSettingsPatch(defaults, { backend: "claude" }).executionMode)
      .toBe("full-access");
    expect(await store.getThreadOverlayState({ backend: "claude", threadId: "existing" }))
      .toMatchObject({ executionMode: "auto" });

    // Explicitly lowering Claude back to Auto updates every launchpad.
    store.applyProviderModelDefaults(
      { claude: claudeFull },
      { claude: { reasoningEffortsByModel: {}, executionMode: "auto" } },
    );
    expect((await store.getDirectoryLaunchpad({ directoryKey: "directory:/claude" }))?.executionMode)
      .toBe("auto");
  });

  it("preserves saved Default/Auto launchpads on upgrade and raises a one-time notice (B3)", async () => {
    const insertDefault = stateDb.raw.prepare(
      "INSERT INTO launchpad_defaults(key, value) VALUES (?, ?)",
    );
    insertDefault.run("backend", JSON.stringify("codex"));
    insertDefault.run("executionMode", JSON.stringify("default"));
    insertDefault.run("providerSettings", JSON.stringify({
      codex: { executionMode: "default", model: "gpt-6-sol" },
      claude: { executionMode: "default" },
      "acp:grok": { executionMode: "default" },
    }));
    const base = {
      directoryKind: "directory" as const,
      directoryLabel: "Repo",
      workMode: "local" as const,
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const insertLaunchpad = stateDb.raw.prepare(
      "INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at) VALUES (?, ?, 1, 1)",
    );
    insertLaunchpad.run("directory:/legacy", JSON.stringify({
      ...base, directoryKey: "directory:/legacy", backend: "claude", executionMode: "default",
      providerSettings: { claude: { executionMode: "default" } },
    }));
    insertLaunchpad.run("directory:/chosen", JSON.stringify({
      ...base, directoryKey: "directory:/chosen", backend: "codex", executionMode: "full-access",
      providerSettings: { codex: { executionMode: "full-access" } },
    }));

    store.migrateLegacyLaunchpadExecutionModes();

    // No saved launchpad gains access through migration.
    const defaults = await store.getLaunchpadDefaults();
    expect(defaults).toMatchObject({ backend: "codex", executionMode: "default", model: "gpt-6-sol" });
    expect(defaults.providerSettings?.claude).toEqual({ executionMode: "default" });
    expect(defaults.providerSettings?.["acp:grok"]).toEqual({ executionMode: "default" });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/legacy" }))
      .toMatchObject({ executionMode: "default" });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/chosen" }))
      .toMatchObject({ executionMode: "full-access" });

    // Existing profile with lower saved access sees the notice once.
    expect(store.isLaunchpadAutoAccessNoticePending()).toBe(true);
    store.dismissLaunchpadAutoAccessNotice();
    expect(store.isLaunchpadAutoAccessNoticePending()).toBe(false);

    // Reopening does not rewrite saved choices or bring back the notice.
    new SqliteOverlayStore(stateDb).migrateLegacyLaunchpadExecutionModes();
    expect((await store.getLaunchpadDefaults()).executionMode).toBe("default");
    expect(store.isLaunchpadAutoAccessNoticePending()).toBe(false);
  });

  it("raises no upgrade notice when saved launchpads already use Full Access", async () => {
    await store.setLaunchpadDefaults({ backend: "claude", executionMode: "full-access" });

    store.migrateLegacyLaunchpadExecutionModes();

    expect(store.isLaunchpadAutoAccessNoticePending()).toBe(false);
    // Closing a notice that never showed writes nothing.
    store.dismissLaunchpadAutoAccessNotice();
    expect(stateDb.getMeta("launchpad_full_access_notice")).toBeUndefined();
  });

  it("raises no upgrade notice when only non-Full-Access backends have saved Default Access", async () => {
    await store.setLaunchpadDefaults({ backend: "acp:kimi", executionMode: "default" });

    store.migrateLegacyLaunchpadExecutionModes();

    expect(store.isLaunchpadAutoAccessNoticePending()).toBe(false);
    expect(stateDb.getMeta("launchpad_full_access_notice")).toBeUndefined();
  });

  it("persists and clears a thread's selected MCP connections", async () => {
    await store.setThreadMcpConnectionIds({
      backend: "acp:gemini",
      threadId: "thread-1",
      connectionIds: ["pwrsnap", " pwrsnap ", ""],
    });

    await expect(
      store.getThreadOverlayState({
        backend: "acp:gemini",
        threadId: "thread-1",
      }),
    ).resolves.toMatchObject({
      mcpConnectionIds: ["pwrsnap"],
    });

    await store.setThreadMcpConnectionIds({
      backend: "acp:gemini",
      threadId: "thread-1",
      connectionIds: [],
    });
    await expect(
      store.getThreadOverlayState({
        backend: "acp:gemini",
        threadId: "thread-1",
      }).then((overlay) => overlay?.mcpConnectionIds),
    ).resolves.toBeUndefined();
  });

  it("persists the selected navigation browse mode", async () => {
    const { dbPath, tempDir } = createTempStateDb(
      "pwragent-launchpad-defaults-test-",
    );
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);

    expect(store.getNavigationBrowseModeSync()).toBe("inbox");

    try {
      await expect(store.setNavigationBrowseMode("directories")).resolves.toBe(
        "directories",
      );
      await expect(store.getNavigationBrowseMode()).resolves.toBe("directories");
      stateDb.close();

      const reopenedDb = StateDb.open(dbPath);
      const reopenedStore = new SqliteOverlayStore(reopenedDb);
      try {
        expect(reopenedStore.getNavigationBrowseModeSync()).toBe("directories");
      } finally {
        reopenedDb.close();
      }
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
      stateDb = openInMemoryStateDb();
      store = new SqliteOverlayStore(stateDb);
    }
  });

  it("persists the Pinned group's collapse with one commit per change", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb(
      "pwragent-recents-pinned-collapse-test-",
    );
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);

    try {
      expect(store.getPinnedGroupCollapsedSync()).toBe(false);
      const { writes } = await measureSqliteWrites(async () => {
        await expect(store.setPinnedGroupCollapsed(true)).resolves.toBe(true);
        // A repeat, such as a reveal that finds the group already in the
        // state it wants, commits nothing.
        await store.setPinnedGroupCollapsed(true);
        await store.setPinnedGroupCollapsed(true);
        await store.setPinnedGroupCollapsed(false);
        await store.setPinnedGroupCollapsed(false);
        await store.setPinnedGroupCollapsed(true);
      });
      expectSqliteWriteBudget({
        note: "three header clicks and three repeated writes of the same value: one commit per change, none per repeat; a few clicks a day is well under 1 MB/day of WAL",
        scenario: "pinned-group-collapse",
        writes,
      });
      stateDb.close();

      const reopenedDb = StateDb.open(dbPath);
      try {
        expect(new SqliteOverlayStore(reopenedDb).getPinnedGroupCollapsedSync()).toBe(true);
      } finally {
        reopenedDb.close();
      }
    } finally {
      vi.unstubAllEnvs();
      stateDb.close();
      removeTempStateDbDir(tempDir);
      stateDb = openInMemoryStateDb();
      store = new SqliteOverlayStore(stateDb);
    }
  });

  it("remembers and forgets recent lock notes with one commit per change", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb(
      "pwragent-recent-lock-notes-test-",
    );
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);

    try {
      expect(store.listRecentThreadLockNotes()).toEqual([]);
      const { writes } = await measureSqliteWrites(async () => {
        await store.rememberRecentThreadLockNote("Waiting on PR review");
        await expect(store.rememberRecentThreadLockNote(" Claude Design ")).resolves.toEqual([
          "Claude Design",
          "Waiting on PR review",
        ]);
        // Saving the newest note again, or a note too long or multi-line to
        // offer as a chip, commits nothing.
        await store.rememberRecentThreadLockNote("Claude Design");
        await store.rememberRecentThreadLockNote("x".repeat(80));
        await store.rememberRecentThreadLockNote("Two\nlines");
        // An older note moves back to the front.
        await store.rememberRecentThreadLockNote("Waiting on PR review");
        // A chip's remove button forgets a note; forgetting it twice, or a
        // note never remembered, commits nothing.
        await store.rememberRecentThreadLockNote("Pairing");
        await expect(store.forgetRecentThreadLockNote("Pairing")).resolves.toEqual([
          "Waiting on PR review",
          "Claude Design",
        ]);
        await store.forgetRecentThreadLockNote("Pairing");
        await store.forgetRecentThreadLockNote("Never saved");
      });
      expectSqliteWriteBudget({
        note: "five list changes (four saved notes, one removed chip) and five no-ops (repeats, unofferable notes, absent removals): one commit per change, none per no-op; a few locks a day is well under 1 MB/day of WAL",
        scenario: "recent-thread-lock-notes",
        writes,
      });
      stateDb.close();

      const reopenedDb = StateDb.open(dbPath);
      try {
        expect(new SqliteOverlayStore(reopenedDb).listRecentThreadLockNotes()).toEqual([
          "Waiting on PR review",
          "Claude Design",
        ]);
      } finally {
        reopenedDb.close();
      }
    } finally {
      vi.unstubAllEnvs();
      stateDb.close();
      removeTempStateDbDir(tempDir);
      stateDb = openInMemoryStateDb();
      store = new SqliteOverlayStore(stateDb);
    }
  });

  it("reads a malformed recent lock notes list as empty", () => {
    stateDb.setMeta("thread_lock_recent_notes", "{not json");
    expect(store.listRecentThreadLockNotes()).toEqual([]);
  });

  it("does not persist Codex Fast serviceTier in launchpad defaults", async () => {
    const defaults = await store.setLaunchpadDefaults({
      model: "gpt-5.5",
      reasoningEffort: "medium",
      serviceTier: "priority",
      fastMode: true,
    });

    expect(defaults).toMatchObject({
      backend: "codex",
      executionMode: "full-access",
      model: "gpt-5.5",
      reasoningEffort: "medium",
      fastMode: true,
    });
    expect(defaults.serviceTier).toBeUndefined();
    expect(listDefaultKeys()).not.toContain("serviceTier");
  });

  it("removes legacy Fast serviceTier aliases from launchpad defaults", async () => {
    const defaults = await store.setLaunchpadDefaults({
      serviceTier: "fast",
      fastMode: true,
    });

    expect(defaults.fastMode).toBe(true);
    expect(defaults.serviceTier).toBeUndefined();
    expect(listDefaultKeys()).not.toContain("serviceTier");
  });

  it("turns Fast off across Codex threads, launchpads, and sticky defaults", async () => {
    await store.setThreadModelSettings({
      backend: "codex",
      threadId: "codex-fast",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      fastMode: true,
    });
    await store.setThreadModelSettings({
      backend: "acp:kimi",
      threadId: "kimi-thinking",
      model: "kimi-k2.6",
      reasoningEffort: "on",
      fastMode: true,
    });
    await store.setThreadModelSettings({
      backend: "codex",
      threadId: "codex-unset",
      model: "gpt-5.5",
      reasoningEffort: "high",
    });
    await store.upsertDirectoryLaunchpad({
      directoryKey: "directory:/codex",
      directoryKind: "directory",
      directoryLabel: "Codex",
      directoryPath: "/codex",
      backend: "codex",
      executionMode: "default",
      workMode: "local",
      prompt: "keep me",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      fastMode: true,
      createdAt: 1,
      updatedAt: 1,
    });
    await store.upsertDirectoryLaunchpad({
      directoryKey: "directory:/codex-unset",
      directoryKind: "directory",
      directoryLabel: "Codex unset",
      directoryPath: "/codex-unset",
      backend: "codex",
      executionMode: "default",
      workMode: "local",
      prompt: "do not touch me",
      model: "gpt-5.5",
      reasoningEffort: "high",
      createdAt: 1,
      updatedAt: 7,
    });
    await store.upsertDirectoryLaunchpad({
      directoryKey: "directory:/kimi",
      directoryKind: "directory",
      directoryLabel: "Kimi",
      directoryPath: "/kimi",
      backend: "acp:kimi",
      executionMode: "default",
      workMode: "local",
      prompt: "leave me alone",
      model: "kimi-k2.6",
      reasoningEffort: "on",
      createdAt: 1,
      updatedAt: 1,
    });
    await store.setLaunchpadDefaults({
      backend: "codex",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      fastMode: true,
      providerSettings: {
        codex: {
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          fastMode: true,
        },
      },
    });

    await expect(store.turnOffCodexFastEverywhere()).resolves.toEqual({
      launchpadCount: 1,
      threadCount: 1,
      updatedThreadIds: ["codex-fast"],
    });
    await expect(store.getThreadOverlayState({
      backend: "codex",
      threadId: "codex-fast",
    })).resolves.toMatchObject({
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      fastMode: false,
    });
    await expect(store.getThreadOverlayState({
      backend: "codex",
      threadId: "codex-unset",
    })).resolves.toMatchObject({
      model: "gpt-5.5",
      reasoningEffort: "high",
    });
    expect(
      (
        await store.getThreadOverlayState({
          backend: "codex",
          threadId: "codex-unset",
        })
      )?.fastMode,
    ).toBeUndefined();
    await expect(store.getThreadOverlayState({
      backend: "acp:kimi",
      threadId: "kimi-thinking",
    })).resolves.toMatchObject({
      fastMode: true,
    });
    await expect(store.getDirectoryLaunchpad({
      directoryKey: "directory:/codex",
    })).resolves.toMatchObject({
      prompt: "keep me",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      fastMode: false,
    });
    await expect(store.getDirectoryLaunchpad({
      directoryKey: "directory:/codex-unset",
    })).resolves.toMatchObject({
      prompt: "do not touch me",
      model: "gpt-5.5",
      updatedAt: 7,
    });
    expect(
      (
        await store.getDirectoryLaunchpad({
          directoryKey: "directory:/codex-unset",
        })
      )?.fastMode,
    ).toBeUndefined();
    await expect(store.getDirectoryLaunchpad({
      directoryKey: "directory:/kimi",
    })).resolves.toMatchObject({
      prompt: "leave me alone",
      model: "kimi-k2.6",
    });
    const defaults = await store.getLaunchpadDefaults();
    expect(defaults.model).toBe("gpt-5.6-sol");
    expect(defaults.reasoningEffort).toBe("high");
    expect(defaults.fastMode).not.toBe(true);
    expect(defaults.providerSettings?.codex?.fastMode).not.toBe(true);
  });

  it("remembers launchpad reasoning effort per selected model", async () => {
    await store.setLaunchpadDefaults({
      model: "gpt-5.6-terra",
      reasoningEffort: "ultra",
    });
    await store.setLaunchpadDefaults({
      model: "gpt-5.6-luna",
      reasoningEffort: "medium",
    });

    const defaults = await store.setLaunchpadDefaults({
      model: "gpt-5.6-terra",
    });

    expect(defaults.reasoningEffort).toBe("ultra");
    expect(defaults.providerSettings?.codex?.reasoningEffortsByModel).toEqual({
      "gpt-5.6-luna": "medium",
      "gpt-5.6-terra": "ultra",
    });
    expect(readDefaultValue("providerSettings")).toMatchObject({
      codex: {
        reasoningEffortsByModel: {
          "gpt-5.6-luna": "medium",
          "gpt-5.6-terra": "ultra",
        },
      },
    });
  });

  it("persists a provider-independent launchpad environment across a database reopen", async () => {
    const { dbPath, tempDir } = createTempStateDb(
      "pwragent-provider-launchpad-test-",
    );
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);

    const initialLaunchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/repo",
      directoryKind: "directory",
      directoryLabel: "Repo",
      directoryPath: "/repo",
      backend: "codex",
      executionMode: "full-access",
      model: "gpt-5.6-sol",
      reasoningEffort: "ultra",
      fastMode: true,
      codexEnvironmentId: "codex-environment",
      codexEnvironmentExecutionTarget: "local",
      codexEnvironmentActionId: "codex-action",
      providerSettings: {
        codex: {
          executionMode: "full-access",
          model: "gpt-5.6-sol",
          reasoningEffort: "ultra",
          fastMode: true,
          codexEnvironmentId: "codex-environment",
          codexEnvironmentExecutionTarget: "local",
          codexEnvironmentActionId: "codex-action",
        },
        "acp:grok": {
          executionMode: "default",
          model: "grok-4.5",
          reasoningEffort: "high",
          serviceTier: "standard",
          acpRuntime: {
            currentModeId: "default",
          },
          codexEnvironmentId: "grok-environment",
          codexEnvironmentExecutionTarget: "local",
          codexEnvironmentActionId: "grok-action",
        },
      },
      prompt: "Keep the draft",
      workMode: "worktree",
      branchName: "feature/provider-memory",
      createdAt: 1,
      updatedAt: 1,
    };

    try {
      await store.upsertDirectoryLaunchpad(
        applyNavigationLaunchpadProviderSettingsPatch(initialLaunchpad, {
          backend: "acp:grok",
        }),
      );
      stateDb.close();

      const reopenedDb = StateDb.open(dbPath);
      const reopenedStore = new SqliteOverlayStore(reopenedDb);
      try {
        const restoredGrok = await reopenedStore.getDirectoryLaunchpad({
          directoryKey: "directory:/repo",
        });
        expect(restoredGrok).toMatchObject({
          backend: "acp:grok",
          executionMode: "default",
          model: "grok-4.5",
          reasoningEffort: "high",
          serviceTier: "standard",
          acpRuntime: {
            currentModeId: "default",
          },
          codexEnvironmentId: "codex-environment",
          codexEnvironmentExecutionTarget: "local",
          codexEnvironmentActionId: "codex-action",
          prompt: "Keep the draft",
          workMode: "worktree",
          branchName: "feature/provider-memory",
        });

        const restoredCodex = applyNavigationLaunchpadProviderSettingsPatch(
          restoredGrok!,
          { backend: "codex" },
        );
        expect(restoredCodex).toMatchObject({
          backend: "codex",
          executionMode: "full-access",
          model: "gpt-5.6-sol",
          reasoningEffort: "ultra",
          fastMode: true,
          codexEnvironmentId: "codex-environment",
          codexEnvironmentExecutionTarget: "local",
          codexEnvironmentActionId: "codex-action",
          prompt: "Keep the draft",
          workMode: "worktree",
          branchName: "feature/provider-memory",
        });
      } finally {
        reopenedDb.close();
      }
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
      stateDb = openInMemoryStateDb();
      store = new SqliteOverlayStore(stateDb);
    }
  });

  it("removes stale launchpad default rows when a setting is cleared", async () => {
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("backend", JSON.stringify("codex"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("executionMode", JSON.stringify("default"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("serviceTier", JSON.stringify("fast"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("fastMode", JSON.stringify(false));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run(
        "providerSettings",
        JSON.stringify({
          codex: {
            executionMode: "default",
            serviceTier: "priority",
            fastMode: false,
          },
        }),
      );

    const readDefaults = await store.getLaunchpadDefaults();
    expect(readDefaults.fastMode).toBeUndefined();
    expect(readDefaults.serviceTier).toBeUndefined();
    expect(readDefaults.providerSettings?.codex?.fastMode).toBeUndefined();
    expect(readDefaults.providerSettings?.codex?.serviceTier).toBeUndefined();
    expect(listDefaultKeys()).toEqual([
      "backend",
      "executionMode",
      "providerSettings",
    ]);
    expect(readDefaultValue("providerSettings")).toEqual({
      codex: {
        executionMode: "default",
      },
    });

    await store.setLaunchpadDefaults({ fastMode: false, serviceTier: undefined });

    expect(listDefaultKeys()).toEqual([
      "backend",
      "executionMode",
      "providerSettings",
    ]);
    expect(readDefaultValue("providerSettings")).toEqual({
      codex: {
        executionMode: "default",
      },
    });
  });

  it("preserves unknown launchpad default keys while clearing owned keys", async () => {
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("backend", JSON.stringify("codex"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("executionMode", JSON.stringify("default"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("serviceTier", JSON.stringify("priority"));
    stateDb.raw
      .prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)")
      .run("futureExperimentalFlag", JSON.stringify({ enabled: true }));

    const defaults = await store.setLaunchpadDefaults({
      serviceTier: undefined,
      fastMode: false,
    });

    expect(defaults.serviceTier).toBeUndefined();
    expect(defaults.fastMode).toBeUndefined();
    expect(defaults).toMatchObject({
      futureExperimentalFlag: { enabled: true },
    });
    expect(readDefaultValue("serviceTier")).toBeUndefined();
    expect(readDefaultValue("fastMode")).toBeUndefined();
    expect(readDefaultValue("futureExperimentalFlag")).toEqual({ enabled: true });
  });
});
