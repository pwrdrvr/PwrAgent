import { Buffer } from "node:buffer";
import type {
  RemoteProjectAction,
  RemoteProjectLocation,
  RemoteProjectRequest,
  RemoteProjectRequests,
} from "@pwragent/shared/contracts/remote-projects";

export const REMOTE_PROJECT_MAX_PATH_BYTES = 4096;
const MAX_SEGMENTS = 48;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i;

export const REMOTE_PROJECT_STAGING_PREFIX = ".pwragent-clone-";

export function isRemoteProjectFolderName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 255
    && !/[<>:"/\\|?*\p{Cc}]/u.test(value) && !/[. ]$/.test(value)
    && value.toLowerCase() !== ".git" && !value.toLowerCase().startsWith(REMOTE_PROJECT_STAGING_PREFIX)
    && !WINDOWS_DEVICE.test(value.split(".")[0]!.trimEnd());
}

export function remoteProjectGitUrl(value: unknown): URL {
  // Validate the wire spelling before URL normalization can remove dot segments,
  // whitespace, or an escaped separator. Git receives only the resulting HTTPS URL.
  if (typeof value !== "string" || value.length > 2048
    || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[a-z0-9_.-]+){2,}\/?(?![\s\S])/i.test(value)
    || value.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Enter an HTTPS Git repository URL without credentials.");
  }
  try {
    const url = new URL(value);
    if (!url.hostname.includes(".") || url.hostname.endsWith(".")) throw new Error();
    return url;
  } catch {
    throw new Error("Enter a valid HTTPS Git repository URL.");
  }
}

export function isRemoteProjectBranch(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_@][a-z0-9_.@/-]{0,254}(?![\s\S])/i.test(value)
    && value !== "@" && value !== "HEAD" && !value.includes("..") && !value.endsWith(".")
    && value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

const REQUEST_FIELDS = {
  listRoots: { action: true },
  browse: { action: true, location: true, filter: true },
  register: { action: true, location: true },
  clone: { action: true, root: true, url: true, branch: true, folderName: true, requestId: true },
  cancelClone: { action: true, requestId: true },
} satisfies { [A in RemoteProjectAction]: Record<keyof RemoteProjectRequests[A], true> };

const LOCATION_FIELDS = { root: true, segments: true } satisfies Record<keyof RemoteProjectLocation, true>;

function record(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid remote project request.");
  }
  return raw as Record<string, unknown>;
}

function assertFields(input: Record<string, unknown>, fields: object): void {
  if (Object.keys(input).some((key) => !Object.hasOwn(fields, key))) {
    throw new Error("Invalid remote project request fields.");
  }
}

function rootPath(value: unknown): string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value) > REMOTE_PROJECT_MAX_PATH_BYTES
    || /\p{Cc}/u.test(value)) throw new Error("Choose an allowed project root.");
  return value;
}

function location(raw: unknown): RemoteProjectLocation {
  const input = record(raw);
  assertFields(input, LOCATION_FIELDS);
  const root = rootPath(input.root);
  const segments = input.segments;
  if (!Array.isArray(segments) || segments.length > MAX_SEGMENTS || ![...segments].every(isRemoteProjectFolderName)
    || Buffer.byteLength(root) + Buffer.byteLength(segments.join("/")) + 1 > REMOTE_PROJECT_MAX_PATH_BYTES) {
    throw new Error("Choose a folder inside an allowed project root.");
  }
  return { root, segments };
}

function cloneRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9-]{1,64}(?![\s\S])/i.test(value)) throw new Error("Invalid clone request ID.");
  return value;
}

export function parseRemoteProjectRequest(action: RemoteProjectAction, raw: unknown): RemoteProjectRequest {
  if (!Object.hasOwn(REQUEST_FIELDS, action)) throw new Error("Invalid remote project request.");
  const input = record(raw);
  assertFields(input, REQUEST_FIELDS[action]);
  if (input.action !== action) throw new Error("Invalid remote project action.");
  switch (action) {
    case "listRoots":
      return { action };
    case "browse": {
      const { filter } = input;
      if (filter !== undefined && (typeof filter !== "string" || filter.length > 255 || /\p{Cc}/u.test(filter))) {
        throw new Error("Enter a shorter folder filter.");
      }
      return { action, location: location(input.location), ...(filter ? { filter } : {}) };
    }
    case "register":
      return { action, location: location(input.location) };
    case "cancelClone":
      return { action, requestId: cloneRequestId(input.requestId) };
    case "clone": {
      const { branch, folderName, requestId } = input;
      if (branch !== undefined && !isRemoteProjectBranch(branch)) throw new Error("Enter a valid Git branch name.");
      if (folderName !== undefined && !isRemoteProjectFolderName(folderName)) throw new Error("Enter a valid destination folder name.");
      return {
        action, root: rootPath(input.root), url: remoteProjectGitUrl(input.url).href,
        requestId: cloneRequestId(requestId), ...(branch === undefined ? {} : { branch }), ...(folderName === undefined ? {} : { folderName }),
      };
    }
  }
}
