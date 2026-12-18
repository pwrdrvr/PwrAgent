import path from "node:path";
import type { ArtifactInput, ArtifactOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadArtifactDetail,
  AppServerThreadFileDiff,
  AppServerThreadImagePart,
  AppServerThreadPlanStep,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  extractCodeArtifactUuid,
  formatArtifactVersion,
  httpsArtifactUrl,
  normalizeArtifactId,
} from "@pwragent/shared/thread-artifacts";
import {
  buildValidatedBase64ImageDataUrl,
  MCP_RESOURCE_IMAGE_MIME_TYPES,
  normalizeSafeToolImageUrl,
} from "@pwragent/shared/transcript-image-sources";
import { formatToolIdentifier, formatToolInvocation } from "../../shared/tool-activity";
import { renderUnifiedFileDiff, unifiedDiffFileName } from "../../shared/unified-file-diff";

/** Claude's checklist tool. Its calls are the turn's plan, not tool rows. */
export const CLAUDE_TODO_TOOL = "TodoWrite";

type ActivityStatus = AppServerThreadActivityEntry["status"];

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stringOrNumberField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function inPath(input: Record<string, unknown>): string {
  const target = stringField(input, "path");
  return target ? ` in ${path.basename(target)}` : "";
}

function htmlFileBasename(filePath: string | undefined): string | undefined {
  if (!filePath || !/\.html$/iu.test(filePath)) return undefined;
  return path.basename(filePath);
}

function stripHtmlExtension(filename: string): string {
  return filename.replace(/(?:\.dc)?\.html$/iu, "").trim();
}

function normalizeForTitleMatch(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
}

/**
 * Page a publish changed, for its meta line, work row and link: only when the
 * publish sent exactly one `.html` file (`file_path` or a `files` key) other
 * than the artifact's own page. `file` is the file's basename; `name` drops
 * `.html` or `.dc.html`, and is absent when it only repeats the title.
 */
function publishedArtifactPage(
  input: Record<string, unknown> | undefined,
  title: string | undefined,
): { name?: string; file: string } | undefined {
  if (!input) return undefined;
  const htmlFromFiles: string[] = [];
  const files = input.files;
  if (Array.isArray(files)) {
    for (const entry of files) {
      if (typeof entry === "string" && /\.html$/iu.test(entry)) {
        htmlFromFiles.push(entry);
      }
    }
  } else if (files && typeof files === "object") {
    for (const key of Object.keys(files as Record<string, unknown>)) {
      if (/\.html$/iu.test(key)) {
        htmlFromFiles.push(key);
      }
    }
  }
  const filePath = stringField(input, "file_path");
  const hasFilesMap = htmlFromFiles.length > 0 || (files !== undefined && typeof files === "object");
  const rawCandidates = [...htmlFromFiles];
  if (filePath && /\.html$/iu.test(filePath)) {
    // A lone plain `.html` `file_path` without `files` and without `.dc.html`
    // is a single-page artifact's own page, not a sub-page.
    if (hasFilesMap || /\.dc\.html$/iu.test(filePath)) {
      rawCandidates.push(filePath);
    }
  }
  if (rawCandidates.length === 0) return undefined;
  const normalizedTitle = title ? normalizeForTitleMatch(title) : undefined;
  const seen = new Set<string>();
  const pages: { name: string; file: string }[] = [];
  const titled: { file: string }[] = [];
  for (const candidate of rawCandidates) {
    const file = path.basename(candidate);
    const stripped = stripHtmlExtension(file);
    if (!stripped) continue;
    const norm = normalizeForTitleMatch(stripped);
    if (!norm || norm === "index" || seen.has(norm)) continue;
    seen.add(norm);
    // A page named like the artifact is still the page to link to.
    if (normalizedTitle && norm === normalizedTitle) {
      titled.push({ file });
    } else {
      pages.push({ name: stripped, file });
    }
  }
  if (pages.length === 1) return pages[0];
  return pages.length === 0 && titled.length === 1 ? titled[0] : undefined;
}

/**
 * A design canvas opens on its entry page, so a link to the page a publish
 * changed needs the canvas's `#page-<name>` fragment: the page's file name
 * without `.html` or `.dc.html`, every other character as `-`. A canvas page
 * is a `.dc.html` file, or any `.html` file published with the canvas's page
 * list (`compat.json`). Other artifacts keep their link, since a fragment
 * there is the page's own.
 */
function artifactPageUrl(
  url: string,
  page: { file: string } | undefined,
  input: Record<string, unknown> | undefined,
): string {
  if (!page) return url;
  const pageList = path.basename(stringField(input ?? {}, "file_path") ?? "") === "compat.json";
  if (!pageList && !/\.dc\.html$/iu.test(page.file)) return url;
  const slug = page.file.replace(/(?:\.dc)?\.html$/iu, "").replace(/[^A-Za-z0-9]/gu, "-");
  if (!/[A-Za-z0-9]/u.test(slug)) return url;
  const hash = url.indexOf("#");
  return `${hash < 0 ? url : url.slice(0, hash)}#page-${slug}`;
}

/**
 * Claude Code's artifact tools, which publish and read pages on claude.ai.
 * `Artifact` takes every action; the others take a family of them.
 */
export const CLAUDE_ARTIFACT_TOOLS: ReadonlySet<string> = new Set([
  "Artifact", "ArtifactComments", "ArtifactData", "ArtifactCheck",
]);

type ArtifactRow = { kind: "read" | "write"; label: string };

type SdkArtifactAction = NonNullable<ArtifactInput["action"]>;
/** Live Claude Code artifact actions not yet named by the SDK's `ArtifactInput`. */
type ExtraArtifactAction =
  | "open"
  | "quickstart"
  | "describe_type"
  | "list_files"
  | "read_file"
  | "comments"
  | "reply"
  | "resolve"
  | "read_page_data"
  | "read_db"
  | "write_db"
  | "verify"
  | "preview"
  | "delete"
  | "share";
type KnownArtifactAction = SdkArtifactAction | ExtraArtifactAction;

/** `Artifact` actions keyed by `ArtifactInput["action"]` plus live-only actions. */
const ARTIFACT_ACTIONS: Record<Exclude<KnownArtifactAction, "publish">, ArtifactRow> = {
  list: { kind: "read", label: "Listed artifacts" },
  read: { kind: "read", label: "Read an artifact" },
  list_types: { kind: "read", label: "Listed artifact types" },
  watch: { kind: "read", label: "Watched an artifact" },
  unwatch: { kind: "read", label: "Unwatched an artifact" },
  status: { kind: "read", label: "Checked artifact watches" },
  upload_asset: { kind: "write", label: "Uploaded a file to an artifact" },
  list_assets: { kind: "read", label: "Listed an artifact's files" },
  read_asset: { kind: "read", label: "Read an artifact's file" },
  delete_asset: { kind: "write", label: "Deleted a file from an artifact" },
  pin: { kind: "write", label: "Pinned an artifact" },
  unpin: { kind: "write", label: "Unpinned an artifact" },
  open: { kind: "read", label: "Opened an artifact" },
  quickstart: { kind: "read", label: "Read how to start an artifact" },
  describe_type: { kind: "read", label: "Read an artifact type" },
  list_files: { kind: "read", label: "Listed an artifact's files" },
  read_file: { kind: "read", label: "Read an artifact's file" },
  comments: { kind: "read", label: "Read artifact comments" },
  reply: { kind: "write", label: "Replied to an artifact comment" },
  resolve: { kind: "write", label: "Resolved an artifact comment" },
  read_page_data: { kind: "read", label: "Read an artifact's page data" },
  read_db: { kind: "read", label: "Read artifact data" },
  write_db: { kind: "write", label: "Wrote artifact data" },
  verify: { kind: "read", label: "Checked an artifact" },
  preview: { kind: "read", label: "Previewed an artifact" },
  delete: { kind: "write", label: "Deleted an artifact" },
  share: { kind: "write", label: "Changed who can see an artifact" },
};

/** The `Artifact` action a call takes; a family tool's action maps onto one. */
export function claudeArtifactAction(name: string, input: Record<string, unknown>): string {
  const action = stringField(input, "action");
  switch (name) {
    case "ArtifactComments":
      return action === "read" || action === undefined ? "comments" : action;
    case "ArtifactData":
      return action && ["get", "list", "query", "profiles"].includes(action) ? "read_db" : "write_db";
    case "ArtifactCheck":
      return action ?? "verify";
    default:
      return action ?? "publish";
  }
}

/**
 * An artifact call's row. A deleted artifact's link no longer opens, so it
 * gets none. No row takes the source file as its path: publishing does not
 * change the file. Non-HTML basenames such as `compat.json` are never titles.
 */
function claudeArtifactDetail(params: {
  id: string; name: string; input: Record<string, unknown>; status: ActivityStatus;
}): AppServerThreadActivityDetail | undefined {
  const { id, name, input, status } = params;
  const action = claudeArtifactAction(name, input);
  const url = action === "delete" ? undefined : httpsArtifactUrl(input.url);
  if (action === "publish") {
    const title = stringField(input, "title") ?? htmlFileBasename(stringField(input, "file_path"));
    return { id, kind: "write", label: title ? `Published ${title}` : "Published an artifact", ...(url ? { url } : {}), status };
  }
  const row = (ARTIFACT_ACTIONS as Record<string, ArtifactRow | undefined>)[action];
  return row ? { id, kind: row.kind, label: row.label, ...(url ? { url } : {}), status } : undefined;
}

function resultRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type SdkPublishOutput = Extract<ArtifactOutput, { url: string; path: string }>;
type SdkReadOutput = Extract<ArtifactOutput, { read: unknown }>;
type SdkPinOutput = Extract<ArtifactOutput, { pin: unknown }>;
type SdkWatchOutput = Extract<ArtifactOutput, { watch: unknown }>;
type SdkUnwatchOutput = Extract<ArtifactOutput, { unwatch: unknown }>;
type SdkStatusOutput = Extract<ArtifactOutput, { watches: unknown }>;
type SdkAssetUploadOutput = Extract<ArtifactOutput, { asset_upload: unknown }>;
type SdkAssetUploadsOutput = Extract<ArtifactOutput, { asset_uploads: unknown }>;
type SdkAssetDeleteOutput = Extract<ArtifactOutput, { asset_delete: unknown }>;

function isPublishOutput(record: Record<string, unknown>): record is SdkPublishOutput & Record<string, unknown> {
  return typeof record.url === "string" && !("read" in record) && !("pin" in record)
    && !("watch" in record) && !("unwatch" in record) && !("artifact_delete" in record);
}

function isReadOutput(record: Record<string, unknown>): record is SdkReadOutput & Record<string, unknown> {
  return Boolean(resultRecord(record.read));
}

function artifactOpenPage(result: unknown): { url: string; title?: string; id?: string } | undefined {
  const record = resultRecord(result);
  if (!record) return undefined;
  const page = resultRecord(record.open) ?? record;
  const url = httpsArtifactUrl(page.url);
  if (!url) return undefined;
  const id = normalizeArtifactId(stringField(page, "artifact_id") ?? stringField(record, "artifact_id"))
    ?? extractCodeArtifactUuid(url);
  return { url, title: stringField(page, "title"), ...(id ? { id } : {}) };
}

function artifactDeletedTarget(result: unknown): { url?: string; title?: string; id?: string } | undefined {
  const record = resultRecord(result);
  if (!record) return undefined;
  const del = resultRecord(record.artifact_delete) ?? record;
  if (del.deleted !== true) return undefined;
  const url = httpsArtifactUrl(del.url) ?? httpsArtifactUrl(record.url);
  const id = normalizeArtifactId(stringField(del, "artifact_id") ?? stringField(record, "artifact_id"))
    ?? extractCodeArtifactUuid(url);
  return { ...(url ? { url } : {}), ...(id ? { id } : {}), ...(stringField(del, "title") ? { title: stringField(del, "title") } : {}) };
}

const ARTIFACT_TOUCH_ACTIONS = new Set([
  "upload_asset", "delete_asset", "pin", "unpin", "watch", "unwatch", "status",
  "comments", "reply", "resolve", "read_db", "write_db", "data",
]);

function artifactTouchedTarget(
  action: string,
  result: unknown,
): { url: string; id?: string; title?: string } | undefined {
  if (!ARTIFACT_TOUCH_ACTIONS.has(action)) return undefined;
  const record = resultRecord(result);
  if (!record) return undefined;
  let rawUrl: unknown;
  let title: string | undefined;
  if (action === "upload_asset") {
    const single = record as Partial<SdkAssetUploadOutput>;
    const batch = record as Partial<SdkAssetUploadsOutput>;
    rawUrl = resultRecord(single.written)?.url ?? resultRecord(batch.asset_uploads)?.url;
  } else if (action === "delete_asset") {
    const del = record as Partial<SdkAssetDeleteOutput>;
    rawUrl = resultRecord(del.written)?.url;
  } else if (action === "pin" || action === "unpin") {
    const pin = resultRecord((record as Partial<SdkPinOutput>).pin);
    rawUrl = pin?.url;
    title = pin ? stringField(pin, "title") : undefined;
  } else if (action === "watch") {
    rawUrl = resultRecord((record as Partial<SdkWatchOutput>).watch)?.url;
  } else if (action === "unwatch") {
    rawUrl = resultRecord((record as Partial<SdkUnwatchOutput>).unwatch)?.url;
  } else if (action === "status") {
    rawUrl = (record as Partial<SdkStatusOutput>).filter_url;
  } else {
    rawUrl = resultRecord(record.written)?.url ?? record.url;
  }
  const url = httpsArtifactUrl(rawUrl);
  if (!url) return undefined;
  const id = normalizeArtifactId(stringField(record, "artifact_id")) ?? extractCodeArtifactUuid(url);
  return { url, ...(id ? { id } : {}), ...(title ? { title } : {}) };
}

/** The page a publish or read result names. */
function artifactPage(action: string, result: unknown): { url: string; title?: string } | undefined {
  const record = resultRecord(result);
  if (!record) return undefined;
  if (action === "publish" && isPublishOutput(record)) {
    const url = httpsArtifactUrl(record.url);
    return url ? { url, title: stringField(record, "title") } : undefined;
  }
  if (action === "read" && isReadOutput(record)) {
    const page = resultRecord(record.read);
    const url = httpsArtifactUrl(page?.url);
    return page && url ? { url, title: stringField(page, "title") } : undefined;
  }
  return undefined;
}

/**
 * Artifact actions whose result the operator reads: listings, comments, data,
 * and where a downloaded file was saved. Any other result, such as a
 * quickstart's or a publish's, is written for the model, and a read returns
 * the page's raw HTML.
 */
const ARTIFACT_OPERATOR_OUTPUT = new Set([
  "list", "comments", "read_db", "list_files", "list_assets", "read_file", "read_asset",
]);

/**
 * Whether a successful artifact call's row shows the result text: when the
 * text is for the operator, or when the result does not confirm what the
 * row says. A publish, read or open with no readable page keeps the text that
 * names it, and a delete keeps it unless the result says it deleted.
 */
export function claudeArtifactShowsOutput(action: string, result: unknown): boolean {
  if (ARTIFACT_OPERATOR_OUTPUT.has(action)) return true;
  if (action === "publish" || action === "read") return !artifactPage(action, result);
  if (action === "open") return !artifactOpenPage(result);
  if (action === "delete") return !artifactDeletedTarget(result);
  return false;
}

/**
 * The row of an artifact call Claude Code answered, including structured
 * `artifact` metadata parsed against `ArtifactOutput` for the turn-end card,
 * Details › Changes › Artifacts, and rich work-row formatting.
 */
export function claudeArtifactResult(
  detail: AppServerThreadActivityDetail,
  action: string,
  result: unknown,
  input?: Record<string, unknown>,
): AppServerThreadActivityDetail | undefined {
  const record = resultRecord(result);
  if (!record) return undefined;

  if (action === "publish" && isPublishOutput(record)) {
    const url = httpsArtifactUrl(record.url);
    if (!url) return undefined;
    const unchanged = record.unchanged === true;
    const updated = !unchanged && record.updated === true;
    const change: AppServerThreadArtifactDetail["change"] =
      unchanged ? "unchanged" : updated ? "updated" : "created";
    const id = normalizeArtifactId(stringField(record, "artifact_id")) ?? extractCodeArtifactUuid(url);
    const version = formatArtifactVersion(stringOrNumberField(record, "version"));
    const title = stringField(record, "title")
      ?? (input ? stringField(input, "title") ?? htmlFileBasename(stringField(input, "file_path")) : undefined);
    const page = publishedArtifactPage(input, title);
    const pageName = page?.name;
    const pageUrl = artifactPageUrl(url, page, input);
    const artifact: AppServerThreadArtifactDetail = {
      ...(id ? { id } : {}),
      url: pageUrl,
      ...(title ? { title } : {}),
      ...(version ? { version } : {}),
      change,
      ...(pageName ? { pageName } : {}),
    };
    let label: string;
    if (unchanged) {
      label = title ? `Published ${title} · no changes` : "Published an artifact · no changes";
    } else if (updated) {
      const base = title ? `Updated ${title}` : "Updated an artifact";
      label = [base, version, pageName].filter(Boolean).join(" · ");
    } else if (title) {
      label = [`Published ${title}`, pageName].filter(Boolean).join(" · ");
    } else {
      label = detail.label;
    }
    return { ...detail, url: pageUrl, label, artifact };
  }

  if (action === "read" && isReadOutput(record)) {
    const page = resultRecord(record.read);
    const url = httpsArtifactUrl(page?.url);
    if (!page || !url) return undefined;
    const id = normalizeArtifactId(stringField(record, "artifact_id") ?? stringField(page, "artifact_id"))
      ?? extractCodeArtifactUuid(url);
    const title = stringField(page, "title") ?? (input ? stringField(input, "title") : undefined);
    const artifact: AppServerThreadArtifactDetail = {
      ...(id ? { id } : {}),
      url,
      ...(title ? { title } : {}),
      change: "read",
    };
    return { ...detail, url, ...(title ? { label: `Read ${title}` } : {}), artifact };
  }

  if (action === "open") {
    const page = artifactOpenPage(record);
    if (!page) return undefined;
    const title = page.title ?? (input ? stringField(input, "title") : undefined);
    const artifact: AppServerThreadArtifactDetail = {
      ...(page.id ? { id: page.id } : {}),
      url: page.url,
      ...(title ? { title } : {}),
      change: "opened",
    };
    return { ...detail, url: page.url, label: title ? `Opened ${title}` : "Opened an artifact", artifact };
  }

  if (action === "delete") {
    const deleted = artifactDeletedTarget(record);
    if (!deleted || (!deleted.url && !deleted.id)) return undefined;
    const title = deleted.title ?? (input ? stringField(input, "title") : undefined);
    const artifact: AppServerThreadArtifactDetail = {
      ...(deleted.id ? { id: deleted.id } : {}),
      url: deleted.url ?? "",
      ...(title ? { title } : {}),
      change: "deleted",
    };
    const { url: _droppedUrl, ...withoutUrl } = detail;
    return { ...withoutUrl, label: title ? `Deleted ${title}` : "Deleted an artifact", artifact };
  }

  const touched = artifactTouchedTarget(action, record);
  if (touched) {
    const artifact: AppServerThreadArtifactDetail = {
      ...(touched.id ? { id: touched.id } : {}),
      url: touched.url,
      ...(touched.title ? { title: touched.title } : {}),
      change: "touched",
    };
    return { ...detail, artifact };
  }

  return undefined;
}

/**
 * Names what a call of one of Claude Code's own file, web and artifact tools
 * reads or changes. Other tools keep the generic row with their input.
 */
export function claudeToolDetail(params: {
  id: string; name: string; input: Record<string, unknown>; status: ActivityStatus;
}): AppServerThreadActivityDetail | undefined {
  const { id, input, status } = params;
  const file = stringField(input, "file_path") ?? stringField(input, "notebook_path");
  switch (params.name) {
    case "Read":
      return file ? { id, kind: "read", label: `Read ${path.basename(file)}`, path: file, status } : undefined;
    case "Glob": {
      const pattern = stringField(input, "pattern");
      return pattern ? { id, kind: "read", label: `Listed ${pattern}${inPath(input)}`, status } : undefined;
    }
    case "Grep": {
      const pattern = stringField(input, "pattern");
      return pattern ? { id, kind: "read", label: `Searched for ${pattern}${inPath(input)}`, status } : undefined;
    }
    case "WebSearch": {
      const query = stringField(input, "query");
      return query ? { id, kind: "read", label: `Searched the web for ${query}`, status } : undefined;
    }
    case "WebFetch": {
      const url = stringField(input, "url");
      return url ? { id, kind: "read", label: `Fetched ${url}`, url, status } : undefined;
    }
    case "Edit":
    case "NotebookEdit":
      return file ? { id, kind: "write", label: `Edited ${path.basename(file)}`, path: file, status } : undefined;
    case "Write":
      return file ? { id, kind: "write", label: `Wrote ${path.basename(file)}`, path: file, status } : undefined;
    default:
      return CLAUDE_ARTIFACT_TOOLS.has(params.name) ? claudeArtifactDetail(params) : undefined;
  }
}

type StructuredHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };

function readHunks(value: unknown): StructuredHunk[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const hunks = value.filter((hunk): hunk is StructuredHunk => Boolean(hunk) && typeof hunk === "object"
    && ["oldStart", "oldLines", "newStart", "newLines"].every((key) => typeof (hunk as Record<string, unknown>)[key] === "number")
    && Array.isArray((hunk as { lines?: unknown }).lines));
  return hunks.length === value.length ? hunks : undefined;
}

/**
 * The unified diff of a successful Edit or Write, from the structured patch
 * in its tool result. A new file whose patch is empty diffs its content.
 */
export function claudeFileDiff(result: unknown, cwd: string): { diff: string; fileDiff: AppServerThreadFileDiff } | undefined {
  if (!result || typeof result !== "object") return undefined;
  const record = result as Record<string, unknown>;
  const filePath = typeof record.filePath === "string" ? record.filePath : undefined;
  let hunks = readHunks(record.structuredPatch);
  if (!filePath || !hunks) return undefined;
  const created = record.type === "create";
  if (created && hunks.length === 0 && typeof record.content === "string") {
    const lines = record.content.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
    hunks = [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map((line) => `+${line}`) }];
  }
  if (hunks.length === 0) return undefined;
  return renderUnifiedFileDiff({ name: unifiedDiffFileName(filePath, cwd), created, hunks });
}

/**
 * A turn's edits as one diff with one section per file, the shape of a
 * cumulative turn diff. Repeat edits of a file append their hunks to its
 * section, so the live Edited Files row counts files, not edits.
 */
export function claudeTurnDiff(diffs: readonly string[]): string {
  const files = new Map<string, string[]>();
  for (const diff of diffs) {
    // claudeFileDiff writes three header lines, then the hunks.
    const lines = diff.split("\n");
    const section = files.get(lines[0]);
    if (section) section.push(...lines.slice(3));
    else files.set(lines[0], lines);
  }
  return [...files.values()].map((lines) => lines.join("\n")).join("\n");
}

/** The steps of a TodoWrite call, as a plan. */
export function claudeTodoSteps(input: unknown): AppServerThreadPlanStep[] | undefined {
  const todos = input && typeof input === "object" ? (input as { todos?: unknown }).todos : undefined;
  if (!Array.isArray(todos)) return undefined;
  return todos.flatMap((todo): AppServerThreadPlanStep[] => {
    if (!todo || typeof todo !== "object") return [];
    const { content, status } = todo as { content?: unknown; status?: unknown };
    if (typeof content !== "string" || !content.trim()) return [];
    return [{
      step: content,
      status: status === "completed" || status === "in_progress" ? status : "pending",
    }];
  });
}

/** The media type a base64 image's leading bytes name, for a block that omits it. */
function sniffBase64ImageType(data: string): string | undefined {
  if (data.startsWith("iVBORw0KGgo")) return "image/png";
  if (data.startsWith("/9j/")) return "image/jpeg";
  if (data.startsWith("R0lGOD")) return "image/gif";
  if (data.startsWith("UklGR")) return "image/webp";
  return undefined;
}

function claudeImageBlockPart(block: Record<string, unknown>, alt: string): AppServerThreadImagePart | undefined {
  const source = block.source as Record<string, unknown> | undefined;
  if (!source || typeof source !== "object") return undefined;
  if (source.type === "url" && typeof source.url === "string") {
    const url = normalizeSafeToolImageUrl(source.url, { allowInsecureHttp: false });
    return url && url.toLowerCase().startsWith("https://")
      ? { type: "image", url, alt }
      : undefined;
  }
  if (source.type !== "base64" || typeof source.data !== "string" || !source.data) return undefined;
  const data = source.data.replace(/\s+/gu, "");
  const declared = typeof source.media_type === "string" ? source.media_type.trim().toLowerCase() : undefined;
  const mediaType = declared && MCP_RESOURCE_IMAGE_MIME_TYPES.has(declared)
    ? declared
    : sniffBase64ImageType(data);
  const dataUrl = buildValidatedBase64ImageDataUrl(mediaType, data);
  return dataUrl ? { type: "image", url: dataUrl, alt } : undefined;
}

/**
 * Splits a tool result's content into the text the row shows and the images
 * it draws. Claude's replies carry no images of their own: a picture reaches
 * the transcript as an `image` block of a tool result, as when Read opens a
 * PNG or an MCP tool returns a screenshot. Other blocks stay as JSON.
 */
export function claudeToolResultContent(content: unknown, alt: string): {
  text: string; images: AppServerThreadImagePart[];
} {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: content === undefined ? "" : JSON.stringify(content), images: [] };
  const text: string[] = [];
  const images: AppServerThreadImagePart[] = [];
  for (const block of content as unknown[]) {
    const record = block && typeof block === "object" ? block as Record<string, unknown> : undefined;
    if (record?.type === "text" && typeof record.text === "string") {
      text.push(record.text);
      continue;
    }
    // ToolSearch answers with the tools it loaded.
    if (record?.type === "tool_reference" && typeof record.tool_name === "string") {
      text.push(claudeToolIdentifier(record.tool_name).identifier);
      continue;
    }
    const image = record?.type === "image" ? claudeImageBlockPart(record, alt) : undefined;
    if (image) images.push(image);
    else text.push(JSON.stringify(block));
  }
  return { text: text.join("\n"), images };
}

const CLAUDE_RESULT_BLOCK_TYPES = new Set(["text", "image", "tool_reference", "document", "search_result"]);

/**
 * A saved output, split as `claudeToolResultContent` splits a live one.
 * Rows saved before images were drawn kept a non-string result as its JSON.
 */
export function claudeSavedToolOutput(markdown: string | undefined, alt: string): {
  text: string; images: AppServerThreadImagePart[];
} {
  if (!markdown?.startsWith("[{\"type\":")) return { text: markdown ?? "", images: [] };
  try {
    const blocks: unknown = JSON.parse(markdown);
    const isResult = Array.isArray(blocks) && blocks.every((block) => block && typeof block === "object"
      && CLAUDE_RESULT_BLOCK_TYPES.has((block as { type?: unknown }).type as string));
    return isResult ? claudeToolResultContent(blocks, alt) : { text: markdown, images: [] };
  } catch {
    return { text: markdown, images: [] };
  }
}

/** The name a tool row shows. Claude names an MCP tool `mcp__<server>__<tool>`. */
export function claudeToolIdentifier(name: string): { identifier: string; mcp: boolean } {
  const match = /^mcp__(.+?)__(.+)$/u.exec(name);
  return match
    ? { identifier: formatToolIdentifier(match[1], match[2]), mcp: true }
    : { identifier: name, mcp: false };
}

/**
 * A call of an MCP tool, or of another tool without a row of its own: named,
 * with its arguments and result inside, as Codex shows the same calls.
 */
export function claudeToolCallDetail(params: {
  id: string; name: string; input: Record<string, unknown>; status: ActivityStatus;
  output?: string; images?: AppServerThreadImagePart[];
}): AppServerThreadActivityDetail {
  const { identifier, mcp } = claudeToolIdentifier(params.name);
  return {
    id: params.id, kind: "command", label: mcp ? `Used MCP ${identifier}` : identifier,
    command: {
      displayCommand: formatToolInvocation(identifier, params.input), rawCommand: identifier, source: "tool",
      ...(params.output ? { output: params.output } : {}),
    },
    ...(params.images?.length ? { images: params.images } : {}),
    status: params.status,
  };
}

/** The arguments a tool row was built with: its invocation after the name line. */
export function claudeToolCallArguments(detail: AppServerThreadActivityDetail): Record<string, unknown> | undefined {
  const command = detail.command;
  if (command?.source !== "tool" || command.rawCommand === undefined) return undefined;
  const json = command.displayCommand.slice(command.rawCommand.length + 1);
  try {
    const value: unknown = json ? JSON.parse(json) : undefined;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** A shell command the row ran. A tool row's command names a tool instead. */
export function claudeShellCommand(detail: AppServerThreadActivityDetail | undefined): string | undefined {
  return detail?.command?.source === "tool" ? undefined : detail?.command?.rawCommand;
}
