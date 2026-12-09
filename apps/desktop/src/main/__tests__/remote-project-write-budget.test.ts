import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { RemoteProjectService, remoteProjectLaunchpadRequest } from "../federation/remote-project-service";
import { createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

it("uses no SQLite writes for root discovery or browsing and one owner registration per new project", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwr-remote-project-writes-")));
  const root = path.join(home, "workspace");
  await mkdir(root);
  const clone = { action: "clone", root, url: "https://github.com/example/sample.git", requestId: "budget" };
  const db = StateDb.open(path.join(home, "state.db"));
  const overlay = new SqliteOverlayStore(db);
  const registry = createTestDesktopBackendRegistry({ codexClient: new MockBackendClient({ threads: [] }), overlayStore: overlay });
  try {
    const service = new RemoteProjectService({ roots: () => [root], canManageProjects: () => true,
      register: async (project) => { await registry.ensureDirectoryLaunchpad(remoteProjectLaunchpadRequest(project, 42)); },
      clone: async () => {},
    });
    const location = { root, segments: [] };
    const { writes: reads } = await measureSqliteWrites(async () => {
      await service.handle("viewer", "listRoots", { action: "listRoots" });
      await service.handle("viewer", "browse", { action: "browse", location });
    });
    expect(reads.commits).toBe(0);
    const { writes } = await measureSqliteWrites(async () => {
      await service.handle("viewer", "register", { action: "register", location });
      await service.handle("viewer", "register", { action: "register", location });
      await service.handle("viewer", "clone", clone);
      await service.handle("viewer", "clone", clone);
    });
    expectSqliteWriteBudget({ scenario: "federation-remote-project-registration", writes,
      note: "Register a folder and a clone, then replay each request. Four commits and about 33 KB across two registrations and their replays. At 100 registrations/day, approximately 1.65 MB/day. Browsing makes no commits." });
    const projects = overlay.readNavigationQueryIndex({ backend: "all", threads: [] }).directories;
    expect(projects.map((project) => project.label).sort()).toEqual(["sample", "workspace"]);
  } finally {
    await registry.close();
    db.close();
    await rm(home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
