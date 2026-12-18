// The launcher stages this beside the measured revision's Vitest workspace.
import workspace from "./vitest.workspace.mts";

const selected = JSON.parse(process.env.AUDIT_FILES!);
const projects = workspace.test.projects.filter(({ test }) => selected[test.name]);
for (const project of projects) {
  project.test.include = selected[project.test.name];
  if (project.test.name === "desktop-renderer" && process.env.AUDIT_LIVE_THREADS === "1") {
    project.plugins = [...(project.plugins ?? []), {
      name: "live-session-retention-work",
      enforce: "pre",
      transform(code, id) {
        const sites = process.env.AUDIT_KEYED_SESSIONS === "1" ? [
          ["/lib/thread-session-cache.ts", "const previous = this.sessions.get(key);", "retentionVisits"],
          ["/lib/thread-session-cache.ts", "for (const [key, session] of this.sessions) {", "retentionVisits"],
          ["/lib/thread-session-cache.ts", "const previous = this.summary;", "indicatorVisits"],
        ] : [
          ["/lib/useThreadSessionState.ts", "for (const entry of Object.entries(sessions)) {", "retentionVisits"],
          ["/lib/session-indicator-keys.ts", "const included = includes(sessions[key]!);", "indicatorVisits"],
        ];
        for (const [file, site, counter] of sites) {
          if (!id.endsWith(file)) continue;
          if (code.split(site).length !== 2) throw new Error("Inspect the live-thread counter site in " + file);
          code = code.replace(site, site + "\nif (globalThis.liveThreadWork) globalThis.liveThreadWork." + counter + "++;");
        }
        return code;
      },
    }];
  }
  if (process.env.AUDIT_LIVE_INDEX === "1" && process.env.AUDIT_COUNT_PROJECTION === "1") {
    // Observe the two #4590 sites in memory. A moved counter must be ported before comparing budgets.
    project.plugins = [...(project.plugins ?? []), {
      name: "live-navigation-work",
      enforce: "pre",
      transform(code, id) {
        if (!id.endsWith("/packages/owner-core/src/navigation-query-projection.ts")) return;
        const sites = [
          ["if (!replacements.size) return source;\n  const result = source.slice();",
            "if (globalThis.auditCosts) globalThis.auditCosts.slotCopies += source.length;"],
          ["const threads = ordinaryThreads\n      .filter((thread) => {\n        if (query.lens",
            "if (globalThis.auditCosts) globalThis.auditCosts.lensTests++;"],
        ];
        for (const [site, counter] of sites) {
          if (code.split(site).length !== 2) throw new Error("Navigation counter site changed: " + site);
          const split = site.lastIndexOf("\n") + 1;
          code = code.replace(site, site.slice(0, split) + counter + "\n" + site.slice(split));
        }
        return code;
      },
    }];
  }
  if (process.env.AUDIT_DIRECTORY_LIFECYCLE === "1") {
    project.plugins = [...(project.plugins ?? []), {
      name: "directory-lifecycle-work",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/app-server/live-navigation-index.ts")) {
          const site = "this.positions = new Map(next.threads.map((row, i) => [key(row), i]));";
          if (!code.includes(site)) throw new Error("Inspect the lifecycle position counter site: " + site);
          code = code.replaceAll(site, "if (globalThis.directoryLifecycleWork) globalThis.directoryLifecycleWork.ownerPositionRows += next.threads.length;\n" + site);
          const single = "const edit = this.positionEdit;\n    if (!edit) return;";
          return code.replace(single, single + "\nif (globalThis.directoryLifecycleWork) globalThis.directoryLifecycleWork.ownerPositionRows += edit.added ? 1 : 1 + index.threads.length - edit.position;");
        }
        const sites = id.endsWith("/packages/owner-core/src/navigation-query-projection.ts") ? [
          ['onWork?.("index", index.threads.length);', "projectionRows += index.threads.length"],
          ['onWork?.("children", scoped ? scoped.size : (threads as readonly NavigationThreadSummary[]).length);',
            "childRows += scoped ? scoped.size : threads.length"],
          ["const threads = ordinaryThreads\n      .filter((thread) => {", "lensTests++"],
        ] : id.endsWith("/app-server/navigation-directory-membership.ts") ? [
          ["const id = buildThreadIdentityKey(member.source, member.id);", "membershipEdits++"],
          ["const middle = (low + high) >>> 1;", "membershipLookups++"],
          ["for (const key of threadKeys) latestUpdatedAt = Math.max(latestUpdatedAt, row(key)?.updatedAt ?? 0);",
            "membershipLookups += threadKeys.length"],
        ] : [];
        for (const [site, counter] of sites) {
          if (code.split(site).length !== 2) throw new Error("Inspect the directory lifecycle counter site: " + site);
          code = code.replace(site, site + "\nif (globalThis.directoryLifecycleWork) globalThis.directoryLifecycleWork." + counter + ";");
        }
        return code;
      },
    }];
  }
}
export default { ...workspace, test: { ...workspace.test, projects } };
