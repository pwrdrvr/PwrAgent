/**
 * File kinds the in-app preview renders instead of opening the OS default.
 *
 * The renderer routes transcript links with this, the main process gates its
 * local read with it, and a federation owner gates file pull with it, so the
 * three checks cannot drift apart. `.env*` files, private keys, and credential
 * files stay out: they hold secrets that a federated peer could pull. Codex
 * session logs and root files stay out too: PwrAgent reads Codex data only
 * through the App Server protocol, so a link to a rollout uses the OS default
 * opener instead.
 *
 * HTML renders in a sandboxed frame with no network access and, unless the
 * operator turns them on, no scripts.
 *
 * A PDF is not a preview kind: see `FileViewerKind`.
 */
export type FilePreviewKind =
  | "markdown"
  | "json"
  | "jsonl"
  | "yaml"
  | "toml"
  | "csv"
  | "tsv"
  | "text"
  | "html"
  | "code";

/**
 * What the Files window can show: every preview kind, plus a PDF. A PDF is
 * kept out of `filePreviewKind` because the text read, the federation file
 * pull, and transcript link routing all gate on that, and none of them may
 * serve one. The viewer reads a PDF only from a thread's retained
 * attachments, through its own owner-side read.
 */
export type FileViewerKind = FilePreviewKind | "pdf";

export const MAX_TEXT_FILE_PREVIEW_BYTES = 2 * 1024 * 1024;

const FILE_VIEWER_KINDS_BY_EXTENSION: Record<string, FileViewerKind> = {
  pdf: "pdf",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  jsonc: "json",
  jsonl: "jsonl",
  ndjson: "jsonl",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  csv: "csv",
  tsv: "tsv",
  txt: "text",
  log: "text",
  html: "html",
  htm: "html",
  // Source code & config files
  ts: "code",
  tsx: "code",
  mts: "code",
  cts: "code",
  js: "code",
  jsx: "code",
  mjs: "code",
  cjs: "code",
  py: "code",
  pyi: "code",
  rs: "code",
  go: "code",
  java: "code",
  kt: "code",
  kts: "code",
  scala: "code",
  groovy: "code",
  c: "code",
  cc: "code",
  cpp: "code",
  cxx: "code",
  h: "code",
  hh: "code",
  hpp: "code",
  hxx: "code",
  m: "code",
  mm: "code",
  cs: "code",
  rb: "code",
  php: "code",
  pl: "code",
  lua: "code",
  ex: "code",
  exs: "code",
  hs: "code",
  zig: "code",
  swift: "code",
  r: "code",
  dart: "code",
  sh: "code",
  bash: "code",
  zsh: "code",
  fish: "code",
  ps1: "code",
  css: "code",
  scss: "code",
  sass: "code",
  less: "code",
  xml: "code",
  svg: "code",
  vue: "code",
  svelte: "code",
  astro: "code",
  mdx: "code",
  sql: "code",
  graphql: "code",
  gql: "code",
  proto: "code",
  prisma: "code",
  ini: "code",
  cfg: "code",
  conf: "code",
  properties: "code",
  dockerfile: "code",
  mk: "code",
  cmake: "code",
  nix: "code",
  tf: "code",
  diff: "code",
  patch: "code",
  tex: "code",
  rst: "code",
};

const FILE_PREVIEW_KINDS_BY_NAME: Record<string, FilePreviewKind> = {
  makefile: "code",
  gnumakefile: "code",
  dockerfile: "code",
  containerfile: "code",
  gemfile: "code",
  rakefile: "code",
  justfile: "code",
  procfile: "code",
  vagrantfile: "code",
  ".gitignore": "code",
  ".gitattributes": "code",
  ".editorconfig": "code",
  ".dockerignore": "code",
};

const DENIED_SECRET_EXTENSIONS = new Set([
  "pem",
  "key",
  "p12",
  "pfx",
  "jks",
  "keystore",
  "p8",
  "ppk",
  "kdbx",
  "age",
  "gpg",
  "asc",
  "ovpn",
  "tfvars",
  "env",
]);

const DENIED_SECRET_FILE_NAMES = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pgpass",
  ".my.cnf",
  ".htpasswd",
  ".dockercfg",
  ".credentials.json",
  "credentials.json",
  "service-account.json",
  "service_account.json",
  "settings-secrets.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.toml",
  "master.key",
]);

const DENIED_SECRET_DIRECTORIES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
]);

const FILE_VIEWER_KIND_LABELS: Record<FileViewerKind, string> = {
  pdf: "PDF",
  markdown: "Markdown",
  json: "JSON",
  jsonl: "JSON Lines",
  yaml: "YAML",
  toml: "TOML",
  csv: "CSV",
  tsv: "TSV",
  text: "text",
  html: "HTML",
  code: "code",
};

function ownLookup<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function normalizePreviewPathSegments(rawSegments: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < rawSegments.length; index += 1) {
    const segment = rawSegments[index]!;
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (normalized.length > 0 && normalized[normalized.length - 1] !== "..") {
        // Preserve Windows drive prefixes such as `C:`.
        const previous = normalized[normalized.length - 1]!;
        if (!(normalized.length === 1 && /^[a-z]:$/i.test(previous))) {
          normalized.pop();
        }
      } else {
        normalized.push("..");
      }
      continue;
    }
    normalized.push(segment);
  }
  return normalized;
}

export function filePreviewKind(filePath: string): FilePreviewKind | undefined {
  const kind = fileViewerKind(filePath);
  return kind === "pdf" ? undefined : kind;
}

/** `filePreviewKind`, plus "pdf"; the same secret and Codex denylist applies. */
export function fileViewerKind(filePath: string): FileViewerKind | undefined {
  if (!filePath || filePath.includes("\0") || /[\\/]$/.test(filePath)) {
    return undefined;
  }
  const rawSegments = filePath.split(/[\\/]/);
  const rawBaseName = rawSegments[rawSegments.length - 1] ?? "";
  if (!rawBaseName || rawBaseName === "." || rawBaseName === "..") {
    return undefined;
  }
  const normalizedSegments = normalizePreviewPathSegments(rawSegments);
  const normalizedBaseName = normalizedSegments[normalizedSegments.length - 1] ?? "";
  if (!normalizedBaseName || normalizedBaseName === "." || normalizedBaseName === "..") {
    return undefined;
  }
  const baseName = normalizedBaseName.toLowerCase();

  // Security denylist runs unconditionally before any allowlist lookup so no
  // extension, basename, casing, traversal segment, or Windows ADS stream can
  // make a secret or Codex session log previewable.
  if (
    isCodexSessionLogPath(filePath, normalizedSegments)
    || isDeniedSecretPath(rawSegments, normalizedSegments, baseName)
  ) {
    return undefined;
  }

  const byName = ownLookup(FILE_PREVIEW_KINDS_BY_NAME, baseName);
  if (byName) {
    return byName;
  }

  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < baseName.length - 1) {
    const extension = baseName.slice(dotIndex + 1);
    const byExtension = ownLookup(FILE_VIEWER_KINDS_BY_EXTENSION, extension);
    if (byExtension) {
      return byExtension;
    }
  }

  if (baseName.startsWith("dockerfile.") || baseName.startsWith("makefile.")) {
    return "code";
  }

  return undefined;
}

function isDeniedSecretBaseName(candidate: string): boolean {
  if (!candidate) {
    return false;
  }
  if (
    candidate.startsWith(".env")
    || candidate.endsWith(".env")
    || candidate.includes(".env.")
  ) {
    return true;
  }
  if (DENIED_SECRET_FILE_NAMES.has(candidate)) {
    return true;
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.|$)/i.test(candidate)) {
    return true;
  }
  const dotIndex = candidate.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < candidate.length - 1) {
    const extension = candidate.slice(dotIndex + 1);
    if (DENIED_SECRET_EXTENSIONS.has(extension)) {
      return true;
    }
  }
  if (/\.(?:pem|key|p12|pfx|jks|keystore|p8|ppk|kdbx|age|gpg|asc|ovpn|tfvars)\./i.test(candidate)) {
    return true;
  }
  return false;
}

function isDeniedSecretPath(
  rawSegments: readonly string[],
  normalizedSegments: readonly string[],
  baseName: string,
): boolean {
  for (let index = 0; index < rawSegments.length - 1; index += 1) {
    if (DENIED_SECRET_DIRECTORIES.has(rawSegments[index]!.toLowerCase())) {
      return true;
    }
  }
  for (let index = 0; index < normalizedSegments.length - 1; index += 1) {
    if (DENIED_SECRET_DIRECTORIES.has(normalizedSegments[index]!.toLowerCase())) {
      return true;
    }
  }
  if (isDeniedSecretBaseName(baseName)) {
    return true;
  }
  // Guard Windows NTFS Alternate Data Streams such as `credentials.json:fake.ts`
  // or `server.key:fake.ts` by checking the host filename before `:`.
  const colonIndex = baseName.indexOf(":");
  if (colonIndex > 0 && isDeniedSecretBaseName(baseName.slice(0, colonIndex))) {
    return true;
  }
  return false;
}

function isCodexSessionLogPath(
  filePath: string,
  normalizedSegments: readonly string[],
): boolean {
  // Codex worktrees also live under ~/.codex, so match its session folders,
  // credential folder, and the files at its root (history.jsonl,
  // session_index.jsonl, auth.json, .credentials.json). Check both raw and
  // normalized segments so `.codex/./auth.json`, `.codex//auth.json`, and
  // `.codex/worktrees/../auth.json` stay excluded.
  if (
    /(?:^|[\\/])\.codex[\\/](?:(?:archived_)?sessions[\\/]|secrets[\\/]|[^\\/]+$)/i.test(filePath)
    || /(?:^|[\\/])rollout-[^\\/]*$/i.test(filePath)
  ) {
    return true;
  }
  const baseName = normalizedSegments[normalizedSegments.length - 1]?.toLowerCase() ?? "";
  if (baseName.startsWith("rollout-")) {
    return true;
  }
  for (let index = 0; index < normalizedSegments.length - 1; index += 1) {
    if (normalizedSegments[index]!.toLowerCase() !== ".codex") {
      continue;
    }
    const next = normalizedSegments[index + 1]?.toLowerCase();
    const remaining = normalizedSegments.length - 1 - index;
    if (
      remaining === 1
      || next === "sessions"
      || next === "archived_sessions"
      || next === "secrets"
    ) {
      return true;
    }
  }
  return false;
}

export function isFilePreviewPath(filePath: string): boolean {
  return filePreviewKind(filePath) !== undefined;
}

/** A short name for the kind, as used in "Copy JSON" or "Copy text". */
export function filePreviewKindLabel(kind: FileViewerKind): string {
  return FILE_VIEWER_KIND_LABELS[kind];
}
