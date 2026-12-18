import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

/** A proposed plan saved as Markdown into its thread's working directory. */
export type SavePlanToWorkspaceRequest = {
  backend: AppServerBackendKind;
  threadId: string;
  markdown: string;
};

export type SavePlanToWorkspaceResponse =
  | { ok: true; /** Relative to the working directory, with `/` separators. */ relativePath: string; path: string }
  | { ok: false; error: string };

/** Plans land in this folder of the thread's working directory. */
export const PLAN_SAVE_DIRECTORY = "plans";

export const PLAN_SAVE_MAX_BYTES = 1024 * 1024;

const STEM_MAX_LENGTH = 60;

/**
 * The file name a plan is saved under, from its first heading or line: lower
 * case ASCII letters, digits and single hyphens, ending in `.md`. It never
 * holds a separator, a dot segment, or a leading dot, so it can only name a
 * file inside the plans folder. `attempt` above 1 adds `-<attempt>` for a
 * name already taken.
 */
export function planSaveFileName(markdown: string, attempt = 1): string {
  const firstLine = markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, "").trim())
    .find((line) => line.length > 0) ?? "";
  const slug = firstLine
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, STEM_MAX_LENGTH)
    .replace(/-+$/, "");
  const stem = slug || "plan";
  return attempt > 1 ? `${stem}-${attempt}.md` : `${stem}.md`;
}
