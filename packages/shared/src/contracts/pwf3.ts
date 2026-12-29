export const PWF3_MAGIC = 0x50574633;
export const PWF3_THREADS_CORE = 0x0002;
export const PWF3_VERSION = 3;
export const PWF3_HEADER_BYTES = 16;
export const PWF3_PRE_AUTH_BYTES = 4096;
export const PWF3_REKEY_RECORDS = 2 ** 24;

export const Pwf3Lane = {
  Control: 1,
  InteractiveRpc: 2,
  EventStream: 3,
  RealtimeIo: 4,
  BulkBlob: 5,
} as const;
export type Pwf3Lane = typeof Pwf3Lane[keyof typeof Pwf3Lane];

export const Pwf3Flag = {
  END_STREAM: 1,
  COMPRESSED_ZSTD: 2,
  HAS_ROUTE_HOP: 4,
} as const;
export type Pwf3Flag = typeof Pwf3Flag[keyof typeof Pwf3Flag];

export const Pwf3FrameType = {
  Control: {
    HELLO: 0x01,
    HELLO_ACK: 0x02,
    PING: 0x03,
    PONG: 0x04,
    ERROR: 0x05,
    WINDOW_UPDATE: 0x06,
    KEY_UPDATE: 0x07,
    PEER_DIR_DELTA: 0x08,
    CLOSE: 0x09,
    GRANT_RENEW: 0x0A,
    SESSION_ROLE: 0x0B,
    CARRIER_SIGNAL: 0x0C,
  },
  InteractiveRpc: {
    RPC_REQ: 0x01,
    RPC_OK: 0x02,
    RPC_ERR: 0x03,
    RPC_CANCEL: 0x04,
    RPC_STREAM_ITEM: 0x05,
  },
  EventStream: {
    EVENT_BATCH: 0x01,
    SUB_OPEN: 0x02,
    SUB_ACK: 0x03,
    SUB_CLOSE: 0x04,
    SUB_RESET: 0x05,
  },
  RealtimeIo: {
    PTY_DATA: 0x01,
    PTY_RESIZE: 0x02,
    TCP_OPEN: 0x03,
    TCP_DATA: 0x04,
    TCP_CLOSE: 0x05,
    PTY_RESET: 0x06,
    CONNECT: 0x07,
  },
  BulkBlob: {
    BLOB_OPEN: 0x01,
    BLOB_CHUNK: 0x02,
    BLOB_ACK: 0x03,
    STREAM_BARRIER: 0x04,
    BLOB_ABORT: 0x05,
  },
} as const satisfies Record<keyof typeof Pwf3Lane, Record<string, number>>;

export const Pwf3CoreFeature = {
  CORE_ZSTD: 1n,
  CORE_ID_TABLE: 2n,
  CORE_COLLECTION_DELTA: 4n,
  CORE_PEER_DIR_DELTA: 8n,
  CORE_PQ_MLKEM768: 16n,
  CORE_RPC_CANCEL: 32n,
  CORE_BULK_RESUME: 64n,
  CORE_STREAM_RELAY: 128n,
  CORE_NATIVE: 256n,
  CORE_CARRIER_UPGRADE: 512n,
  // Independent Lane 5 credit and safe-integer file.push result sizes.
  CORE_BULK_WINDOW: 1024n,
  // Optional thread.describe inspection request and corresponding owner evidence.
  CORE_THREAD_INSPECTION: 2048n,
  // Optional bounded text viewport, independent of full replay support.
  CORE_HISTORY_WINDOW: 4096n,
  // Native use of the existing join-at-admission choice on computer links.
  CORE_JOIN_RUNNING: 8192n,
  /** Optional viewer operations with explicit phone permissions on both legs. */
  CORE_PHONE_OPERATIONS: 16384n,
} as const;
export const PWF3_CORE_FEATURE_MASK = 32767n;
export type Pwf3CoreFeature = typeof Pwf3CoreFeature[keyof typeof Pwf3CoreFeature];

export const Pwf3PeerRole = { client: 1, owner: 2, gateway: 3, dual: 4 } as const;
export type Pwf3PeerRole = typeof Pwf3PeerRole[keyof typeof Pwf3PeerRole];
export const Pwf3ProfileId = {
  NAVIGATION: 1, THREADS_CORE: 2, THREAD_TODOS: 3, THREAD_DEPENDENCIES: 4,
  WORKSPACE_GIT: 5, SCHEDULED_ACTIONS: 6, MESSAGING: 7, FACTORY: 8,
  RESEARCH: 9, REALTIME_PTY: 10, REALTIME_TCP: 11, RESOURCE_CHECKOUTS: 12, CONNECT: 13,
} as const;
export type Pwf3ProfileId = typeof Pwf3ProfileId[keyof typeof Pwf3ProfileId];

// CONNECT v6 changed only the phone dashboard. The other revisions below
// gate routed calls or a phone's direct link to the gateway.
export const Pwf3ConnectVersion = {
  threads: 5, actions: 7, link: 8, images: 9, launch: 10, inbox: 11, steer: 12, pictures: 13, activity: 14, voice: 15, reopen: 16,
  viewer: 17, starts: 18,
} as const;
// Voice terminates on the paired gateway. Desktop links only carry the
// operations that a gateway may forward to another owner.
export const PWF3_CONNECT_DESKTOP_VERSION = Pwf3ConnectVersion.starts;
export const PWF3_CONNECT_PHONE_VERSION = Pwf3ConnectVersion.starts;
export const PWF3_CONNECT_NAVIGATION_VERSION = 5;
export const PWF3_GIT_WORKSPACE_VERSION = 2;

export const Pwf3GrantScope = {
  SCOPE_NAV_READ: 1n,
  SCOPE_TRANSCRIPT_READ: 2n,
  SCOPE_THREAD_OPERATE: 4n,
  SCOPE_THREAD_MANAGE: 8n,
  SCOPE_GIT_READ: 16n,
  SCOPE_GIT_WRITE: 32n,
  SCOPE_PTY_OPERATE: 64n,
  SCOPE_TCP_FORWARD: 128n,
  SCOPE_BLOB_READ: 256n,
  SCOPE_BLOB_WRITE: 512n,
  SCOPE_FACTORY_OPERATE: 1024n,
  SCOPE_MESSAGING_MANAGE: 2048n,
  SCOPE_PEER_ADMIN: 4096n,
} as const;
export type Pwf3GrantScope = typeof Pwf3GrantScope[keyof typeof Pwf3GrantScope];

export const Pwf3CollectionId = {
  THREAD_LIST: 0x0001,
  PROJECT_DIRS: 0x0002,
  WORKSPACE_DIRS: 0x0003,
  WORKSPACE_BRANCHES: 0x0004,
  WORKSPACE_COMMITS: 0x0005,
  THREAD_QUEUE: 0x0006,
  THREAD_PRS: 0x0007,
  THREAD_SUBAGENTS: 0x0008,
  THREAD_AUDIT_LOGS: 0x0009,
  SCHEDULED_ACTIONS: 0x000A,
  THREAD_TODOS: 0x000B,
  THREAD_DEPENDENCIES: 0x000C,
  PEER_DIRECTORY: 0x000D,
} as const;
export type Pwf3CollectionId = typeof Pwf3CollectionId[keyof typeof Pwf3CollectionId];

export const WireErrorCode = {
  ERR_PROTOCOL_VIOLATION: 0x0101,
  ERR_UNSUPPORTED_VERSION: 0x0102,
  ERR_FRAME_TOO_LARGE: 0x0103,
  ERR_DEADLINE_EXCEEDED: 0x0104,
  ERR_CANCELLED: 0x0105,
  ERR_FLOW_CONTROL_EXCEEDED: 0x0106,
  ERR_AUTH_FAILED: 0x0201,
  ERR_SCOPE_DENIED: 0x0202,
  ERR_PEER_REVOKED: 0x0203,
  ERR_RATE_LIMITED: 0x0204,
  ERR_LINK_ORIGIN_FENCED: 0x0205,
  ERR_PEER_OFFLINE: 0x0301,
  ERR_PEER_DISCONNECTED: 0x0302,
  ERR_PROFILE_UNSUPPORTED: 0x0303,
  ERR_OVERLOADED_BUSY: 0x0304,
  ERR_CURSOR_EXPIRED: 0x0401,
  ERR_ITEM_TOO_LARGE: 0x0402,
  ERR_ANCHOR_NOT_FOUND: 0x0403,
  ERR_INVALID_REQUEST: 0x0404,
  ERR_RESOURCE_NOT_FOUND: 0x0405,
  ERR_CONFLICT: 0x0406,
  ERR_INTERNAL: 0x0501,
  ERR_BACKEND_UNAVAILABLE: 0x0502,
  ERR_STORAGE_IO: 0x0503,
  ERR_UPGRADE_REQUIRED: 0x0504,
} as const;
export type WireErrorCode = typeof WireErrorCode[keyof typeof WireErrorCode];

export const wireRetryable = {
  [WireErrorCode.ERR_PROTOCOL_VIOLATION]: false,
  [WireErrorCode.ERR_UNSUPPORTED_VERSION]: false,
  [WireErrorCode.ERR_FRAME_TOO_LARGE]: false,
  [WireErrorCode.ERR_DEADLINE_EXCEEDED]: true,
  [WireErrorCode.ERR_CANCELLED]: false,
  [WireErrorCode.ERR_FLOW_CONTROL_EXCEEDED]: false,
  [WireErrorCode.ERR_AUTH_FAILED]: false,
  [WireErrorCode.ERR_SCOPE_DENIED]: false,
  [WireErrorCode.ERR_PEER_REVOKED]: false,
  [WireErrorCode.ERR_RATE_LIMITED]: true,
  [WireErrorCode.ERR_LINK_ORIGIN_FENCED]: false,
  [WireErrorCode.ERR_PEER_OFFLINE]: true,
  [WireErrorCode.ERR_PEER_DISCONNECTED]: true,
  [WireErrorCode.ERR_PROFILE_UNSUPPORTED]: false,
  [WireErrorCode.ERR_OVERLOADED_BUSY]: true,
  [WireErrorCode.ERR_CURSOR_EXPIRED]: true,
  [WireErrorCode.ERR_ITEM_TOO_LARGE]: false,
  [WireErrorCode.ERR_ANCHOR_NOT_FOUND]: false,
  [WireErrorCode.ERR_INVALID_REQUEST]: false,
  [WireErrorCode.ERR_RESOURCE_NOT_FOUND]: false,
  [WireErrorCode.ERR_CONFLICT]: true,
  [WireErrorCode.ERR_INTERNAL]: true,
  [WireErrorCode.ERR_BACKEND_UNAVAILABLE]: true,
  [WireErrorCode.ERR_STORAGE_IO]: true,
  [WireErrorCode.ERR_UPGRADE_REQUIRED]: false,
} as const satisfies Record<WireErrorCode, boolean>;

export interface WireError {
  readonly code: WireErrorCode;
  readonly retryable: boolean;
  readonly retry_after_ms?: number;
  readonly detail_code?: number;
  readonly message?: string;
}

export type Pwf3IpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WireError };

export type DetCbor = null | boolean | string | number | bigint | Uint8Array
  | readonly DetCbor[] | ReadonlyMap<number, DetCbor>;

export const PWF3_LENS_RANGE_VERSION = 12;
export const PWF3_MCP_AUTHORIZATION_FAILURES_VERSION = 13;
export const PWF3_SHORT_LIVED_SERVERS_VERSION = 14;
export const PWF3_LAUNCH_ORIGIN_VERSION = 15;
export const PWF3_EARLIER_TURNS_VERSION = 16;
export const PWF3_THREAD_LIST_WATCH_VERSION = 17;
export const PWF3_PIN_PAGE_VERSION = 18;
export const PWF3_SCHEDULED_RETURN_VERSION = 19;
export const PWF3_LINK_REFUSAL_VERSION = 4;

export interface CollectionRead {
  collection_id: Pwf3CollectionId;
  scope_params: DetCbor;
  cursor?: Uint8Array;
  page_limit?: number;
  anchor_id?: string;
  known_rev?: Uint8Array;
  known_baseline?: { baseline_token: Uint8Array; range_rev: Uint8Array };
  resume_seq?: bigint;
  resume_epoch?: bigint;
  /** Unanchored full lens head only. No client offsets or cursors. */
  known_range?: readonly { page_limit: number; baseline_token: Uint8Array; range_rev: Uint8Array }[];
}

export function unsupportedInventoryScope({ collection_id: id, scope_params }: CollectionRead) {
  return scope_params !== null && (id === Pwf3CollectionId.THREAD_LIST
    || id === Pwf3CollectionId.PROJECT_DIRS || id === Pwf3CollectionId.PEER_DIRECTORY);
}

export type DeltaOp<T> =
  | { kind: "Keep"; prior_idx: number }
  | { kind: "Insert"; item: T };

interface WindowMetadata {
  range_rev: Uint8Array;
  next_cursor?: Uint8Array;
}

interface PageMetadata extends WindowMetadata {
  total_hint?: number;
  baseline_token: Uint8Array;
  string_table?: readonly string[];
}

export type CollectionPageResult<T = DetCbor> = {
  collection_rev: Uint8Array;
  resume_seq: bigint;
  metadata?: DetCbor;
  resume_epoch?: bigint;
} & (
  | { kind: "Unchanged" }
  | ({ kind: "RangeUnchanged" } & WindowMetadata)
  | ({ kind: "Page"; items: readonly T[] } & PageMetadata)
  | ({ kind: "Delta"; ops: readonly DeltaOp<T>[] } & PageMetadata)
);

export type CollectionResponse<T = DetCbor> = CollectionPageResult<T> & {
  /** A prefix of the requested continuations, sharing the head's metadata. */
  range_pages?: readonly CollectionPageResult<T>[];
};
