# PwrAgent Federation & Navigation Protocol v3 (`PWF3`) — Normative Specification

```text
Protocol:       PwrAgent Wire Federation v3 (PWF3)
Status:         Normative native target. Pre-freeze 1.6.27 is incompatible (§6, §11).
Target Release: Introduce PWF3 in PwrAgent 1.6.x (baseline: 1.6.22);
                remove legacy Federation v1 & Navigation v2 completely in PwrAgent 1.7.0
Review baseline: c39327baf, checked against 9e206c5bd (original audit 889676ad8)
Companion Doc:  docs/rfc/protocol-gaps-v1.md (12 P0, 10 P1, 6 P2 findings)
Sibling Refs:   Dormer DRM1 (dormer/docs/rfc/dormer-protocol-v1.md,
                             dormer/docs/security/nearby-pair-and-lock-audit.md)
                Riser QUIC  (riser/docs/rfc-study/draft-riser-ssh-over-quic-00.adoc,
                             riser/docs/QUIC_TLS_CERT_VALIDATION.md)
                t3code      (t3code/docs/internals/{04_environment-auth,05_remote,06_t3-connect,09_connection-runtime}.md,
                             t3code/packages/contracts/src/{auth,baseSchemas,orchestrationV2IdTable,rpc}.ts)
```

---

## Table of Contents

1. [Introduction, Goals & 5-Way Sibling Comparison](#1-introduction-goals--5-way-sibling-comparison)
2. [Conventions & Terminology](#2-conventions--terminology)
3. [Transport Carriers & End-to-End Encryption](#3-transport-carriers--end-to-end-encryption)
4. [Binary Framing, Lanes & Flow Control](#4-binary-framing-lanes--flow-control)
5. [Pairing, Enrollment & Peer Trust Hygiene](#5-pairing-enrollment--peer-trust-hygiene)
6. [Session Handshake, Capability Negotiation & Authorization](#6-session-handshake-capability-negotiation--authorization)
7. [Closed Typed Error Registry & Local IPC Contract](#7-closed-typed-error-registry--local-ipc-contract)
8. [Normalized Domain Schemas & Unified Collection/Delta Protocol](#8-normalized-domain-schemas--unified-collectiondelta-protocol)
9. [Security, Privacy & Operational Considerations](#9-security-privacy--operational-considerations)
10. [Canonical Wire & Cross-Implementation Crypto Test Vectors](#10-canonical-wire--cross-implementation-crypto-test-vectors)
11. [1.6.x → 1.7.0 Implementation Order of Operations & Legacy Removal](#11-16x--170-implementation-order-of-operations--legacy-removal)

---

## 1. Introduction, Goals & 5-Way Sibling Comparison

### 1.1 Background & Versioning (`v3`)

PwrAgent connects Electron desktop instances, headless Node Outposts, container sandboxes, and remote viewers across LAN, Tailscale, Cloudflare Tunnels (`cloudflared`), reverse proxies, and SSH tunnels. Its legacy stack consists of **Federation v1** (`FEDERATION_PROTOCOL_VERSION = 1`, JSON-over-WebSocket with `PWB1` Brotli and hand-rolled `Noise_IK`) carrying **Navigation Query v2** (`NAVIGATION_QUERY_PROTOCOL_VERSION = 2`, 7 divergent paging contracts, 3 overlapping delta/proof layers, and a 107-field `NavigationThreadSummary`).

As documented with line-level evidence in [`protocol-gaps-v1.md`](protocol-gaps-v1.md), that stack suffers from 12 P0 structural defects: single-stream HoL blocking, 77-string capability explosion (~2.2 KiB stamped onto remote objects), fragmented JSON byte budgeting across 91 call sites, `O(k²)` serialization hotspots, unpaged 5×-duplicated Git branch arrays causing `[navigation_item_too_large]` on 17+ repo threads, string-matched error codes across Electron IPC, uncanonicalized `JSON.stringify` signing/hashing, asymmetric Noise channel binding, 64 MiB synchronous Brotli amplification, and a write-only 64 MiB page pool cache.

To eliminate all ambiguity between legacy Federation v1 and Navigation v2, this specification defines **PwrAgent Federation & Navigation Protocol v3 (`PWF3`)**:
- **Introduced in PwrAgent `1.6.x`** alongside legacy v1/nav-v2 so the operator's fleet can upgrade and soak-test end-to-end.
- **Legacy v1 & nav-v2 completely removed in PwrAgent `1.7.0`**—no perpetual dual-protocol maintenance burden.

**Cutover invariant.** Every PWF3 application payload MUST be native on every link, including direct desktop connections. The [gap register](protocol-gaps-v1.md) distinguishes the shipped carrier from this target. Remove the embedded protocol and the separate Lite dialect before making `auto` the 1.6.x default. Only the isolated legacy listener can survive until 1.7.0. The [operator review](https://linear.app/pwrdrvr/document/pwf3-pre-freeze-review-desktop-payload-adoption-gateway-compatibility-4eec203ac1ef) supersedes earlier compatibility plans.

### 1.2 Design Goals

1. **Mandatory End-to-End Encryption Everywhere (Crypto-Agile, No `Noise_IK` Lock-In):** Every federated byte MUST be end-to-end authenticated and encrypted between peers—including across TLS-terminating intermediaries (`cloudflared`, Tailscale Funnel, nginx/Caddy reverse proxies, SSH `-W`, and untrusted LANs). `PWF3` uses a clean **1-RTT SIGMA-I inner E2EE session** (ephemeral X25519 + optional hybrid PQ `X25519MLKEM768` + encrypted mutual Ed25519 signatures over canonical transcripts + 64 KiB AES-256-GCM records) over WebSocket/tunnel carriers, and supports native **QUIC v1 + TLS 1.3 (`EXPORTER-pwragent-fed-v3`)** with `1× E2EE` and zero double encryption on direct UDP / zero-knowledge SNI relay paths.
2. **Zero Inter-Class Head-of-Line Blocking:** Separate Control, Interactive RPCs, Events, Realtime I/O (PTY/TCP), and Bulk Blobs into 5 isolated lanes with strict priority scheduling and bounded per-lane credits on WS/SSH, and 1:1 native QUIC streams on direct UDP.
3. **Single-Boundary Deterministic Framing & `O(k)` Budgets:** Universal 16-byte big-endian `PWF3` frame header + Deterministic CBOR (RFC 8949 §4.2) with integer map keys and optional per-frame ID interning tables. Wire bytes ARE the canonical SHA-256 revision input. Byte budgets are computed in `O(k)` exclusively inside `packages/federation`'s codec.
4. **Independent negotiation and policy.** Separate role, operation support, authorization and interest (§6).
5. **Dormer-Grade Pairing with Audit Hardening Built In:** Single `/v3/fed/pair` namespace supporting CPace PAKE (`pwragent://pair?...#code=<secret>`, secret in URL fragment) AND Nearby Commit-Reveal SAS (full canonical transcript hash), OS credential-store protection, per-source rate limiting, and immediate session teardown on peer revocation.
6. **Closed Typed Error Codes Across Wire & Electron IPC:** Zero string matching on English text anywhere in host, gateway, or renderer.
7. **One Unified Collection/Delta/Resume Primitive:** Collapse all 7 paging contracts and 3 delta engines into one `CollectionRead`/`CollectionResponse` protocol with normalized, non-overlapping schemas (`ThreadIndexRow`, `ThreadDetailHeader`, `WorkspaceGitSummary`, deduplicated paged `BranchEntry`).
8. **Cross-Language Verifiable Wire Contract:** 100% hex wire test-vector coverage verified by an independent Python oracle and compile-time exhaustive TypeScript guards.

### 1.3 5-Way Protocol Comparison Matrix

| Dimension | PwrAgent v1 / nav-v2 (Current) | Dormer `DRM1` | Riser `riser-ssh/1` | `t3code` `OrchestrationV2` | **Proposed PwrAgent `PWF3` (v3)** |
|---|---|---|---|---|---|
| **Primary Transport** | Single TCP WebSocket (`ws`/`wss`) or `ssh -W` | Direct QUIC/WebTransport, WebRTC DataChannel, Binary WS fallback | Native QUIC v1 (RFC 9000) over UDP, TCP fallback (`Auto-QUIC`) | HTTP + WebSocket (single WS RPC + separate HTTP snapshot GETs) | **1.6.x:** Binary WS (`/v3/fed/ws`, `pwragent-fed.v3`) & `ssh -W` with 5-lane credit mux; **v3.1+:** Native QUIC v1 (`pwragent-fed/3`) over LAN/Tailscale UDP |
| **E2E Encryption Over Cloudflared / Proxies** | Hand-rolled `Noise_IK` (16 MiB unchunked records, empty prologue, unpinned responder static key, optional plaintext fallback) | **Dual model:** Native TLS 1.3 `1× E2EE` (direct QUIC & zero-knowledge SNI relay) + Ephemeral X25519/PSK or `Noise_IK` inner AEAD on opaque relays (`noise.rs`) | Native TLS 1.3 (`X25519MLKEM768`) + RFC 5705 Exporter-bound SSH host/user proofs (note: TLS-terminating proxy breaks E2E unless acting as gateway) | Outer HTTPS/TLS + DPoP/bearer tokens (**no inner E2EE**—TLS-terminating tunnel/proxy sees plaintext WS/HTTP) | **Mandatory E2EE everywhere:** **Carrier A (WS/Cloudflared/Funnel/SSH):** 1-RTT **SIGMA-I** (ephemeral X25519 + optional `X25519MLKEM768` + encrypted mutual Ed25519 transcript sigs + 64 KiB AES-256-GCM, hides both peer IDs). **Carrier B (QUIC/SNI relay):** Native TLS 1.3 + `EXPORTER-pwragent-fed-v3` (`1× E2EE`) |
| **Peer Identity Keys** | Separate Ed25519 identity + X25519 Noise static key (two keypairs; responder never pins X25519!) | Ed25519 stable identity + ephemeral X25519 box/tunnel keys (audit recommends OS Keychain) | SSH Ed25519 / RSA / ECDSA / `mldsa44-ed25519` host & user keys (+ optional WebPKI dual-anchor `tls-and-ssh`) | DPoP client proof keys + environment ID + Clerk cloud broker (T3 Connect) | **Single Ed25519 identity keypair per peer** (OS Keychain/DPAPI/Secret Service protected); ephemeral X25519 per session; optional `tls-and-peer-key` dual-anchor on QUIC |
| **Pairing UX & Security** | 3 HTTP route prefixes (`/pwragent-pair`, `/pwragent-federation/pair`, `/pair`); unsigned invites; CPace only | Single `/v1/pair/*`: **CPace PAKE** (`dormer://pair`) + **Nearby Commit-Reveal SAS** (4 words + 6 digits); canonical binary `AD`; PWR-544 audit hygiene | OpenSSH `known_hosts` / CA / `tls-bootstrap-ssh` ratchet | Hosted URL with secret in `#fragment`; DPoP-bound one-time bootstrap token; device approval | Single `/v3/fed/pair/*`: **CPace PAKE** (`pwragent://pair?...#code=<secret>`, binary `AD`) + **Nearby Commit-Reveal SAS** (full canonical transcript hash), per-source rate limits, immediate teardown on revoke |
| **Wire Framing & Encoding** | JSON + sniffed `PWB1` Brotli + `PWRBLOB1` + base64 PTY/file/TCP; 64 MiB sync decompress | 22 B LE binary header (`DRM1`) + 32 B compact `TileCacheHit`; raw binary media; zero JSON/base64 | Big-endian SSH binary framing (`MAX_FRAME_SIZE = 256 KiB`); zero JSON | Effect Schema JSON-RPC over WS + HTTP GET with opt-in `ids` interning table (`orchestrationV2IdTable.ts`) | **16 B BE binary header (`PWF3`)** + **Deterministic CBOR** (RFC 8949 §4.2, integer keys, optional per-frame `ids` interning table); raw binary on Lanes 4 & 5; **`256 KiB` hard frame cap** |
| **Multiplexing & HoL Isolation** | None (single ordered WS FIFO; keepalive starved behind PTY/blobs; unbounded queues) | 7 prioritized lanes over QUIC streams/datagrams & 4 WebRTC channels | Stream 0 control + independent bidirectional QUIC stream per SSH channel | Single WS + parallel HTTP GETs for snapshots; 20 s server heartbeat (`{"_tag":"Pong"}`) | **5 lanes** (`Control`, `InteractiveRpc`, `EventStream`, `RealtimeIo`, `BulkBlob`), bounded per-lane credit scheduler + 20 s Control heartbeat on WS; 1:1 QUIC streams on UDP |
| **Capability & Scope Negotiation** | 77 string flags + 3 ad-hoc fields; re-stamped onto remote rows (~2.2 KiB/row); retired flags still grantable | 24 B `HelloOffer` / 29 B `HelloAck`: `FeatureFlags: u64`, codec masks, strict `host ∩ client ∩ grant` | `CLIENT_HELLO` / `SERVER_HELLO`: `capabilities: u64` + bounded extensions | ~17 coarse operational scopes (`auth.ts`), narrowing-only delegation, static per-RPC scope map (`RpcAuthorization.ts`) | `core_features: u64` + `domain_profiles: Map<u16, u16>` + narrowing-only `grant_scopes: u64`; strict symmetric intersection + anti-escalation check + static per-RPC scope table; **never stamped on rows** |
| **Byte Budgeting & Hotspots** | 91 manual `JSON.stringify` sites, conflicting caps (248/252/256/284 KiB), `O(k²)` loops, 5–7× re-serialization | Single `Frame::decode` / `encode` boundary; exact per-lane ceilings | Single `riser-wire` codec boundary (`MAX_FRAME_SIZE = 256 KiB`) | Bounded snapshot row limits + replay event/byte ceilings (`ThreadStream.ts`) | **Single `Pwf3Codec` boundary**; `O(k)` running-byte encoder; mandatory reserved header budget; zero `JSON.stringify` sizing in app/renderer |
| **Error Codes** | Untyped `code: string`, `"handler_failed"` collapse, `[navigation_busy]` prefix hacks, broken English regexes | Closed `#[repr(u16)] WireErrorCode` enum; zero string matching | RFC 4250 numeric reason codes on `DISCONNECT` / `CHANNEL_OPEN_ERR` | Effect tagged Schema errors (`EnvironmentAuthorizationError`, `EnvironmentResourceNotFoundError`, etc.) | **Closed `WireErrorCode: u16` (`0x0101..0x0504`)** + mandatory `retryable` / `retry_after_ms` + discriminated `Pwf3IpcResult<T>` across Electron IPC |
| **Sync, Paging & Deltas** | 7 divergent paging contracts + 3 delta/proof layers (`ownerPagePatch`, `windowPagePatch`, `windowProjectProof`); near-budget delta bailout; dead 64 MiB pool cache | Per-tile `(epoch, tile_gen)` state machine + `CopyRect` + `TileCacheHit` | Stream-oriented channels (no collection sync) | Partial Shell snapshot + Bounded Thread snapshot + monotonic `resumeFrom` cursor (`Resumable` vs fallback); transport health != freshness; atomic state+cursor commit | **One unified `CollectionRead` / `CollectionResponse`** (`Unchanged`, `RangeUnchanged`, `Page`, `Delta`) with opaque 32 B cursors, canonical CBOR SHA-256 revisions, monotonic resume cursors, `PeerDirectoryDelta`, and atomic state+cursor commit |
| **Signing & Hashing** | Raw `JSON.stringify` Ed25519 proofs & 11+ raw `JSON.stringify` SHA-256 hashes (key-order brittle) | Canonical domain-separated length-prefixed binary transcripts (`AD_host`/`AD_viewer`, `GrantToken`) | Canonical big-endian SSH wire transcripts over `session_id` | JSON-based (no inner wire signatures) | Canonical domain-separated BE length-prefixed binary transcripts for all crypto proofs; Deterministic CBOR wire bytes == SHA-256 revision input |
| **Verification & Vectors** | 0 wire vectors in `packages/federation/`; 2 primitive tests in `apps/desktop` | 61 canonical hex vectors verified by Python oracle + Rust + WASM + exhaustive compile guards | Byte-verified wire examples + independent transcript oracles | Unit + property + replay tests across Effect schemas | `packages/federation/test-vectors/pwf3-vectors.hex`: 100% coverage verified by independent Python oracle + TypeScript exhaustive `satisfies` guards |

### 1.4 Concrete Lessons Adopted from `@t3code` (and Pitfalls Avoided)

Direct audit of `~/github/t3code` (`docs/internals/04_environment-auth.md`, `05_remote.md`, `06_t3-connect.md`, `09_connection-runtime.md`, `packages/contracts/src/{auth,baseSchemas,orchestrationV2IdTable,rpc}.ts`, `apps/server/src/{ws,socketHeartbeat}.ts`, `packages/client-runtime/src/state/{shellSnapshotHttp,boundedThreadSnapshotHttp}.ts`) contributed **six architectural patterns** directly into `PWF3`:

1. **Per-Frame ID Interning Table (`orchestrationV2IdTable.ts`):** High-density list pages repeat peer IDs, directory IDs, repo keys, branch names, and thread IDs dozens of times. `PWF3` CBOR collection pages support an optional per-frame `string_table: string[]` (`key 9`) referenced by compact integer indices, eliminating repeated UUID/path strings without complicating domain types.
2. **Bounded Snapshots, Monotonic Resume Cursors & Separated Health/Freshness (`09_connection-runtime.md`, `shellSnapshotHttp.ts`, `boundedThreadSnapshotHttp.ts`):**
   - Transport liveness and projection freshness MUST be tracked as distinct state machines (an open socket is not a synced view; a failed subscription MUST NOT label a healthy socket "reconnecting").
   - State and replay cursors MUST commit atomically after a page/delta finishes applying; cancellation MUST NOT advance a cursor past applied data; an older query scope MUST NOT overwrite a newer scope's cache.
   - Reconnecting subscribers present the last applied `ReplayCursor` (§8.5). The owner either acknowledges bounded replay in that epoch or sends `SUB_RESET`.
3. **Forward-Compatible Schema Decoding (`baseSchemas.ts` `ForwardCompatibleUnion`/`ForwardCompatibleArray`):** Array membership alone never permits skipping a variant. Use §6.3's closed-tag rule, including inside arrays. Add variants through negotiated profile versions.
4. **One Transport Retry Supervisor, In-Place Renewal & 20 s Reverse-Proxy Heartbeat (`09_connection-runtime.md`, `socketHeartbeat.ts`):** A single per-peer supervisor owns reconnects with jittered exponential backoff; foreground/network events probe the healthy session before replacing it; credential renewal happens in-place without dropping open streams; Control lane emits a 20 s `PING`/`PONG` so Cloudflare/nginx/ALB proxies never time out idle sockets at 60 s.
5. **Narrowing-Only Scopes, Static Per-RPC Authorization & Fenced `linkOrigin` (`04_environment-auth.md`, `05_remote.md`):** Grants narrow only (never expand on split), every RPC statically declares its required `grant_scopes` bit, routes are untrusted hints (never fall back to loopback when a remote endpoint fails; never downgrade HTTPS→HTTP), and delegated remote threads carry immutable `link_origin` metadata fenced below full access.
6. **URL Fragment Pairing Secrets (`05_remote.md:51-53`):** Pairing links place one-time CPace secrets strictly in the URL `#code=` fragment (never query parameters) so secrets never leak to HTTP access logs, proxies, or browser history.
7. **Keep list and transcript reads independent.** In `t3code/packages/contracts/src/orchestrationV2.ts`, `OrchestrationV2ThreadShell` holds linked reviews, while `OrchestrationV2ThreadHistoryPage` carries items and continuation state. `threadPullRequest.ts` defines the linked snapshot and `rpc.ts` separates PR details and checks. PWF3 keeps one collection method, fetches more expensive fields only for a selected thread (§8.1), and derives reply controls from the authenticated grant.

**What `PWF3` deliberately does NOT copy from `t3code`:** `t3code` relies on outer HTTPS + DPoP without inner E2EE (exposing plaintext to `cloudflared`/reverse proxies) and splits initial snapshots across separate HTTP GET endpoints with WebSocket fallbacks (maintaining dual HTTP+WS serialization & auth paths). `PWF3` keeps **one multiplexed, end-to-end encrypted wire protocol** across all carriers.

---

## 2. Conventions & Terminology

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174).

- **Owner:** The PwrAgent instance (Electron desktop or headless Node Outpost) that owns a thread, SQLite profile state, Git worktrees, and provider sessions.
- **Viewer:** A peer instance (desktop, remote viewer, or messaging bridge) reading projections from or issuing RPCs to an Owner.
- **Gateway:** An enrolled forwarder terminating independently encrypted adjacent sessions (§11.3). It sees forwarded content. A ciphertext passthrough proxy holds no session keys and cannot act as a PWF3 gateway.
- **Byte Order:** All fixed-width integers in `PWF3` headers and cryptographic transcripts are **big-endian (network byte order)** (`u8`, `u16`, `u32`, `u64`), matching RFC 8949 (CBOR), Riser, and IETF standards.
- **Deterministic CBOR:** All structured payloads on Lanes 1–3 MUST conform to **RFC 8949 §4.2 Core Deterministic Encoding Requirements**:
  - Shortest integer encoding; no indefinite-length items; no floating-point NaN/subnormal ambiguity (prefer integer milliseconds/counters over floats).
  - Integer map keys sorted in ascending numeric order (`0, 1, 2, ...`).
  - Decoders MUST reject non-canonical CBOR (duplicate keys, unsorted keys, indefinite lengths, non-minimal integers) fail-closed with `0x0101 ERR_PROTOCOL_VIOLATION`.

---

## 3. Transport Carriers & End-to-End Encryption

### 3.1 Threat Model & E2EE Guarantee Across Every Network Path

PwrAgent peers routinely connect across networks where outer transport encryption is either absent or terminated by an intermediary:

| Network Path | Outer Transport | Intermediary Threat | `PWF3` E2EE Mechanism |
|---|---|---|---|
| **Cloudflare Tunnel (`cloudflared`)** | `wss://` → Cloudflare edge → `cloudflared` → localhost | **Cloudflare edge terminates outer TLS** and sees raw WebSocket frames | **Carrier A:** Inner **SIGMA-I E2EE** inside WS binary frames (Cloudflare sees only opaque AEAD ciphertext; peer IDs hidden!) |
| **Tailscale Funnel / Serve / nginx / Caddy** | `wss://` terminated at Funnel or reverse proxy | Reverse proxy terminates outer TLS | **Carrier A:** Inner **SIGMA-I E2EE** inside WS binary frames |
| **SSH Port-Forward / `ssh -W`** | SSH stdio stream | Intermediate bastion / local loopback listener | **Carrier A:** Inner **SIGMA-I E2EE** over length-prefixed binary stream |
| **LAN / Untrusted Wi-Fi (`ws://`)** | Plain TCP WebSocket (no outer TLS required!) | Active on-LAN MITM / passive sniffer | **Carrier A:** Inner **SIGMA-I E2EE** (full mutual auth + forward secrecy; no self-signed cert warnings!) |
| **Tailscale Direct UDP / LAN Direct UDP (v3.1+)** | Native QUIC v1 + TLS 1.3 (`pwragent-fed/3`) | Untrusted LAN / WireGuard path | **Carrier B:** Native **TLS 1.3 (`1× E2EE`)** + `EXPORTER-pwragent-fed-v3` mutual Ed25519 proofs (zero double encryption!) |
| **Zero-Knowledge SNI Passthrough Relay (v3.1+)** | QUIC/TLS 1.3 spliced by SNI ticket (`dormer relay` pattern) | Untrusted relay operator | **Carrier B:** Native **TLS 1.3 (`1× E2EE`)**—relay holds no TLS keys and splices raw ciphertext |

**Mandatory Rule:** Plaintext / unauthenticated tunnel mode (present in legacy `federation-transport.ts:412-416`) is **permanently prohibited**. Every `PWF3` connection MUST complete authenticated E2EE key agreement before any application frame is accepted.

### 3.2 Carrier A — WebSocket & Stream Carrier with 1-RTT SIGMA-I Inner E2EE (Primary in 1.6.x)

Carrier A runs over RFC 6455 WebSocket (binary frames only) or any reliable byte stream (`ssh -W` with `u32_be(record_len)` prefix). It ships first in PwrAgent 1.6.x because it works natively across Electron, headless Node Outpost, `cloudflared`, Tailscale Funnel/Serve, and LAN using **only built-in `node:crypto`** (zero third-party native dependencies, WebCrypto-compatible for future browser viewers).

#### 3.2.1 WebSocket Upgrade Binding
- **Canonical Endpoint:** `GET /v3/fed/ws` (exact path; legacy paths removed in 1.7.0).
- Desktop, Outpost and mobile use this same endpoint. Retire `/v3/fed/lite`. Preserve separate device pins, explicit approval and ingress checks (§5.3a, §11.2). A device pin never inherits desktop trust.
- On a shared listener, `X-PwrAgent-Device: 1` selects the device trust store before upgrade. Reject other header values and never retry a device handshake against desktop pins. The selector conveys no rights. Connect activation MUST verify that the authenticated upgrade probe reached this route and that the unauthenticated control never reached the origin.
- **Mandatory Subprotocol:** Client MUST send `Sec-WebSocket-Protocol: pwragent-fed.v3`. Server MUST echo `Sec-WebSocket-Protocol: pwragent-fed.v3` or reject with HTTP `426 Upgrade Required` / `400 Bad Request`. The echo alone cannot admit a session. Both peers MUST enforce §6.1 on every carrier.
- **Binary Frames Only:** Text WebSocket frames (`opcode 0x01`) MUST cause immediate close (`1003 Unsupported Data`).
- **Pre-Auth Size Ceiling:** Before SIGMA-I handshake completes, each WebSocket message MUST NOT exceed **`4,096` bytes** (`4 KiB`).

#### 3.2.2 Why SIGMA-I Replaces Hand-Rolled `Noise_IK`
Legacy PwrAgent implemented a custom `Noise_IK_25519_AESGCM_SHA256` (`federation-noise.ts`) that forced every peer to maintain **two** long-term static keypairs (Ed25519 for enrollment + X25519 for Noise), left `prologue` empty, never checked `remoteStaticPublicKey()` on the responder, omitted all-zero DH checks, lacked rekeying, and violated Noise §3's 65,535 B record ceiling with 16 MiB records.

**SIGMA-I** (the exact cryptographic structure standardized in TLS 1.3 and IKEv2) achieves strictly stronger properties in ~200 lines of pure `node:crypto`:
- **Single long-term identity keypair per peer (`Ed25519`)**—no static X25519 key to provision, rotate, or desync.
- **Forward secrecy** via fresh ephemeral `X25519` on every connection (plus an explicit optional hybrid PQ `X25519MLKEM768` KEM slot negotiated in Flight 1/2).
- **Mutual identity hiding from Cloudflared & passive observers:** Neither `server_peer_id` nor `client_peer_id` is transmitted in plaintext! Both identities and Ed25519 signatures travel **encrypted** under the ephemeral handshake keys.
- **Full transcript authentication:** Protocol version, ephemeral keys, nonces, offered/selected capabilities, profiles, and grant scopes are all covered by the canonical transcript hash signed by BOTH peers.

#### 3.2.3 SIGMA-I 1-RTT Handshake Wire Flow

Desktop and Outpost initiate with fresh X25519 and native ML-KEM-768 (FIPS 203) when available. An initiator without native support, including a WebCrypto client, can omit `pq_ek`. In that case even a hybrid responder MUST use X25519 alone and omit `pq_ct`. When offered a key, the responder MUST encapsulate or abort. The initiator MUST reject a missing or invalid ciphertext and MUST NOT automatically retry classically. Every initiator and responder also enforces the mandatory native bit (§6.1), independently of hybrid support.

```text
Initiator (Client)                                     Responder (Server / Gateway)
------------------                                     ----------------------------
Generate e_c = X25519_KeyGen(), n_c = Rand(32)
[Optional: kem_ek = MLKEM768_KeyGen() if PQ offered]

Flight 1 (plaintext binary):
  ClientInit { ver=3, e_c[32], n_c[32],
    offered_features: u64,
    offered_profiles: Map<u16,u16>,
    requested_scopes: u64,
    pq_ek?: bytes }
  ───────────────────────────────────────────────────►
                                                       Generate e_s = X25519_KeyGen(), n_s = Rand(32)
                                                       dh = X25519(e_s, e_c)
                                                       MUST reject if dh == 0x00^32 (all-zero check!)
                                                       [If offered: (pq_ct, kem_ss) = MLKEM768_Encap(pq_ek)]
                                                       ikm = dh [|| kem_ss]
                                                       th_12 = SHA-256(CanonicalTranscript_1_2)
                                                       (k_hs_s2c, k_hs_c2s, k_app_s2c, k_app_c2s, session_id)
                                                         = HKDF_Expand_Labels(ikm, th_12)
                                                       sig_s = Ed25519_Sign(sk_s,
                                                         "PWF3-handshake-server-v3\0" || th_12
                                                         || lp16(server_peer_id) || server_ed25519_pk
                                                         || CanonicalProfiles(selected_profiles)
                                                         || u64_be(granted_scopes))
                                                       enc_s = AEAD_Seal(k_hs_s2c, nonce=0, aad=th_12,
                                                         ServerAuthPayload)

Flight 2 (header plaintext + AEAD encrypted identity):
  ServerAccept { ver=3, e_s[32], n_s[32],
    selected_features: u64, enc_server_auth: bytes,
    pq_ct?: bytes }
  ◄───────────────────────────────────────────────────
Verify dh != 0x00^32, derive keys from th_12
Decrypt enc_server_auth with k_hs_s2c (aad=th_12)
Verify server_ed25519_pk matches pinned peer key!
Verify Ed25519_Verify(pk_s, ServerSigInput, sig_s)
Verify anti-escalation:
  (selected_features & ~offered_features) == 0
  ∀(id, ver) ∈ selected_profiles:
    id ∈ offered_profiles ∧ ver <= offered_profiles[id]
  (granted_scopes & ~requested_scopes) == 0
th_full = SHA-256(th_12 || enc_server_auth)
sig_c = Ed25519_Sign(sk_c,
  "PWF3-handshake-client-v3\0" || th_full
  || lp16(client_peer_id) || client_ed25519_pk)
enc_c = AEAD_Seal(k_hs_c2s, nonce=0, aad=th_full,
  ClientAuthPayload)

Flight 3 (AEAD encrypted client auth; 1st app frames MAY follow immediately):
  ClientFinish { enc_client_auth: bytes }
  ───────────────────────────────────────────────────►
                                                       Decrypt enc_client_auth with k_hs_c2s (aad=th_full)
                                                       Verify Ed25519_Verify(pk_c, ClientSigInput, sig_c)
                                                       Verify client_ed25519_pk is enrolled & non-revoked
                                                         (constant-time scan over pinned peer set, Dormer ik.rs pattern)
                                                       effective_scopes = granted_scopes & peer_stored_grant_scopes
                                                       If effective_scopes != granted_scopes:
                                                         immediately enforce effective_scopes and emit
                                                         Control 0x0A GRANT_RENEW { 1: effective_scopes }
                                                       Session ESTABLISHED (directional AES-256-GCM records)
```

#### 3.2.4 Canonical Binary Transcript, Interoperable Handshake CBOR & HKDF Key Schedule
The hybrid fields are present as a pair or both absent. Both endpoints bind the original encapsulation key and ciphertext into `th_12` and append the 32-byte KEM secret to the X25519 secret only for that pair. Removing or replacing either field fails the presence check or transcript authentication.

All handshake transcript inputs MUST use canonical big-endian binary encoding (NEVER JSON). Every offered and selected capability, profile, and scope is cryptographically authenticated against active narrowing or downgrade:
```text
CanonicalProfiles(map) =
    u16_be(len(map))                                       (2 B; max 512 entries)
 || concat over (id, ver) sorted by id ascending of:
      u16_be(id) || u16_be(ver)                            (4 B each; strictly increasing unique ids)

CanonicalTranscript_1_2 =
    "PWF3-transcript-v3\0"                                 (19 B)
 || u8(3)                                                  (protocol version)
 || e_c                                                    (32 B)
 || n_c                                                    (32 B)
 || u64_be(offered_features)                               (8 B)
 || CanonicalProfiles(offered_profiles)                    (2 + 4 * N_off B)
 || u64_be(requested_scopes)                               (8 B)
 || e_s                                                    (32 B)
 || n_s                                                    (32 B)
 || u64_be(selected_features)                              (8 B)
 || [u16_be(len(pq_ek)) || pq_ek || u16_be(len(pq_ct)) || pq_ct  if PQ negotiated]

th_12 = SHA-256(CanonicalTranscript_1_2)
prk   = HKDF-Extract(salt = th_12, ikm = dh [|| kem_ss])

k_hs_s2c   = HKDF-Expand(prk, "PWF3-hs-s2c\0"   || th_12, 32)
k_hs_c2s   = HKDF-Expand(prk, "PWF3-hs-c2s\0"   || th_12, 32)
k_app_s2c  = HKDF-Expand(prk, "PWF3-app-s2c\0"  || th_12, 32)
k_app_c2s  = HKDF-Expand(prk, "PWF3-app-c2s\0"  || th_12, 32)
session_id = HKDF-Expand(prk, "PWF3-session\0"  || th_12, 32)

ServerSigInput =
    "PWF3-handshake-server-v3\0"                           (25 B)
 || th_12                                                  (32 B)
 || lp16(server_peer_id)                                   (2 + len B)
 || server_ed25519_pk                                      (32 B)
 || CanonicalProfiles(selected_profiles)                   (2 + 4 * N_sel B)
 || u64_be(granted_scopes)                                 (8 B)

th_full = SHA-256(th_12 || enc_server_auth)

ClientSigInput =
    "PWF3-handshake-client-v3\0"                           (25 B)
 || th_full                                                (32 B)
 || lp16(client_peer_id)                                   (2 + len B)
 || client_ed25519_pk                                      (32 B)
```

All handshake flight envelopes and decrypted auth payloads MUST use **1-indexed RFC 8949 §4.2 Deterministic CBOR** (strictly ascending integer keys, minimal integer encodings, no trailing bytes, `<= 4,096 B` total pre-auth wire size):
- **`ClientInit` (Flight 1):** `{ 1: ver (uint=3), 2: e_c (bstr[32]), 3: n_c (bstr[32]), 4: offered_features (uint u64), 5: offered_profiles (map<u16,u16>), 6: requested_scopes (uint u64), 7?: pq_ek (bstr[1184]) }`
- **`ServerAccept` (Flight 2):** `{ 1: ver (uint=3), 2: e_s (bstr[32]), 3: n_s (bstr[32]), 4: selected_features (uint u64), 5: enc_server_auth (bstr), 6?: pq_ct (bstr[1088]) }`
- **`ServerAuthPayload` (plaintext of `enc_server_auth`):** `{ 1: server_peer_id (tstr, 1..128 UTF-8 B), 2: server_ed25519_pk (bstr[32]), 3: selected_profiles (map<u16,u16>), 4: granted_scopes (uint u64), 5: sig_s (bstr[64]) }`
- **`ClientFinish` (Flight 3):** `{ 1: enc_client_auth (bstr) }`
- **`ClientAuthPayload` (plaintext of `enc_client_auth`):** `{ 1: client_peer_id (tstr, 1..128 UTF-8 B), 2: client_ed25519_pk (bstr[32]), 3: sig_c (bstr[64]) }`

#### 3.2.5 Encrypted Record Layer (Dormer `noise.rs` Record Format)
After handshake completion, every byte on Carrier A travels inside directional **AES-256-GCM** records modeled directly on Dormer's audited `crates/dormer-transport/src/noise.rs`:
```text
+-------------------+-----------------------------------+-------------------+
| counter: u64 BE   | ciphertext (1 .. 65,535 bytes)    | GCM tag (16 B)    |
+-------------------+-----------------------------------+-------------------+
```
- **Nonce:** `0x00000000 (4 B) || counter (u64 BE, 8 B)` (12-byte GCM nonce; directional keys guarantee zero nonce reuse across directions).
- **AAD:** `u8(key_epoch) || u64_be(counter)`.
- **Maximum Record Plaintext:** **`65,535` bytes** (`64 KiB - 1`). A `PWF3` frame larger than `65,535` B (up to `256 KiB` of payload plus the 16-byte header on Lanes 2 & 5) is transparently segmented across consecutive records of the same transport byte stream—never encrypted as a single multi-megabyte GCM blob.
- **Replay Protection:** Receiver maintains a 128-counter sliding window (or strict monotonic `counter == expected` on ordered TCP/WS); authentication failures MUST NOT advance the window.
- **Automatic Key Update (`KEY_UPDATE`):** Senders MUST initiate a directional `KEY_UPDATE` (Lane 1 `0x07`) after **`2^24` records** or **1 hour** (whichever comes first):
  `k_next = HKDF-Expand(k_current, "PWF3-rekey-v3\0" || u8(next_epoch), 32)`, resetting `counter = 0`.
  For SHA-256 this single expand block is HMAC-SHA-256 over the indicated info followed by `0x01`. Node and WebCrypto peers MUST support repeated updates without a session lifetime limit. Send the update under the old key before the next data record. Authenticate it and require `next_epoch = (epoch + 1) mod 256` before switching. Preserve partial frames across count-based updates. Evaluate elapsed time only between frames. Wipe superseded raw keys and fail closed at **`2^32` records** without rekey.
- **Key Zeroization:** Ephemeral secrets, DH shared secrets, and superseded epoch keys MUST be overwritten (`Buffer.fill(0)`) immediately after derivation/rotation.

### 3.3 Carrier B — Native QUIC v1 + TLS 1.3 (`pwragent-fed/3`, v3.1+ Transport Upgrade)

Carrier B carries the **exact same `PWF3` 16-byte frames and lanes** over QUIC v1 (RFC 9000) without inner SIGMA-I double encryption (`1× E2EE`), following **Riser `riser-ssh/1`** and **Dormer `DRM1`**:
- **ALPN:** `pwragent-fed/3` (using `pwragent-fed/3-exp` prior to IANA Expert Review registration).
- **TLS 1.3 KEX:** Hybrid PQ `X25519MLKEM768` (`0x11ec`, RFC 10024) preferred; `X25519` fallback only if explicitly allowed by policy.
- **Host & Client Identity Binding (Riser `QUIC_TLS_CERT_VALIDATION.md` Taxonomy):**
  - Default mode (`peer-key`): Server presents a throwaway self-signed TLS 1.3 leaf (`SNI = pwragent.invalid` for privacy). Both peers export 32 bytes from `TLS-Exporter("EXPORTER-pwragent-fed-v3", "", 32)` (RFC 5705 / RFC 8446 §7.5) and exchange Ed25519 signatures on the Control stream. The client signs `"PWF3-quic-client-v3\0" || exporter_32 || client || offer || server`. The server signs `"PWF3-quic-server-v3\0" || exporter_32 || SHA-256(HELLO) || server || selection`. The exporter already commits to the TLS handshake transcript, so the raw TLS messages are not signed again.
  - Optional enterprise dual-anchor mode (`tls-and-peer-key`): Validates BOTH a WebPKI/private-CA X.509 certificate (exact DNS SAN, wildcards off by default) AND the exporter-bound Ed25519 peer proof. Never allow opportunistic TLS-to-TOFU downgrade!
- **Stream Mapping:** Five bidirectional streams, one per lane. Each frame carries a short prefix with the cross-lane order it depends on. See [Federation over Native QUIC](../federation-quic-carrier.md#frames-on-quic).
- **Upgrade:** A session on Carrier A moves to Carrier B through Control `0x0C CARRIER_SIGNAL` when both peers select `CORE_CARRIER_UPGRADE` (bit 9). A responder that accepts the move must not start new work on the first session unless the move fails. A session with `CORE_PQ_MLKEM768` must not move to a link without a hybrid key exchange. A phone on the shared relay keeps its session instead: the peers move its protected records to one QUIC stream, each direction after a one-byte marker on the relay ([details](../federation-quic-carrier.md#a-direct-link-below-the-phones-session)).
- **Zero-Knowledge SNI Passthrough Relay (v3.1+):** Compatible verbatim with Dormer's `SniTicket` passthrough relay (`dormer relay`), terminating TLS 1.3 solely at the target peer (`1× E2EE`).

---

## 4. Binary Framing, Lanes & Flow Control

### 4.1 Universal 16-Byte Big-Endian Frame Header (`PWF3`)

`PWF3` replaces `PWB1`, `PWRBLOB1`, and double-wrapped JSON envelopes with **one** universal 16-byte big-endian frame header:

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                   Magic = "PWF3" (0x50574633)                 |  Bytes 0..3
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  Ver (0x03)   |   Lane (1..5) |     Flags     |  FrameType    |  Bytes 4..7
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                        StreamId (u32 BE)                      |  Bytes 8..11
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       PayloadLen (u32 BE)                     |  Bytes 12..15
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    Payload (0 .. max_lane_bytes)              |  Bytes 16..16+N-1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

- **`Magic` (4 B):** MUST be ASCII `"PWF3"` (`50 57 46 33`). Any other value MUST close the session with `0x0101 ERR_PROTOCOL_VIOLATION`.
- **`Ver` (1 B):** MUST be `0x03`. Mismatched versions MUST return `0x0102 ERR_UNSUPPORTED_VERSION`.
- **`Lane` (1 B):** `0x01`..`0x05` (see §4.2). Unknown lane values MUST fail closed.
- **`Flags` (1 B):**
  - Bit 0 (`0x01`): `END_STREAM` — final frame on `StreamId`.
  - Bit 1 (`0x02`): `COMPRESSED_ZSTD` — payload compressed with Zstd (ONLY permitted if `CORE_ZSTD` negotiated; max decompressed size MUST still be `<= max_lane_payload` and MUST be declared in a 4-byte `u32_be(uncompressed_len)` prefix inside payload before decompression!).
  - Bit 2 (`0x04`): `HAS_ROUTE_HOP` is reserved and MUST be clear. Native routing uses §11.3 setup metadata.
  - Bits 3..7 (`0xF8`): MUST be `0` in v3; decoders MUST reject non-zero reserved bits.
- **`FrameType` (1 B):** Scoped per `Lane` (see §4.2).
- **`StreamId` (4 B):** `0` for connection-level Control (`Lane 1`) and connection-level Events (`Lane 3`). Odd client-initiated / even server-initiated `1..0x7FFFFFFF` for multiplexed streams on Lanes 2, 4, and 5.
- **`PayloadLen` (4 B):** Exact payload byte length. **MUST be validated against the lane's `max_payload_len` BEFORE allocating any receive buffer.**

### 4.2 Five Isolated Lanes & Strict Per-Lane Ceilings

| Lane | ID | Encoding | `max_payload_len` (Wire & Decoded) | Priority | Frame Types (`FrameType: u8`) |
|---|---:|---|---:|---:|---|
| **`Control`** | `0x01` | Det. CBOR | **64 KiB** (`65,536` B; `4 KiB` pre-auth) | 1 (Highest, preemptive) | `0x01 HELLO`, `0x02 HELLO_ACK`, `0x03 PING`, `0x04 PONG`, `0x05 ERROR`, `0x06 WINDOW_UPDATE`, `0x07 KEY_UPDATE`, `0x08 PEER_DIR_DELTA`, `0x09 CLOSE`, `0x0A GRANT_RENEW`, `0x0B SESSION_ROLE`, `0x0C CARRIER_SIGNAL` |
| **`InteractiveRpc`** | `0x02` | Det. CBOR | **256 KiB** (`262,144` B) | 2 (Interactive) | `0x01 RPC_REQ`, `0x02 RPC_OK`, `0x03 RPC_ERR`, `0x04 RPC_CANCEL`, `0x05 RPC_STREAM_ITEM` |
| **`EventStream`** | `0x03` | Det. CBOR | **64 KiB** (`65,536` B) | 3 (Live updates) | `0x01 EVENT_BATCH`, `0x02 SUB_OPEN`, `0x03 SUB_ACK`, `0x04 SUB_CLOSE`, `0x05 SUB_RESET` |
| **`RealtimeIo`** | `0x04` | **Raw binary** | **64 KiB** (`65,536` B) | 2 (Latency-sensitive, bounded quota) | `0x01 PTY_DATA`, `0x02 PTY_RESIZE`, `0x03 TCP_OPEN`, `0x04 TCP_DATA`, `0x05 TCP_CLOSE`, `0x06 PTY_RESET`, `0x07 CONNECT` (§11.3.1) |
| **`BulkBlob`** | `0x05` | **Raw binary** | **256 KiB** (`262,144` B) | 4 (Background) | `0x01 BLOB_OPEN`, `0x02 BLOB_CHUNK` (`u64_be(offset) \|\| bytes`), `0x03 BLOB_ACK`, `0x04 STREAM_BARRIER`, `0x05 BLOB_ABORT` |

**Payload accounting (P0-9).** After authentication the table limits apply to `PayloadLen` and to the decoded payload, including any routing prefix. The fixed 16-byte header is additional and counts toward flow-control credit. Before authentication the 4 KiB limit includes the header. Large responses MUST stream within these limits. Lane 2 streams typed search/history items, and streams oversized `domain.read` replies (> 256 KiB, up to 32 MiB) as ordered `RPC_STREAM_ITEM` CBOR byte chunks (`{ 1: seq, 2: chunk }`, at most 240 KiB per chunk) followed by a manifest `RPC_OK` (`{ 1: chunk_count, 2: total_bytes, 3: sha256 }`). Lane 5 carries raw resource bytes after the eight-byte offset. Its barrier orders data before owner commit (§8.7).

### 4.3 Bounded Credit Flow Control, Priority Scheduling & Heartbeat

1. **No Unbounded Queues (Fixing P0-1):** On Carrier A (WebSocket / SSH), every lane has a bounded outbound queue and an explicit per-stream + per-lane byte credit window (`initial_stream_window = 512 KiB`, `initial_conn_window = 4 MiB`), replenished by `0x06 WINDOW_UPDATE { lane, stream_id, delta_bytes }`.
2. **Control priority and deficit round-robin.** At each frame boundary the writer MUST service queued Control first. The 1.6.x mux visits InteractiveRpc, RealtimeIo, EventStream and BulkBlob in that order with respective byte quanta of 64, 64, 32 and 16 KiB. Credit-blocked streams yield to eligible streams. Deficits accumulate so even a full blob frame can make progress under load. A quantum is a scheduling weight, not a chunk size.
3. **Inbound backpressure.** The receiver MUST pause socket reads at 2 MiB of pending work and resume only below 512 KiB. Charge the larger of encoded frame size and decoded payload size until the handler completes. Return credit with `WINDOW_UPDATE` as each frame is consumed (§4.4).
4. **Heartbeat.** Both endpoints send Control `PING` every 20 seconds on established links, including busy links. The receiver MUST echo the monotonic timestamp in `PONG`. An unanswered ping at the next tick closes the session.
5. **Relative Hop Deadlines & End-to-End Cancellation (Fixing P1-3):** `RPC_REQ` carries `remaining_budget_ms: u32` (NEVER sender wall-clock epoch `deadlineAt`!). Each forwarding hop decrements elapsed monotonic milliseconds and rejects if `<= 0`. When a caller aborts an `AbortSignal`, the client MUST transmit `0x04 RPC_CANCEL { 1: reason_code }` on `StreamId` (or QUIC `STOP_SENDING`), forwarded end-to-end to cancel remote SQLite/Git work immediately.

**Negotiated bulk credit.** When both peers select `CORE_BULK_WINDOW`, each direction on either carrier has an independent 8 MiB window shared by all Lane 5 streams. Debit each bulk frame by the maximum of 4096 bytes, its encoded size and 16 bytes plus the decoded payload length. Return that same charge through `WINDOW_UPDATE` after consumption. Exclude these frames from the ordinary stream and connection budgets and socket pause thresholds. The separate window bounds expanded data and the number of tiny frames queued behind a slow consumer. Other lanes keep their original limits. Without bit 10 the original limits also apply to Lane 5.

### 4.4 Normative 1-Indexed Deterministic CBOR Key Registry

Every CBOR-encoded `PWF3` frame payload MUST use **1-indexed positive integer map keys** encoded under RFC 8949 §4.2 Deterministic CBOR (keys sorted ascending, minimal length prefixes, no duplicate keys, no indefinite-length items):

| Lane / Frame | CBOR Integer Keys (`1..N`) |
|---|---|
| **Handshake** (`ClientInit`, `ServerAccept`, `ServerAuthPayload`, `ClientFinish`, `ClientAuthPayload`) | Defined in §3.2.4 |
| `Control 0x01 HELLO` / `0x02 HELLO_ACK` (Carrier B) | `{ 1: ver (u8=3), 2: peer_id (tstr), 3: peer_pk (bstr[32]), 4: features (u64), 5: profiles (map<u16,u16>), 6: scopes (u64), 7: sig (bstr[64]) }` |
| `Control 0x03 PING` / `0x04 PONG` | `{ 1: ts_mono_ms (uint u64) }` |
| `Control 0x05 ERROR` / `Rpc 0x03 RPC_ERR` | `WireError`: `{ 1: code (u16), 2: retryable (bool), 3?: retry_after_ms (u32), 4?: detail_code (u16), 5?: message (tstr <= 256 B) }` |
| `Control 0x06 WINDOW_UPDATE` | `{ 1: lane (u8), 2: stream_id (u32), 3: delta_bytes (u32) }` |
| `Control 0x07 KEY_UPDATE` | `{ 1: next_epoch (u8) }` |
| `Control 0x08 PEER_DIR_DELTA` | `{ 1: epoch (u64), 2: base_seq (u64), 3: new_seq (u64), 4: upserts (PeerSummary[]), 5: removes (tstr[]) }` |
| `Control 0x09 CLOSE` | `{ 1: code (u16), 2?: message (tstr <= 256 B) }` |
| `Control 0x0A GRANT_RENEW` | `{ 1: effective_scopes (u64), 2?: expires_at_ms (u64) }` |
| `Control 0x0B SESSION_ROLE` | `{ 1: role (u8), 2: receive_scopes (u64) }` (§6.1, new) |
| `Control 0x0C CARRIER_SIGNAL` | `{ 1: attempt (u32), 2: payload (bstr) }`. An empty payload ends the attempt. Requires bit 9 |
| `InteractiveRpc 0x01 RPC_REQ` | `{ 1: method (tstr), 2: remaining_budget_ms (u32), 3: params (DetCBOR), 4?: idempotency_key (tstr), 5?: route (§11.3) }` |
| `InteractiveRpc 0x02 RPC_OK` | `{ 1: result (DetCBOR) }` (for `collection.read`, `CollectionResponse` keys `1..9` in §8.2) |
| `InteractiveRpc 0x04 RPC_CANCEL` | `{ 1: reason_code (u16) }` |
| `InteractiveRpc 0x05 RPC_STREAM_ITEM` | `{ 1: seq (u32), 2: item (DetCBOR) }` |
| `EventStream 0x01 EVENT_BATCH` | `{ 1: sub_id (u32), 2: base_seq (u64), 3: new_seq (u64), 4: events (typed topic updates[]), 5?: string_table (tstr[]), 6: epoch (u64) }` |
| `EventStream 0x02 SUB_OPEN` | `{ 1: sub_id (u32), 2: topic (tstr), 3: scope_params (typed map), 4: resume (ReplayCursor), 5?: route (§11.3) }` |
| `EventStream 0x03 SUB_ACK` | `{ 1: sub_id (u32), 2: current (ReplayCursor) }` |
| `EventStream 0x04 SUB_CLOSE` | `{ 1: sub_id (u32), 2?: reason_code (u16) }` |
| `EventStream 0x05 SUB_RESET` | `{ 1: sub_id (u32), 2: current (ReplayCursor), 3: reason_code (u16) }` |

On each hop return consumed credit incrementally for **both** finite RPC_STREAM_ITEM sequences and persistent feeds. Account once per frame including its header, after consumption or downstream acceptance under backpressure. Send WINDOW_UPDATE for the charged bytes immediately or batch per lane and stream up to 32 KiB. Flush on reaching the threshold, before a credit stall, and on termination (success, error, cancellation or close) for any remainder on a live link. Never wait for RPC_OK to replenish a streaming call. Return unary credit on consumption. A subscription uses §8.5 and the same authorization rules as its initial read.

---

## 5. Pairing, Enrollment & Peer Trust Hygiene

Modeled on **Dormer's `pair.rs` / `nearby-pair-and-lock-audit.md` (PWR-544)** and **`t3code`'s `04_environment-auth.md` / `05_remote.md`**, `PWF3` collapses all 3 legacy HTTP pairing prefixes onto **one canonical endpoint family** (`/v3/fed/pair/*`) and supports CPace and nearby SAS pairing plus QR-pinned device enrollment on the shared session endpoint:

### 5.1 Canonical Endpoints & Pairing URI
- `GET /v3/fed/pair/info` — public capability/version discovery (rate-limited; reveals NO private state or peer list).
- `POST /v3/fed/pair/cpace` — Mode 1 (CPace PAKE one-time code/link exchange).
- `POST /v3/fed/pair/sas` — Mode 2 (Nearby LAN Commit-Reveal SAS exchange).
- **Pairing URI Format (Adopting `t3code` Fragment Rule):**
  ```text
  pwragent://pair?peer=<host_peer_id>&name=<url_encoded_label>&ep=<url_encoded_wss_or_lan_ep>#code=<base32_cpace_secret>
  ```
  The one-time CPace secret MUST live strictly in the URL **`#code=` fragment**, NEVER in the query string, so reverse proxies, Cloudflare Access logs, and hosted web origins never record it.

### 5.2 Mode 1 — One-Time Code / Link Pairing via CPace255 PAKE (Cloudflared, Tailscale, Outpost)
Used whenever peering across WAN, Cloudflared tunnels, Tailscale, or headless Docker/Linux Outposts:
1. Host generates a short-lived (default 5 min / 300 s TTL, single-use) high-entropy CPace pairing code (16–64 characters from the Crockford Base32 alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`; default 16 chars = 80 bits CSPRNG entropy) and a fresh public session identifier `sid` (16–64 bytes, recommended 16 B CSPRNG), and prints/displays the `pwragent://pair?...#code=...` URI / QR code.
2. Initiator (`Viewer`, role `A`) and Responder (`Host`, role `B`) execute **CPace255** per **`draft-irtf-cfrg-cpace-17`** (§7.2, Appendix A.5, `transcript_ir` ordering; note: NOT RFC 9807, which specifies OPAQUE) over `/v3/fed/pair/cpace` using **canonical, domain-separated, big-endian length-prefixed binary context and associated data** (Dormer P0-8 pattern — NEVER `JSON.stringify`!):
   ```text
   DSI = "CPace255"
   CI  = "PWF3-cpace-v3\0" || lp16(viewer_peer_id) || lp16(host_peer_id)

   AD_host =
       "PWF3-cpace-ad-host-v3\0"      (22 B)
    || lp16(host_peer_id)
    || lp16(host_display_name)
    || host_ed25519_pk                (32 B)
    || u64_be(offered_grant_scopes)   (8 B)

   AD_viewer =
       "PWF3-cpace-ad-viewer-v3\0"    (24 B)
    || lp16(viewer_peer_id)
    || lp16(viewer_display_name)
    || viewer_ed25519_pk              (32 B)
    || u64_be(requested_grant_scopes) (8 B)
   ```
   where `lp16(s) = u16_be(utf8_len(s)) || utf8_bytes(s)`, and `lv(b)` is the LEB128 varint length-prefixed byte string defined in `draft-irtf-cfrg-cpace-17` §7.2:
   ```text
   len_zpad = max(0, 127 - len(lv("CPace255")) - len(lv(PRS)))
   gen_str  = lv("CPace255") || lv(PRS) || lv(0x00^len_zpad) || lv(CI) || lv(sid)
   r_bytes  = SHA-512(gen_str)[0..32];  r_bytes[31] &= 0x7f
   G        = elligator2_map_to_curve(r_bytes)     // MUST be constant-time GF(2^255 - 19)!

   Ya = X25519(ya, G);  Yb = X25519(yb, G)
   K  = X25519(ya, Yb) = X25519(yb, Ya)            // MUST reject K == 0x00^32
   ISK = SHA-512(
       lv("CPace255_ISK") || lv(sid) || lv(K)
    || lv(Ya) || lv(AD_viewer)
    || lv(Yb) || lv(AD_host)
   )
   ```
   **Constant-Time Requirement:** Because `r_bytes` is derived directly from the secret pairing code `PRS`, implementations MUST compute `elligator2_map_to_curve` using constant-time fixed-limb `GF(2^255 - 19)` arithmetic (fixed public-exponent addition chains for `p - 2` and `(p - 1)/2`, branchless conditional select, constant-time canonical reduction, and scratch-buffer zeroization)—NEVER variable-time `BigInt` modular exponentiation or secret-dependent branching.
3. Both sides compute role-separated mutual Ed25519 confirmation signatures and derive the enrollment key:
   ```text
   confirm_digest  = SHA-256("PWF3-pair-confirm-v3\0" || ISK || AD_host || AD_viewer)
   sig_host        = Ed25519_Sign(sk_host,   "PWF3-pair-confirm-host-v3\0"   || confirm_digest)
   sig_viewer      = Ed25519_Sign(sk_viewer, "PWF3-pair-confirm-viewer-v3\0" || confirm_digest)
   confirm_mac_key = HKDF-SHA256(ikm = ISK, salt = sid, info = "PWF3-pair-confirm-v3\0", len = 32)
   enrollment_key  = HKDF-SHA256(ikm = ISK, salt = confirm_mac_key, info = "PWF3-pair-enrollment-v3\0", len = 32)
   ```
   Only after verifying the peer's role-separated confirmation signature does either peer atomically persist the pinned `Ed25519` public key and approved `grant_scopes`.

### 5.3 Mode 2 — Nearby Zero-Config Commit-Reveal SAS Pairing (LAN / Local Discovery)
Adopted from **Dormer `pair.rs`**, with the **Dormer PWR-544 audit hardening baked in from day 1**:
1. **Discovery (Untrusted Hint):** mDNS (`_pwragent-fed._tcp.local`) advertises host label, port, and truncated identity fingerprint. Discovery records are strictly advisory; non-private/link-local addresses are rejected on LAN browse (`t3code` rule: routes are untrusted hints).
2. **Commit (`Viewer → Host`):** Viewer sends `(viewer_peer_id, viewer_ed25519_pk, requested_grant_scopes, commitment)` where `commitment = SHA-256("PWF3-pair-commit-v3\0" || viewer_ed25519_pk || viewer_nonce_32)`.
3. **Challenge (`Host → Viewer`):** Host sends `(pair_id, host_peer_id, host_ed25519_pk, host_nonce_32)`.
4. **Reveal (`Viewer → Host`):** Viewer reveals `viewer_nonce_32`. Host verifies `commitment` in constant time (preventing nonce grinding by either side or an on-LAN MITM).
5. **Full-Transcript SAS & Normative Phonetic Word Encoding (Fixing Dormer Audit Medium Finding):** Both sides compute:
   ```text
   sas_digest = SHA-256(
       "PWF3-pair-sas-v3\0"
    || u8(3)
    || lp16(host_peer_id) || lp16(viewer_peer_id)
    || host_ed25519_pk    || viewer_ed25519_pk
    || host_nonce_32      || viewer_nonce_32
    || u64_be(requested_grant_scopes)
   )

   SAS_SYLLABLES[0..15] = [
     "ba", "ce", "di", "fo", "gu", "ha", "je", "ki",
     "lo", "mu", "na", "pe", "ri", "so", "tu", "va"
   ]
   ```
   and display BOTH:
   - **6-digit numeric code:** `String(u32_be(sas_digest[0..4]) % 1_000_000).padStart(6, "0")` (~19.93 bits), AND
   - **4-word phonetic mnemonic:** Extract the 12 nibbles of `sas_digest[4..10]` (high nibble first per byte), partition into 4 consecutive 3-nibble groups `(n0, n1, n2)`, and map each group to `SAS_SYLLABLES[n0] + SAS_SYLLABLES[n1] + SAS_SYLLABLES[n2]` (48 bits; **~67.9 bits combined** across disjoint digest bytes) alongside the exact requested authority summary (e.g., *"Read threads & run turns"* vs *"Watch-only"*).
6. **Operator Approval & Signed Pin:** Only after the host operator compares codes and clicks Approve does the host sign and return the approved `grant_scopes` (narrowed to operator selection) and persist the pinned peer.

### 5.3a Mode 3 — QR-pinned in-band device approval

Reserve `pair-` and `device-` for client enrollment and approved devices. The QR pins the host key and supplies a five-minute nonce. After verifying the signed ClientFinish for `pair-<nonce>`, the responder calls `observePairing` and ends the handshake without granting a session. Only the first candidate for a live nonce is eligible. Compare the first eight uppercase hexadecimal characters of SHA-256 over the UTF-8 string `PwrAgent pairing v3/<nonce>/<key>`, where key is the unpadded base64url device Ed25519 public key. Explicit approval consumes the nonce and pins the device. A fresh handshake as `device-<key>` is required.

### 5.4 Mandatory Credential & Authorization Hygiene (Dormer PWR-544 + `t3code`)
1. **OS Credential Store Protection:** Stable `Ed25519` private keys MUST be stored in macOS Keychain, Windows DPAPI/CNG, or Linux Secret Service where available. If headless/container environments fall back to file storage, enforce `0700` dir / `0600` file, verify owner/mode on every load, and surface an explicit degraded-storage indicator. The 1.6.x `Pwf3IdentityKeyStore` requires an available, encrypted backend. Desktop uses Electron `safeStorage`. Headless Outposts may use `file-key`. An unavailable or plaintext backend MUST NOT enable the carrier.
2. **Explicit Unattended-Access Labeling & Least Privilege:** Pairing UI MUST state explicitly what durable authority is being granted (Read-Only Viewer, Interactive Operator, Full Outpost/Admin) and default to the narrowest requested scope.
3. **Immediate Teardown on Revocation:** Revoking a peer in the Paired Devices UI MUST atomically (a) delete/tombstone the peer pin, (b) immediately terminate all active `PWF3` sessions and relayed routes for that peer with `0x0203 ERR_PEER_REVOKED`, and (c) cancel all in-flight RPCs/PTYs/forwards belonging to that peer.
4. **Per-Source + Global Rate Limiting:** Pairing HTTP routes MUST enforce BOTH per-source token buckets (e.g., 5 attempts / 60 s per source IP/subnet) AND a global ceiling (e.g., 20 attempts / 60 s, max 4 pending SAS prompts), preventing LAN DoS starvation.
5. **Anti-CSRF / Anti-DNS-Rebinding:** Pairing endpoints MUST reject requests carrying a browser `Origin` header, validate `Host`, and refuse forwarded-IP headers unless explicitly behind a configured tunnel.

---

## 6. Session Handshake, Capability Negotiation & Authorization

### 6.1 Session admission and roles

**Breaking change.** Reserve bit 8 (`CORE_NATIVE`, mask `0x100`) in both authenticated feature masks. Retain frame version 3 and `pwragent-fed.v3`. A responder MUST reject an offer without this bit before accepting it. The initiator MUST verify the signed selection contains it before sending ClientFinish. A missing bit in either direction terminates negotiation with local `ERR_UNSUPPORTED_VERSION` (send a typed error only on an authenticated channel). Apply the same test to Carrier B HELLO/ACK. A 1.6.27 peer cannot negotiate this contract. Never retry with the bit cleared, invoke an old method or downgrade.

After authentication and before application traffic each end MUST send exactly one encrypted `SESSION_ROLE`. Key 1 is a closed enum. Key 2 is the current grant for calls **into the sender**. For the responder it confirms the selected grant after pin narrowing. For reverse calls the initiator independently applies its pin and policy ceiling (default zero). Reject missing, repeated or invalid declarations and any role outside enrollment policy. Role changes require a new session.

| Role | Value | Permitted direction |
|---|---:|---|
| `client` | 1 | Initiate calls through a gateway and consume replies/streams. Receive mask zero. No owner, local catalog, Git publisher, terminal server, directory publication or transit route. |
| `owner` | 2 | Serve local resources and initiate authorized requests. No transit. |
| `gateway` | 3 | Forward and serve route discovery. No implicit local owner. |
| `dual` | 4 | Owner and gateway, with explicit destination selection. |

Operation **support** comes from intersected profiles and features. **Authorization** requires directional grants and owner policy. **Interest** begins empty and changes only by explicit requests and subscriptions (§6.4). None implies another. A phone can request PTY write or squash merge without offering either service. Thread creation always names the remote owner.

**Core features** (`u64`, bit positions)

| Bit | Constant | Meaning |
|---:|---|---|
| `0` | `CORE_ZSTD` | Zstd compression allowed on frames with `Flags.COMPRESSED_ZSTD` |
| `1` | `CORE_ID_TABLE` | Per-frame CBOR `string_table` ID interning supported (`t3code` pattern) |
| `2` | `CORE_COLLECTION_DELTA` | Unified `CollectionResponse.Delta` & `RangeUnchanged` supported |
| `3` | `CORE_PEER_DIR_DELTA` | Incremental `PEER_DIR_DELTA` supported |
| `4` | `CORE_PQ_MLKEM768` | Hybrid `X25519MLKEM768` KEX enabled |
| `5` | `CORE_RPC_CANCEL` | End-to-end `RPC_CANCEL` propagation supported |
| `6` | `CORE_BULK_RESUME` | Resumable Lane 5 `BulkBlob` transfers supported |
| `7` | `CORE_STREAM_RELAY` | Lane 4 relay setup, PTY reset and snapshot rebinding (§11.3) |
| `8` | `CORE_NATIVE` | Required for all methods, topics, frames and roles after negotiation |
| `9` | `CORE_CARRIER_UPGRADE` | Move the session to native QUIC (§3.3) |
| `10` | `CORE_BULK_WINDOW` | Independent Lane 5 credit (§4.3) and large file delivery receipts (§8.7) |
| `11` | `CORE_THREAD_INSPECTION` | View-only thread inspection with owner evidence (§8.5) |
| `12` | `CORE_HISTORY_WINDOW` | Read an authenticated bounded transcript viewport (§8.5) |
| `13` | `CORE_JOIN_RUNNING` | Use the same join-at-admission choice on authenticated computer routes (§8.6) |
| `14` | `CORE_PHONE_OPERATIONS` | Negotiate verified viewer operations and per-owner service coverage with CONNECT 17 (§6.1) |
| `15..63` | Reserved | Send zero and ignore unknown offers during intersection |

**Grant scopes** (`u64`, bit positions)

| Bit | Scope | Authorized Operations |
|---:|---|---|
| `0` | `SCOPE_NAV_READ` | Browse threads, projects, selected detail headers, collections, search |
| `1` | `SCOPE_TRANSCRIPT_READ` | Read thread transcripts, logs and attachment metadata |
| `2` | `SCOPE_THREAD_OPERATE` | Send turns, reply, approve/decline requests, interrupt, rewind |
| `3` | `SCOPE_THREAD_MANAGE` | Create/fork/archive/delete/rename threads, todos, dependencies, scheduled actions |
| `4` | `SCOPE_GIT_READ` | Read workspace Git summaries, branches, commits, diffs |
| `5` | `SCOPE_GIT_WRITE` | Checkout, create worktrees, commit, push, PR actions |
| `6` | `SCOPE_PTY_OPERATE` | Open/write/resize remote PTY sessions (Lane 4) |
| `7` | `SCOPE_TCP_FORWARD` | Open remote TCP service forwards (Lane 4) |
| `8` | `SCOPE_BLOB_READ` | Pull files & media blobs (Lane 5) |
| `9` | `SCOPE_BLOB_WRITE` | Push files & media blobs (Lane 5) |
| `10` | `SCOPE_FACTORY_OPERATE` | Factory runs, research execution and resource checkout leases |
| `11` | `SCOPE_MESSAGING_MANAGE` | Read/mutate messaging bindings & channel deliveries |
| `12` | `SCOPE_PEER_ADMIN` | Pair/revoke peers, relay administration, update host |
| `13..63` | Reserved | MUST be `0` |

**Starting point only.** At `9e206c5bd`, [ProductionPolicy](../../apps/desktop/src/main/federation/pwf3-production-policy.ts) offers `0xa8`, profiles 1–6 v1 and ceiling `1+2+16+64+128+512`. [Session](../../packages/federation/src/pwf3-transport/session.ts) gates relay setup under 1. Neither table defines the native target. §6.3 preserves the existing [collection masks](../../packages/federation/src/pwf3-navigation/policy.ts) and assigns realtime setup and data to 10/11 on every hop.

**Current offers.** An offer states what a build supports. A session uses only the intersection (§6.2). The pin and owner policy narrow its grant further. Profiles are `ID:version`.

| Offer | Core features | Profiles | Scope ceiling |
|---|---|---|---:|
| Phase 1 desktop (baseline, §6.1.1) | `0x1e9` | `{1:2,2:4,3:1,4:1,5:1,6:1,7:1,8:1,9:1,10:1,11:1,12:1,13:3}` | 8191 |
| Current desktop | `0x7ded` | `{1:2,2:26,3:1,4:1,5:4,6:1,7:3,8:3,9:1,10:1,11:4,12:1,13:30}` | 8191 |
| Verified phone | `0x51a0` | `{1:5,2:2,3:1,5:4,10:1,13:30}` | 639 |

- *Desktop.* Clear bit 0 when compression is disabled (`0x7dec`). Set bit 9 only while a native QUIC link is available (`0x7fed` with compression).
- *Verified phone.* The iPhone and the gateway's phone ingress each make this offer. The gateway includes profile 13 only after it verifies Cloudflare Access (§11.3.2), and the phone omits it while pairing. Unverified ingress and initial pairing omit bits 7, 12 and 14 and profiles 5 and 10 and offer THREADS_CORE 1 with a scope ceiling of 15. Dashboard coverage key 7 is true only for a reachable, authorized thread owner when both legs negotiate bit 12. Each device starts with read (3) or read and send (15). The offered mask is a ceiling. Only a local operator on the paired computer can add optional permissions to a sending phone.
- *Existing-thread settings (CONNECT 30).* `connect.settings` reads the exact owner/backend/thread. The existing `thread.model` and `execution.set` commands gain a phone route only with their `phoneSettings` input; one-shot receipt recovery uses `phoneSettings: true` at lookup key 6. Unmarked requests and command subscriptions preserve their earlier desktop meanings. A separate, default-off paired-device settings permission and explicit Full Access confirmation remain mandatory. See [the settings contract](../connect-thread-settings-contract.md).
- *One protocol.* The phone offer is a subset of the profiles and features above, at the versions listed. It uses the same endpoint, handshake, frames, deterministic CBOR, §6.3 registry, typed errors and intersection rules as a desktop. It is not a separate protocol or method table. It can consume PTY streams (§8.8). The preview gateway retains the bounded WebKit adapter and requires its own port forwarding permission.

**CONNECT 17 viewer operations.** Feature bit 14 (`CORE_PHONE_OPERATIONS`) allows a verified phone to receive dashboard coverage key 8. This optional field carries the approved extra scope bits for that owner. It requires thread access 7 and CONNECT 17 on both links. The gateway intersects the device approval with both directions of the current owner link and the corresponding owner policy and profile versions. Missing coverage never authorizes an operation. Narrow live grants immediately. Wider grants require a new session.

For Git, require WORKSPACE_GIT 2. A verified phone needs explicit Git read permission (16) plus 7. A merge also needs explicit merge permission (32), for 55 in total. A proposal uses `git.preflight` selector key 5 with a thread and an attached PR URL. The owner returns allowed methods and the exact source and target branches, head, base tip and queue requirement. `git.merge` binds this observation to a selected method and thread. The owner rechecks the current grants, holds, attachment, forge state and selection before publication. The GitHub queue may select the actual method. A viewer must never convert a queue proposal to a direct merge. Reuse the command identity and payload hash to look up an uncertain effect or replay a dropped answer. No phone call may request an admin bypass or remember a preference. Desktop peers retain `git.squashMerge` for WORKSPACE_GIT 1 and explicit desktop admin operations. Never retry a failed new operation through this older command.

A spoken squash confirmation requires WORKSPACE_GIT 3 on both the paired phone and any owner link. A phone offering this revision must preserve pending locks, mutes and approval opt-outs even if the user restores a setting before the next send. The gateway cancels the question on reconnect. The `git.merge` dispatch adds typed input key 4 with the Inbox key and 32-byte digest. The owner must recheck the card and policy at the write. Never remove this binding to reach an older owner. Ordinary merges and receipt lookups retain revision 2.

**Voice starts.** CONNECT 22 applies between desktops. The gateway issues a single-use reference binding the phone, gateway, source, destination, operation and live route. The owner checks its own grants and redeems the reference with `connect.admitStart` immediately before launch. For a voice card, a gateway with manage permission can request `identifyStart` on the inbox item. It matches the returned digest only against accessible IDs and verifies the selected destination with `connect.checkStart`. Without support or an exact match the card stays pending for a tap. An unanswered dispatch permits receipt lookup only.

**Attached reviews.** Require WORKSPACE_GIT 4 and CONNECT 21 on every leg for `git.review`. Use the existing Git read grants. Each call names the owner, thread, canonical PR or MR URL, full head, branch pair, available base revision and one section. The owner scopes each page to the exact attachment and verifies membership and provider revisions before and after reading the section. The provider’s original URL must match the attachment before any display fallback. Return only bounded checks, comments, reviews, discussion or diff text. A continuation pins the base and a diff continuation also pins its snapshot. Refuse changes and start a fresh inspection. Merge confirmation uses the live target tip from preflight, which can differ from a GitLab diff base.

The dashboard has one CONNECT revision per remote computer. When the owner link negotiates less than WORKSPACE_GIT 4, advertise at most CONNECT 20 for that computer. Keep its ordinary Git service bit if eligible. The phone checks its own negotiated Git revision. The gateway and owner both check the specific Git operation's minimum revision before delegating or accepting the request.

For the selected checkout, use `git.workingState` or `git.diff` with the thread in selector field 1 and `true` in field 2. The owner resolves the checkout. No caller path, ref or provider credentials are accepted. Status returns branch and change counts, a partial indicator, up to eight attached pull requests, a revision and a replay cursor. Pass the status revision in diff selector field 3. The diff covers tracked changes relative to the observed HEAD, up to 48 KiB of UTF-8 with explicit truncation. A status revision identifies the checkout, HEAD and porcelain state. Two edits can have identical counts and flags. Never use this revision as a content hash or as merge authority.

Open `events.subscribe/git` only for that owner and thread, with the selection marker and the cursor captured before the scan. Replay through the acknowledged position before displaying the first result. Each invalidation retires displayed diffs and coalesces into at most one trailing status read. The last subscriber leaving removes the source. An unopened cursor expires after 15 seconds. These operations require WORKSPACE_GIT 2, the existing navigation and transcript grants and Git read access. Keep the original directory subscription and desktop selectors for older peers.

For a terminal, require the explicit device permission for scope 64 in addition to 7, REALTIME_PTY 1, bit 7 and owner remote shell permission. A gateway also needs the current authenticated owner link to permit remote terminals. The viewer names a visible owner thread, never a path or background process. Reserve one odd Lane 4 id with `relay.pty` and bind the returned owner id with `pty.open` or `pty.reattach`. Attach only the matching `terminal` interest. Return output credit on consumption. The viewer can resize, detach or close an attached terminal. Disconnect and detach retire the stream immediately and the owner applies its existing shell grace period. A new session requires a new binding and snapshot. A verified phone's snapshot includes its thread identity. The owner keeps this screen in memory only. The durable reattach receipt omits the screen, including pending escapes.

The viewer permits eight attached shells, two outstanding output records per shell so the 32-record receive limit leaves room for control traffic. Each stream accepts at most 256 queued input or resize operations and 512 KiB pending bytes. Resize uses ordered `PTY_RESIZE` frames alongside input, without a durable command per change. Detaching rejects pending writes even if their last credit never arrives.

For a turn attachment, require scope 512 in addition to 7 and THREADS_CORE 2. The phone supplies `queuePolicy: "queue"` for staged `turn.start` inputs, including requests to join a running turn. Keep the original desktop version floor for `queuePolicy: "reject"`. A phone cannot use that policy. Only `resource.prepare` for a visible thread and purpose `turnInput`, its matching open, status, commit, abort and the corresponding `turn.start` references are available. A device cannot request a path, a download, a file push or an inbox import through this permission. Follow §8.7, with up to two phone uploads and one outstanding 48 KiB chunk per upload. The gateway transfers consumption credit only after owner acknowledgement. Verify the final barrier separately. Earlier pairings retain the bounded CONNECT 9 image path.

### 6.1.1 THREADS_CORE v2 — desktop thread inbox

[§8.7](#87-resources-and-raw-bulk-transfer) defines desktop thread attachments, including mixed batches. Require THREADS_CORE ≥2 and `SCOPE_BLOB_WRITE` (bit 9, mask `0x0200`) on each hop for uploads and use of their references, in addition to the turn's own authorization. Check `turn_input_blobs` and live session grants. A peer directory advertisement cannot authorize a transfer.

For B → A → C → D, B can preflight only B → A. Each gateway checks its incoming and outgoing sessions and D checks its incoming session. If A → C selects v1 or loses blob write, A refuses the transfer or reference. Never downgrade, send the prompt alone or retry through an embedded protocol. The verified phone's message images have a separate, limited exception in §8.7.

#### Historical vectors — retired Phase 1 desktop transport

The Phase 1 desktop row in §6.1 records a historical baseline. Use it and these vectors only to identify old captures. No current sender, gateway or owner may use this encoding, even on a link that negotiates THREADS_CORE v2. The Phase 1 baseline in §6.1 offered `0x1e9` (`0x1e8` without compression). The singleton profile map for THREADS_CORE v2 was `a1 02 02`.

The retired Lane 5 format wrapped each logical chunk in `ASCII("PWRBLOB1") || u32_be(header_bytes) || header || data`. Its `BLOB_OPEN` carried `u64_be(encoded_length) || u64_be(0) || SHA256(encoded_chunk)[32]`. The old Lane 2 `federation.envelope` arguments were `{1: fragment_index, 2: bytes, 3: final}` over UTF-8 JSON. A turn's `params.input` could contain `{"type":"federationBlob","transferId":"thread-file:1"}`.

**Retired encoding vector.** The single byte `61` (hex) followed this 325-byte UTF-8 header without a newline.

```json
{"kind":"envelope","envelope":{"id":"a","kind":"blob_chunk","protocolVersion":1,"sourceInstanceId":"B","targetInstanceId":"D","createdAt":1,"transferId":"thread-file:1","chunkIndex":0,"chunkCount":1,"totalSize":1,"sha256":"ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb","name":"a","inputType":"localFile"}}
```

Prefix hex `505752424c4f423100000145`, encoded length 338, open digest `6b6ebf4d8d0de965198e4307fb5574ae42dae2d54dd63025e012629fdbe40091`. ACK offsets for open, one data frame and barrier are 0, 338, 338. The final ACK payload is `0000000000000152`.

### 6.2 Strict Intersection, Anti-Escalation & Static Per-RPC Enforcement
- **Server Intersection:**
  - `effective_features = client.offered_features & server.supported_features`
  - `effective_profiles[k] = min(client.offered_profiles[k], server.supported_profiles[k])` for keys present in BOTH maps
  - `effective_scopes = client.requested_scopes & peer_stored_grant_scopes & server.policy_ceiling_scopes`
- **Client Anti-Escalation Check (Dormer P0-1):** Client MUST verify `(selected_features & ~offered_features) === 0`, every `selected_profiles[k] <= offered_profiles[k]`, and `(granted_scopes & ~requested_scopes) === 0`; any violation MUST abort the connection with `0x0101 ERR_PROTOCOL_VIOLATION`.
- Resolve the method **and** validated variant in §6.3. Require all listed profiles and bits before dispatch, on stream binding and while delivering data. Apply owner policy, contained-member restrictions and origin fences independently. A capability cached in a directory cannot authorize an operation.
- **In-Place Scope Narrowing / Renewal (`0x0A GRANT_RENEW`):** Policy updates or narrower scope refreshes apply in-place on the live session without tearing down healthy streams (`t3code` `09_connection-runtime.md` pattern); revoking a scope cancels only streams requiring that scope. After client authentication the responder intersects selected scopes with the current pin. If that narrows the selection it MUST send `GRANT_RENEW`. Each reconnect repeats negotiation under current policy, including after migration. A renewal applies to calls into its sender and MUST never restore a cleared bit.

### 6.3 Authoritative operation registry

Define each operation once in `@pwragent/shared`. Use small, dependency-free typed schema combinators for bounded integers, bytes, text, arrays, positive-key records and tagged unions. Infer TypeScript types and derive runtime decoders, compact projections, direction, profile, feature and grant checks, error sets, streaming rules and positive/negative fixture cases from those definitions. Keep deterministic CBOR and byte accounting in `packages/federation`. Validate after canonical decoding and string expansion, before dispatch or cache mutation. Reject extra keys, missing required fields and out-of-range values. No opaque backend params, unchecked casts, string errors or parallel mobile tables.

**Tag policy.** All enums and discriminated unions in this revision are closed, including collection rows, Delta ops, events, commands, resources and errors. There are no extensible array elements. Reject unknown tags and malformed known variants at any depth. Never skip an element or synthesize `Unknown`. Reject the whole containing value before applying any part of it. For an invalid EVENT_BATCH, close the subscription without advancing its applied cursor. A future profile must explicitly negotiate any extension and specify its decoding rule. Feature-mask intersection (§6.1) is independent of tagged-value validation.

T3Code's `orchestrationV2.ts`, `rpc.ts` and `orchestrationV2ShellWire.ts` demonstrate tagged commands, per-RPC input/success/error binding and compact decoding into one schema. Effect Schema offers those composition and inference tools, but would add a runtime to [shared](../../packages/shared/package.json) (currently `jsonc-parser` and `yaml`) and still need integer-key CBOR and Swift interoperability. Prefer the smaller dependency surface. Budget the custom validators with malformed fixtures and independent Swift and Python checks. Reconsider a runtime only after measuring shipped bundle deltas and validating transitives and disclosures under the [MIT and third-party policy](../third-party-license-notices.md). No dependency approval is implied.

**Canonical table.** IDs and masks below are decimal. A profile is v1 unless specified. Bit 8 always applies. Feature numbers are additional **bit positions**, grants are **masks** combined by OR. R means requester (client, owner or dual), O means selected owner or dual, G means gateway or dual. Responses, typed §7 errors and subscribed data travel in reverse. G may forward each row under §11.3. `Q` is a closed, bounded `domain.read` query/result union, `D` is the matching `command.dispatch` and `command.receipt` pair (§8.6). §8.9 partitions their variants. A profile MUST implement every required variant for the advertised direction. Partial UI coverage never changes the contract.

| Profile ID and name | Extra feature | Grant | Method or topic | Direction | Request → result or stream |
|---|---|---:|---|---|---|
| 1 NAVIGATION | 2 for deltas | 1 | `collection.read` | R→O for lists and projects, R→G for directory | §§8.1–8.2 → CollectionResponse |
| 1 NAVIGATION v2 | 2 for deltas | 1 | `collection.read` and corresponding collection subscription | R→O | THREAD_LIST `summary` (§8.1) |
| 1 NAVIGATION v3 | 2 for deltas | 1 | inventory summary metadata | R→O | Optional owner display name (§8.1) |
| 1 NAVIGATION v4 | — | 1 | selected review verification | R→O | One-shot exact summary (§8.1) |
| 1 NAVIGATION | 3 | 1 | directory topic | G→interested peer | §8.4 PeerDirDelta |
| 1 NAVIGATION | 5 | 3 | `search.content` | R→O | §8.2 scoped query → hits, end |
| 1 NAVIGATION v2 + 2 THREADS_CORE v5 | 5 | 3 | `search.threads` | R→O | §8.2 owner-wide search → ranked threads, summary |
| 1 NAVIGATION | — | 1 / 8 | Q / D | R→O | directory reads / placement and attention commands |
| 2 THREADS_CORE | — | 1 / 3 | `collection.read` | R→O | queue summary, subagents / audit, queue entry → page variants |
| 2 THREADS_CORE | — | 1 / 3 | `thread.describe` / `thread.history` | R→O | §8.5 header / history window |
| 2 THREADS_CORE v4 | — | 3 | `thread.history` | R→O | §8.5 optional desktop entries |
| 2 THREADS_CORE | 12 | 3 | `thread.window` | R→O | newest screen, one earlier interval or a point read |
| 2 THREADS_CORE | — | 3 | `thread.subscribe` | R→O | transcript scope → §8.5 stream |
| Topic's profile | — | source mask | `events.subscribe` | R→O/G | §8.5 typed topic → stream |
| 2 THREADS_CORE | — | 1, 3 or 4 / 4, 7 or 8 | Q / D | R→O | thread metadata or sensitive read / operate, submit or manage (§8.6) |
| 2 THREADS_CORE v3 | — | 519 | D | durable inline turn files and their receipts (§8.6) |
| 2 THREADS_CORE v2 | 6 for resume | 256 / 512 | `resource.prepare`, `resource.open`, `resource.commit`, `resource.abort`, `resource.status` | R→O | §8.7 download / upload and Lane 5 |
| 3 THREAD_TODOS | — | 1 / 8 | `collection.read`, Q / D | R→O | todos and reviews / mutations |
| 4 THREAD_DEPENDENCIES | — | 1 / 8 | `collection.read` / D | R→O | edges / mutations |
| 5 WORKSPACE_GIT | — | 17 / 32 | `collection.read`, Q / D | R→O | dirs, branches, commits, PRs, status, diff / writes |
| 5 WORKSPACE_GIT v2 | 14 on phone routes | 19 (23 on phone routes) / 55 | Q, `events.subscribe/git`, D | R→O via optional G | selected checkout reads and changes / conditional preflight, merge and receipt |
| 5 WORKSPACE_GIT v3 | 14 on phone routes | 55 | D | R→O via optional G | squash merge bound to a voice confirmation and Inbox card |
| 5 WORKSPACE_GIT v4 | 14 on phone routes | 19 (23 on phone routes) | Q | R→O via optional G | attached review pages with CONNECT 21 |
| 6 SCHEDULED_ACTIONS | — | 1 / 8 | `collection.read` / D | R→O | actions / upsert, cancel, run |
| 7 MESSAGING | — | 2048 | Q, D | R→O | destinations and bindings / delivery |
| 8 FACTORY | — | 1024 | Q, D | R→O | projects, runs and policies / steps and fencing. Version 2 adds optional `peerQuery.recovery` on `factory.items` for attempt provider and budget, UX and quota holds, current failure and skipped prompts. Omit the flag to receive the version 1 reply. |
| 9 RESEARCH | — | 3 / 1028 | Q / D | R→O | runs and items / work and harness |
| 10 REALTIME_PTY | 7 for relay or rebind | 64 | Q, D, `relay.pty` | R→O via optional G | §8.8 terminal control and Lane 4 |
| 11 REALTIME_TCP | 7 for relay | 128 | Q, D, `relay.tcp` | R→O via optional G | §8.8 service lease and Lane 4 |
| 12 RESOURCE_CHECKOUTS | — | 1024 | Q, D | R→O | authority v2 state / allocation and generation |
| 13 CONNECT | — | 3, 7 or 15 within current grants | v2 Lanes 2–3, v3 conditional owner head reads, v5 routed thread access, v6 removal of one owner’s dashboard rows (phone ingress only), v7 routed actions, v8 localhost pages (phone ingress only), v9 message images, v10 new-thread settings, v11 action inbox, v12 steering, v13 transcript pictures, v14 turn activity, v15 live voice (phone ingress only), v16 taking back a dismissed to-do, v17 authorized viewer services and durable inbox decisions (§6.1), v18 steps of a slow thread start, v19 voice playback completion (phone ingress only), v20 Dreaming and Factory summaries, v21 attached review pages, v22 voice start admission, v23 sibling phone grants and v24 placement (desktop only), v25 computer picker (phone ingress only), v26 Factory board, v27 Full Access voice launch (phone ingress only), v28 files that a reply links, v29 same-session voice text and pending-open receipts (phone ingress only), v30 existing-thread settings | client↔gateway↔owner | trusted dashboard and thread access (§11.3.2) |
| 1 NAVIGATION + admin policy | — | 4096 | Q, D | R→O/G | host, peer and Outpost administration, including shutdown and update snapshots |

FACTORY v3 adds the selected thread read (`factory.items` with `peerQuery.verifyThread`) and an operator retry of one failed Verify attempt (`factory.step` with `factoryAction.verifyRetry`). Both require THREADS_CORE v5. The read requires scopes 1025 and the retry requires 1028 plus the existing operator checks. Requests without these fields retain the negotiated v1 or v2 behavior.

Every collection additionally requires profile 1. Bit 2 gates RangeUnchanged and Delta for all collections. Without it return Page or Unchanged. Require bit 5 for cancellable operations and propagate RPC_CANCEL with the original route. Composite operations require the union of prerequisites, e.g. Git write for a Factory PR, profile 2 v2 and blob-write for attached files, transcript access for transcript media. Preserve stricter operation-specific policy. The table assigns **new** native semantics to existing numbers. No grant is inferred from a legacy capability.

### 6.4 Client interest budget

Producers MUST filter by caller, scope and active interest before delivery. Forwarders propagate cancellation and release upstream feeds when the last eligible subscriber leaves. Start with one live transcript. During rapid switching enforce a configured total cap of 2–4, evicting the least recently used before opening another. A cached transcript needs no subscription. On backgrounding drop unused feeds, retain applied cursors and resume only requested views.

Limit traffic to bounded pages, selected detail, visible or watched status and active streams. Git status requires a watched workspace. PTY output requires attachment. Detach or unsubscribe preserves the terminal until explicit close or independent owner lifecycle termination. Unrelated owners MUST generate zero unsolicited inventory, transcript, Git or PTY delivery. Desktop and mobile share all operations, responses, resources, events and errors. A new screen MUST NOT require a device-specific method.

---

## 7. Closed Typed Error Registry & Local IPC Contract

### 7.1 Closed `WireErrorCode: u16` Registry (Fixing P0-6; Dormer P0-3 Analogue)

Every `Control 0x05 ERROR` and `InteractiveRpc 0x03 RPC_ERR` frame carries a deterministic CBOR `WireError` map:
```text
WireError = {
  1: code: u16,                // MUST be from the closed registry below
  2: retryable: bool,          // MANDATORY (fixes P1-9 dead retryable field)
  3?: retry_after_ms: u32,     // Optional backoff hint when retryable == true
  4?: detail_code: u16,        // Optional domain sub-code
  5?: message: tstr (<= 256 B) // Human diagnostic ONLY — NEVER parsed by code!
}
```

| Range | Code | Constant | Retryable | Semantics |
|---|---|---|---:|---|
| **0x01xx Transport & Framing** | `0x0101` | `ERR_PROTOCOL_VIOLATION` | `false` | Bad magic, non-canonical CBOR, reserved bits set, anti-escalation failure |
| | `0x0102` | `ERR_UNSUPPORTED_VERSION` | `false` | Peer requires incompatible `PWF3` major version (`upgrade_required`) |
| | `0x0103` | `ERR_FRAME_TOO_LARGE` | `false` | Frame exceeds lane `max_payload_len` (pre- or post-decompression) |
| | `0x0104` | `ERR_DEADLINE_EXCEEDED` | `true` | Relative `remaining_budget_ms` expired before completion |
| | `0x0105` | `ERR_CANCELLED` | `false` | Stream/RPC cancelled via `RPC_CANCEL` or `AbortSignal` |
| | `0x0106` | `ERR_FLOW_CONTROL_EXCEEDED` | `false` | Peer violated credit window |
| **0x02xx Auth & Policy** | `0x0201` | `ERR_AUTH_FAILED` | `false` | Signature verification, AEAD tag, or CPace/SAS proof failed |
| | `0x0202` | `ERR_SCOPE_DENIED` | `false` | Session lacks required `grant_scopes` bit for RPC/operation |
| | `0x0203` | `ERR_PEER_REVOKED` | `false` | Peer pin or grant has been revoked (immediate teardown) |
| | `0x0204` | `ERR_RATE_LIMITED` | `true` | Pairing or RPC rate limit exceeded (honor `retry_after_ms`) |
| | `0x0205` | `ERR_LINK_ORIGIN_FENCED` | `false` | Non-full-access delegated peer attempted out-of-origin mutation (`t3code` rule) |
| **0x03xx Routing & Availability** | `0x0301` | `ERR_PEER_OFFLINE` | `true` | Target peer is not currently connected |
| | `0x0302` | `ERR_PEER_DISCONNECTED` | `true` | Target peer disconnected mid-request |
| | `0x0303` | `ERR_PROFILE_UNSUPPORTED` | `false` | Target peer lacks required `domain_profile` or minimum version (`upgrade_required`) |
| | `0x0304` | `ERR_OVERLOADED_BUSY` | `true` | Owner/pool concurrency or memory gate saturated (`retry_after_ms` set) |
| **0x04xx Collection & Domain** | `0x0401` | `ERR_CURSOR_EXPIRED` | `true` | Stale continuation or unavailable replay cursor. Restart pagination at page 1 or fetch a fresh topic snapshot (§8.5). |
| | `0x0402` | `ERR_ITEM_TOO_LARGE` | `false` | Single indivisible item exceeds codec budget (hard bug signal; MUST NOT occur on normal schemas) |
| | `0x0403` | `ERR_ANCHOR_NOT_FOUND` | `false` | Requested anchor ID does not exist in collection |
| | `0x0404` | `ERR_INVALID_REQUEST` | `false` | Schema validation failed at codec boundary |
| | `0x0405` | `ERR_RESOURCE_NOT_FOUND` | `false` | Thread, repo, blob, or PTY session does not exist |
| | `0x0406` | `ERR_CONFLICT` | `true` | Optimistic concurrency / revision / lease conflict |
| **0x05xx Internal** | `0x0501` | `ERR_INTERNAL` | `true` | Unexpected owner fault (never leaks raw stack traces over wire) |
| | `0x0502` | `ERR_BACKEND_UNAVAILABLE` | `true` | Provider harness (Codex/Claude/ACP) restarting or unavailable |
| | `0x0503` | `ERR_STORAGE_IO` | `true` | Local SQLite/filesystem I/O failure |
| | `0x0504` | `ERR_UPGRADE_REQUIRED` | `false` | Explicit operator upgrade action required (replaces all 6 broken English upgrade strings!) |

### 7.2 Mandatory Discriminated Electron IPC Result (`Pwf3IpcResult<T>`)

Because Electron's `ipcMain.handle` strips custom properties from thrown `Error` objects across `contextBridge`, **every** `PWF3`-backed IPC handler MUST return a structured discriminated union instead of throwing domain errors:
```ts
export type Pwf3IpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WireError };
```
**Normative Lint Rule:** Application, pool, and renderer code MUST branch exclusively on `error.code` (exhaustive `switch` over `WireErrorCode`). Substring or regex inspection of `error.message` for control flow is **prohibited** and enforced by a custom oxlint/review rule.

---

## 8. Normalized Domain Schemas & Unified Collection/Delta Protocol

### 8.1 Strict 4-Type Schema Separation (Fixing P0-4 & P0-5)

`PWF3` splits the 107-field `NavigationThreadSummary` and 79-field `NavigationRow` into **4 strict, non-overlapping wire projections** (encoded with integer CBOR keys + optional per-frame `string_table`):

1. **`ThreadIndexRow` (Sidebar / Attention / Lens Rows — Target ≤ 250 B/row in CBOR):**
   The full projection uses keys 1–17 in order. Required keys are 1 thread ID (text), 3 root ID (text), 4 title (text), 5 status flags (u32), 6 provider kind (u8), 7 attention rank (u64), 8 updated milliseconds (u64), 10 linked repo count, 11 unread count, 12 pending count, 14 queue depth (counts u16), 16 row revision (first 16 bytes of SHA-256 of the canonical row excluding 16) and 17 exact backend (text). Optional keys are 2 parent ID, 9 primary repo key, 13 PR badge count and 15 link origin. Field 6 groups Codex (1), Claude (2) and ACP (3). It cannot replace field 17 (e.g. `acp:antigravity`).

   The compact projection requires only 1, 4, 6 and 17, permits 2 and 8, and forbids other keys. The selected projection determines the closed row schema on every client. An omitted count is unknown. Revision and baseline keys include the projection.
   - **Prohibited in `ThreadIndexRow`:** Peer capability arrays, viewer-local UI state (collapse maps, local drafts), full `workspaceDirectories`, branch arrays, recent commits, audit logs, sub-agent transcripts, or full PR payloads.
   - Measure encoded sizes against the target at the codec boundary.

   **NAVIGATION profile 1, version 2.** Add one `summary` projection. Only `{1:"lens", 2:"summary", 3:{1:"inventory"}}` and `{1:"exact", 2:"summary", 3:ThreadKey}` are valid. Require v2 at each hop for these reads and their subscriptions. Reject v1 with `ERR_PROFILE_UNSUPPORTED`. The existing `compact` and `full` shapes remain unchanged, including on the inventory lens.

   - Start with the compact fields. Require 18 attention reason (`recent`, `approval`, `input`, `question`, `failed`, `held`, `blocked`, `running` or `review`) and 19 inbox membership (bool). Localize labels on the viewer. Optional fields are 20 project label (100 UTF-16 units), 21 linked reviews (1–8), 22 total reviews (u32, present exactly with 21 and at least its length), 23 preview (160 units), 25 pinned (true only) and 27 creation time (u64 milliseconds). Omit 24 and 26. Truncate only at a Unicode scalar boundary.
   - Each link requires 1 provider, 2 organization, 3 repository, 4 positive u32 number, 6 check state and 7 lifecycle. Allow 5 title (160 units), 8 review state, 11 merge state, 13 forge kind, 14 checks running and 16 queue state. Use the closed enums and bounds in [the registry](../../packages/shared/src/contracts/pwf3-registry.ts).
   - Only an exact selection for the authorized ThreadKey may also carry 9–10 base and head ref names, 12 head SHA, 15 queue kind, 17 removal reason, 18–21 file, addition, deletion and commit counts, 22 base SHA, 23 allowed merge methods and 24 queue position. The source is the owner's cached navigation snapshot. No forge URL, paths, commit lists, logs, live Git queries or merge authority. `THREAD_PRS` and Git operations keep their own profile and grants. A one-shot selection never advances or replaces the live list or history subscription.
   - A device using this projection negotiates at least NAVIGATION v2 and THREADS_CORE v1. Its list window requests at most 50 rows. Read an updated title with `exact/compact`. `thread.history` remains keys 1–4. A device's authenticated receive grant at the owner must include all of mask 7 to submit a text turn. The owner rechecks policy at dispatch.

2. **`ThreadDetailHeader` (Selected Thread Header — Guaranteed Bounded Regardless of Repo Count!):**
   - Core thread runtime metadata, active model/mode, provider session state, active lock/lease, compact **`workspace_summary_count: u16`**, inline **`WorkspaceGitSummary[]`** (at most **16** compact summaries inline; if `> 16`, additional repos load via `CollectionId.WORKSPACE_DIRS`!), and a **`collection_manifest: Map<CollectionId, CollectionSummary { count, rev }>`** for lazy-loaded panels (PRs, sub-agents, audit logs, queue, scheduled actions, todos, dependencies).

3. **`WorkspaceGitSummary` (Fixing P0-4 — ≤ 180 B/repo Instead of 30.8 KiB/repo!):**
   ```text
   WorkspaceGitSummary = {
     1: dir_id: tstr / str_ref,
     2: path: tstr / str_ref,
     3: repo_key?: tstr / str_ref,
     4: head_branch?: tstr / str_ref,
     5: head_sha_short?: tstr,
     6: git_flags: u16,          // DIRTY | DETACHED | WORKTREE | MERGE_IN_PROGRESS | HAS_UPSTREAM
     7: ahead: u16,
     8: behind: u16,
     9: branch_count: u16,       // Count ONLY — never inline 5×100 branch arrays!
    10: commit_count: u16,       // Count ONLY — load commits on demand!
    11: git_rev: bstr[16]        // Canonical CBOR hash for instant unchanged checks
   }
   ```
   Bound inline summaries by both count and encoded bytes. Page the remainder.

4. **Canonical Deduplicated `BranchEntry` (Loaded On-Demand via `CollectionId.WORKSPACE_BRANCHES`):**
   Replaces all 5 redundant arrays (`branches`, `baseBranches`, `branchDetails`, `baseBranchDetails`, `handoffBranches`) with ONE deduplicated paged collection:
   ```text
   BranchEntry = {
     1: name: tstr,
     2: flags: u8,               // 0x01 LOCAL | 0x02 REMOTE | 0x04 BASE | 0x08 IN_USE | 0x10 HANDOFF_PINNED
     3?: last_commit_at_ms: u64
   }
   ```

### 8.2 Unified `CollectionRead` / `CollectionResponse` Primitive (Fixing P0-10 & P0-11)

All **7** legacy pagination contracts (`NavigationQueryPage`, `ownerPagePatch`, `windowPagePatch`, `windowProjectProof`, selected-detail collections, queue projection, scheduled actions, project pages, and peer directory replacement pages) collapse into **ONE** RPC method (`collection.read`) on Lane 2:

```text
CollectionId: u16 =
  0x0001 THREAD_LIST          (lenses, attention, project-scoped, search)
  0x0002 PROJECT_DIRS         (directory tree / workspace roots)
  0x0003 WORKSPACE_DIRS       (linked repos for a thread when > 16)
  0x0004 WORKSPACE_BRANCHES   (deduplicated BranchEntry for one repo)
  0x0005 WORKSPACE_COMMITS    (recent commits for one repo)
  0x0006 THREAD_QUEUE         (queued turns for a thread)
  0x0007 THREAD_PRS           (PRs, stacks, CI watches for a thread)
  0x0008 THREAD_SUBAGENTS     (sub-agent tasks & pending wakes)
  0x0009 THREAD_AUDIT_LOGS    (permission, binding, failure, rewind logs)
  0x000A SCHEDULED_ACTIONS    (scheduled thread actions)
  0x000B THREAD_TODOS         (thread to-do items)
  0x000C THREAD_DEPENDENCIES  (thread dependency graph edges)
  0x000D PEER_DIRECTORY       (initial/resync peer directory snapshot)
```

- **Request (`CollectionRead`):**
  ```text
  {
    1: collection_id: u16,
    2: scope_params: DetCBOR,        // Canonical scope (lens, filter, thread_id, dir_id)
    3?: cursor: bstr (<= 64 B),      // Opaque owner-minted cursor (never parsed by client!)
    4?: page_limit: u16,             // Soft item cap (default 50, max 200)
    5?: anchor_id: ThreadKey / tstr, // ThreadKey for THREAD_LIST, stable item ID otherwise
    6?: known_rev: bstr[32],         // Full-collection revision for instant Unchanged
    7?: known_baseline: {            // Optional single-mechanism delta baseline
          1: baseline_token: bstr[16],
          2: range_rev: bstr[32]
        },
    8?: resume: ReplayCursor,        // Last applied collection cursor (§8.5)
    9?: known_range: [{1: page_limit, 2: baseline_token, 3: range_rev}] // THREADS_CORE v12
  }
  ```
- **Response (`CollectionResponse` — 4 Mutually Exclusive Variants, 1-indexed DetCBOR keys `1..11`):**
  1. **`1 = Unchanged`**: `{ 1: 1, 2: collection_rev (bstr[32]), 3: snapshot (ReplayCursor) }` — entire collection matches `known_rev`.
  2. **`2 = RangeUnchanged`**: `{ 1: 2, 2: collection_rev (bstr[32]), 3: snapshot (ReplayCursor), 4: range_rev (bstr[32]), 7?: next_cursor (bstr <= 64 B) }` — requested page window matches `known_baseline.range_rev`.
  3. **`3 = Page`**: `{ 1: 3, 2: collection_rev (bstr[32]), 3: snapshot (ReplayCursor), 4: range_rev (bstr[32]), 5: baseline_token (bstr[16]), 6: items (Item[]), 7?: next_cursor (bstr <= 64 B), 8?: total_hint (u32), 9?: string_table (tstr[]) }` — full page encoded in a single `O(k)` pass.
  4. **`4 = Delta`**: `{ 1: 4, 2: collection_rev (bstr[32]), 3: snapshot (ReplayCursor), 4: range_rev (bstr[32]), 5: baseline_token (bstr[16]), 6: ops (DeltaOp[]), 7?: next_cursor (bstr <= 64 B), 8?: total_hint (u32), 9?: string_table (tstr[]) }` — unified delta ops shared identically across Federation AND local Electron IPC:
     - `Keep(prior_idx: u16)` = `[1, prior_idx]`. Match duplicate rows with distinct prior slots.
     - `Insert(item: Item)` = `[2, item]`.
     - Strict validator enforces `0 <= prior_idx < prior.length` and rejects invalid references fail-closed in one shared `applyCollectionDelta()` function in `packages/federation`.

Response key 10 is optional scope-specific metadata on any variant. For inventory `summary`, NAVIGATION v2 permits only `{1: coverageState}` with `checking`, `degraded` or `complete`. The inventory owner includes coverage even on empty pages. Include all returned metadata in the collection revision. Never repeat metadata on each row.

**Retained lens ranges (THREADS_CORE v12).** Require `CORE_COLLECTION_DELTA` and the existing navigation grant. On an unanchored `THREAD_LIST` full lens head (inbox, recents or attention), request key 9 may accompany key 7. Disallow keys 3, 5, 6 and 8. Offer 1–16 consecutive retained windows, each with a page limit of 1–200, a 16-byte token and a 32-byte range revision. A gateway drops key 9 on an older hop and drops both proofs without bit 2.

Read the current authorized projection once. Follow only the owner's fresh cursors. Check each proof against its own authenticated scope, offset and limit. A missing or stale proof can cost a full page. Always return current membership, order, metadata and continuations. Recheck authority before delivery.

Only a reply to key 9 may append key 11, a nonempty prefix of the offered windows in order. Each child is a Page, Delta or RangeUnchanged with the head's collection revision and replay cursor. It inherits key 10 and omits keys 10 and 11. Stop at the end of the collection or before exceeding the single RPC frame budget. The viewer follows the last returned cursor for any remaining pages.

**Mounted group pages (THREADS_CORE v18).** On `domain.read/navigation.workspace`, selector key 11 (`ownerPageBase`, text up to 128 bytes) requires v18 at every hop. Only a main-sidebar `pins` read of full `group-members` rows with `pageIdentity` may offer it. Send the empty string to request a new base or echo a retained page token. The head can also offer its complete revision. Continue only with a fresh owner cursor. An older route uses the existing complete revision and full pages.

The owner reads the authorized page before comparing it to the viewer's base. Only a request with key 11 can receive result key 12 (`ownerPagePatch`). It carries a new token (key 1) and optional delta (key 2). Tokens are opaque nonempty text up to 128 bytes. A token alone accompanies a full page. A delta names the offered base (key 1) and lists one slot per output entry (key 2), up to the requested limit of 100 or fewer. Each `-1` takes the next transmitted thread. Each zero-based prior index reuses a distinct retained entry. A pair of index and order key replaces that entry's order key. Consume every transmitted thread exactly once. All other metadata comes from this response. A complete unchanged acknowledgement carries no patch and preserves the held pages for the same epoch.

Match the requester, session, query, owner epoch, original page offset and requested limit. A change in row size can shift the boundary between pages. For a continuation the viewer may offer the corresponding overlapping continuation from the previous read. The owner checks the token at its original offset and compares only rows in the newly authorized page. A missing or expired base yields a full page. The viewer checks the returned offset against the number of rows already read in the current generation. If the viewer cannot reconstruct a bounded page, retry once without either proof. Reject gaps, overlaps and changes of owner epoch across root batches before publishing any rows.

**NAVIGATION profile 1, version 3.** On a direct authenticated inventory read the owner MAY add key 2 to that metadata for its resolved display name (nonempty trimmed text, at most 64 UTF-16 units, no control or format characters). Connect uses the federation short name, falling back to the instance label. A rename invalidates the summary through the existing subscription. Omit key 2 for older sessions. A name confers no authority and cannot replace a pinned identity, select a route or key any data. No new operation, directory access or grant is required.

**NAVIGATION profile 1, version 4.** A Connect device MAY add scope key 4 `{1: provider, 2: org, 3: repo, 4: number}` to the direct `exact/summary` selection for a ThreadKey. The key uses the review identity in link fields 1–4. Request a single row with page limit 1. Reject subscriptions, routes, cursors, anchors and reuse hints. Older peers keep the ordinary exact selection.

The owner must match the key to a visible attachment of this local thread before looking up its owner-held URL. Recheck access and attachment after the lookup. The owner enforces existing forge read policy and request budgets. This selection grants no general forge access or merge capability. Neither credentials nor URLs cross this boundary.

Return one Page with one matching thread and one matching link. Only a successful provider observation may include response metadata `{1: observedAtMs}` (positive Unix milliseconds from the owner). Include it in the revision. Missing metadata denotes an unverified fallback. An inventory read or an ordinary exact selection never triggers a provider request or supplies this timestamp. A viewer must never substitute its screen clock or reuse checks across heads.

Key 8 on **both Page and Delta** is optional `total_hint`, an unsigned integer in `0..4294967295`. Zero is present. Reject overflow, negative and noninteger values. One shared decoder MUST preserve this field through budget encoding, RPC, relay, IPC, cache and mobile. Never re-decode and patch it. On Unchanged or RangeUnchanged reject key 8. Request key 8 is a different field.

**Scope contract.** `ThreadKey = {1: threadId, 2: backend}` (nonempty text) represents the exact pair `(backend, threadId)` within an owner. Use it for lookup, anchors, membership, parent/root resolution, deltas, subscriptions and receipts. Resolve bare parent/root fields only within that backend. Namespace viewer caches by owner too. Collection continuation cursors are opaque binary tokens bound to owner, caller, collection, canonical scope, projection, ordering and snapshot revision. Reject stale or mismatched continuations with `ERR_CURSOR_EXPIRED`. Validate the continuation before considering a baseline.

**Delta baselines.** A baseline identifies the prior window. Its token and range revision MUST match retained authorized rows for the same owner, caller, collection, canonical scope, projection, ordering contract and window selector (including anchor and limit). A refresh MAY use that validated baseline across snapshot revisions, including a change in row order under the same sort rule. Do not send a stale pagination cursor to refresh a window. An exact `known_rev` match permits Unchanged without a baseline. Otherwise, if the baseline is missing, mismatched or evicted, return an authorized Page instead of indexing unknown rows. Apply Keep indices against the validated prior window, verify the resulting range revision and atomically replace the window and replay cursor. A baseline never proves replay continuity.

| Collection | Key 2 scope map (native target) | Projection |
|---|---|---|
| THREAD_LIST | `{1: kind, 2: projection, 3: selector}` | §8.1 `full`, `compact` or `summary` (NAVIGATION v2) |
| PROJECT_DIRS | `{1: roots}` or `{1: children, 2: projectKey}` | key, label, path |
| WORKSPACE_DIRS / THREAD_PRS / THREAD_SUBAGENTS / THREAD_AUDIT_LOGS | ThreadKey | summary / PR org, repo, number, title / monitor, task, title / transition ID, modes, status, time |
| WORKSPACE_BRANCHES / WORKSPACE_COMMITS | `{1: dirId}` | BranchEntry / commit summary |
| THREAD_QUEUE | `{1: ThreadKey, 2: summary}` or `{1: ThreadKey, 2: entry, 3: queueEntryId}` | ID, origin, display text, created time, position, paused, revision. Entry adds authorized input and resource refs. |
| THREAD_TODOS / THREAD_DEPENDENCIES | `{1: thread, 2: ThreadKey}`, `{1: project, 2: projectKey}` or `{1: feed, 2: feedId}` | ID, title, status / ID, mode, onFailure. Include owning ThreadKey and edge endpoints where applicable. |
| SCHEDULED_ACTIONS | thread or project scope above | ID, kind, status, display text, scheduled time |
| PEER_DIRECTORY | `{1: visible}` | authorized PeerSummary only |

Tags are text literals. Ordered field lists use consecutive positive map keys from 1. List selectors are closed by kind. `lens` takes `{1: lensId, 2?: filter, 3?: attentionLease}`, `project` takes `{1: projectKey, 2?: group}`, `exact` takes one ThreadKey, `archive` takes 1–200 ThreadKeys and `search` takes `{1: query, 2?: projectKey, 3?: lensId}`. Use registered filters, groups and owner ordering, including pins and attention leases. Preserve view-only archive lookup. Apply authorization and filtering **before** ranking, totals and paging. Unsupported selectors, projections or combinations MUST return `ERR_INVALID_REQUEST` without enumerating a broader inventory. A valid absent anchor returns `ERR_ANCHOR_NOT_FOUND`.

Content search uses `search.content {1: ThreadKey or project scope, 2: query, 3: limit (1..200)}`. Stream ordered Lane 2 items `{1: ThreadKey, 2: turnId, 3: itemId, 4: excerpt}` and end with RPC_OK carrying the hit count. Propagate RPC_CANCEL through every hop and stop owner work.

**Owner-wide thread search.** `search.threads` runs the owner's full thread search once. It requires NAVIGATION v2, THREADS_CORE v5 and `CORE_RPC_CANCEL` on every hop. The request is `{1: query, 2: limit (1..100), 3: filters, 4?: contentMode, 5?: semanticMode}`. `filters` carries the backend, archive, date, project, directory, model and thread-state filters. The viewer removes its own machine filter before sending.

- The owner MUST list threads under the rules that THREAD_LIST uses for this viewer. It MUST apply every filter before ranking and limiting. Title and other metadata matches count as well as transcript matches.
- Stream one Lane 2 item per matching thread, in rank order and at most `limit` items. Each item carries the thread identity, title, timestamps, project, score, match reasons and snippets. Scores are canonical decimal text.
- End with RPC_OK carrying the item count, `truncated`, the applied filters and the searched and unavailable scopes. A receiver MUST reject a count that differs from the items it received.
- Recheck the viewer's detail grant and route before each item and before the terminal reply. After a withdrawal, end with `ERR_SCOPE_DENIED`. Propagate RPC_CANCEL through every hop and stop owner reads. Closing the session has the same effect.
- A hop that did not negotiate both profile versions MUST return `ERR_PROFILE_UNSUPPORTED` before the owner lists any thread. The viewer then reports that the owner or a gateway needs an update. It MUST NOT walk threads with `search.content` instead, because that finds a different set.

#### 8.2.1 Trusted Connect dashboard

The gateway owns one THREAD_LIST projection across the caller’s authorized federation. Only direct Connect phone ingress with NAVIGATION ≥3, CONNECT ≥2 and mask 3 may use it. Reject route metadata, ordinary federation requests and older versions. In the following closed maps, fields are numbered from 1 in the order shown.

* Scope = {kind: "gateway", projection: "summary"}. No caller, owner list, gateway selection or grant is accepted on the wire. Discover authorized local and remote owners from the authenticated session and current federation routes (§11.3.2). Use each owner’s stable federation instance ID throughout rows, keys and coverage. Names are display data only.
* Request a Page of 1–50 items, optionally with the opaque continuation. Omit anchor, known revision, baseline and resume. The live window starts at the head. Qualify each item as {owner, summary: inventory list row}. Order the entire authorized inventory before paging, by descending update time (absent means zero), then owner, backend and thread ID in ordinal order. Bind the continuation to the authenticated gateway, phone, grants and their revisions, scope, sort, projection and snapshot revision. Reject stale continuation before reading rows. On expiry replace the loaded range atomically around the surviving local anchor.
* Require metadata key 10 = {coverage: Coverage[], graceSeconds: 90}. Coverage = {owner, state}, with state included, catching-up, not-responding or needs-update. Only return authorized targets. Missing targets have no visible rows, names or counts. Pending requests and removal notices use local identities only. Keep Attention as a separate lens over authorized rows. Its membership must not exclude Recent rows from Threads. Include coverage in the revision. Do not claim a complete empty list during partial coverage.

**CONNECT v3 on verified phone ingress.** Add dashboard metadata key 3 `gatewayOwner` (peer, required for v3) and optional key 4 `gatewayName` (same display rules as inventory ownerName). Send both only in v3 pages and dashboard events. The gateway's federation instance ID must be present in authorized coverage and remain fixed for the epoch. Bind the profile and gateway identity to the view. The Connect pairing UUID remains the local vault and command identity. Only rows matching gatewayOwner may use those local routes. Other owners supply read-only summaries until separately negotiated detail or command support exists. Neither display names nor owner-supplied thread IDs select a local route. Older direct sessions retain their existing inventory behavior.

**CONNECT v5 on verified phone ingress.** A Coverage entry for another owner may add key 3 `access` (3 to open its threads, 7 to also reply) and key 4 `name` (the gateway's own label for it, same display rules as gatewayName). Never send `access` for gatewayOwner, or for an owner that is not-responding or needs-update. Absent means summaries only. Both keys describe owners already in authorized coverage and never add one. `access` is a hint for the phone's controls and authorizes nothing (§11.3.2). A change of `access` or `name` is an ordinary dashboard event. Older phones receive neither key.

**CONNECT v6 on verified phone ingress.** One contributor can leave without ending the view. No field or frame changes. A v6 phone promises that, on any page or event whose coverage omits an owner, it removes that owner's rows from its whole displayed range at once, before it reads any other page again. The owner leg is unchanged, so v6 on a desktop link means the same as v5.

* *An owner leaves*, because it disconnects, its link is replaced, or either side withdraws its grant. With v6, append one event without its rows and coverage as soon as the gateway knows, without waiting for any owner read. Delete all replay history and every retained page and revision of that owner first. If a queued event is still behind the stream, or an event being written would tell the phone about that owner for the first time, reset with `ERR_SCOPE_DENIED` instead. For v2–v5 phones, always reset with `ERR_SCOPE_DENIED`.
* *An owner arrives.* Read that owner alone and append one event with its rows. Every version accepts this event. Keep the rest of the installed head as delivered. Place no row after the last delivered row while any owner still has unseen rows, and leave those to the continuation. The event sends no other owner's row again, so it needs no other owner's authorization.
* *Several changes* that arrive within the coalescing interval, or while an event is being written, share one event or one round of reads. If a departure leaves the head short while more rows exist, fill it with one ordinary authorized refresh.
* *An owner this phone cannot see* arrives, leaves or changes. Send nothing.
* *During a head read,* drop the results of any owner whose link changed and answer with the rest. A continuation answers `ERR_CURSOR_EXPIRED`.
* *An owner that does not answer in time* before it is listed stays out of coverage, and the gateway's own entry shows `catching-up`. While a phone is subscribed, ask that owner alone again after 5 seconds, then double the wait up to 60 seconds.

**CONNECT v7 on verified phone ingress.** A Coverage entry that has `access` may add key 5 `version` (7 or later): the highest CONNECT version that this phone, the gateway and that owner can carry together. Never send it without `access`. Absent means v5, the last version that changed the owner leg before it. Like `access`, it is a hint for the phone's controls and authorizes nothing, and a change of it alone is an ordinary dashboard event. Phones on v6 and earlier never receive it.

**CONNECT v11 on verified phone ingress.** A Coverage entry may add key 6 `inbox` = {count: u32, revision: bstr8}: how many items wait on the operator at that owner, for this phone, and a value that changes whenever its inbox does (§11.3.2). gatewayOwner carries it too. Absent means that the owner did not report it, never that nothing waits. On the owner leg, the `connect-owner` page metadata adds it as key 3 when that link negotiates v11, and binds it to the page revision, so a known revision (v3) also covers it.

A change of the phone's own authority, or of the gateway's identity, still ends the entire dashboard. On an `ERR_SCOPE_DENIED` stream reset or continuation refusal, discard the projection and replay cursor immediately. If the authenticated phone still has read grants, it may request a fresh head once under current authority. A refusal of that read is terminal. Answer a withheld head read with `ERR_CURSOR_EXPIRED` while the phone still has authority and `ERR_SCOPE_DENIED` only when it does not. Answer a continuation the same way if its view expires during the read, for example because a refresh timed out. Never carry a departed owner's rows or observations across its departure.

### 8.3 Single-Boundary `O(k)` Byte Budget Invariant (Fixing P0-3 & P0-10 Bailouts)

1. **Reserved Header Headroom:** `Pwf3Codec.encodeCollectionPage()` reserves `4,096 B` (`4 KiB`) out of the `256 KiB` Lane 2 frame ceiling for outer frame header, `baseline_token`, `next_cursor`, `collection_rev`, and `string_table` metadata. For §8.2.1, additionally reserve the encoded coverage metadata before admitting items. Adding delta metadata can **NEVER** push a near-budget page over the ceiling or cause a baseline bailout!
2. **Single-Pass `O(k)` Admission:** Each item is encoded once to Deterministic CBOR (`item_bytes`). `Pwf3Codec` accumulates `running_bytes += item_bytes.length` until `running_bytes > available_budget` (always admitting ≥ 1 item unless a single indivisible item exceeds the available item budget (normally `252 KiB`), in which case it emits `0x0402 ERR_ITEM_TOO_LARGE`). Zero `JSON.stringify` loops, zero `O(k²)` rescanning, zero multi-RTT halving loops!
3. **Viewer Metadata Strictly Local:** Remote peer metadata (labels, connection health, collapse states, local drafts) lives in viewer-side stores indexed by `(peer_id, backend, thread_id)` and is NEVER mutated onto received wire payloads.
4. **Clean Pool Separation (Fixing P0-11):** Replace `NavigationQueryPool`'s write-only 64 MiB `query.pages` map with:
   - A stateless **Single-Flight Coalescer & FIFO Concurrency Gate** (no dead retained pages, no thundering-herd `wake()`), PLUS
   - An explicit, bounded **LRU Baseline Cache** (byte-capped at `16 MiB` globally across ALL queries, evicting oldest entries even for mounted queries!) that actually serves cache hits and delta baselines, committing `(state, range_rev, ReplayCursor)` atomically only after apply completes (`t3code` `09_connection-runtime.md` invariant).

**1.6.x collection backing.** The owner query pool MUST share a 64 MiB projection budget across viewers and scopes. Reserve six active slots of at most 8 MiB each and a process-wide retained LRU of at most 16 MiB and 256 entries. Evict the least recently used projections to satisfy both bounds. Viewer keys MUST NOT retain evicted backing or expose another viewer’s snapshot. This accounting is separate from the 16 MiB baseline cache above.

`LiveCollections.forRead` projects the authorized inventory for the requested collection and scope. Return the cursor of the snapshot actually read, even if the content revision is unchanged. Request key 8 is a hint only and cannot authorize replay or replace SUB_OPEN. A stale continuation returns `ERR_CURSOR_EXPIRED`. Closing a session during a read completes pending requests with `ERR_PEER_DISCONNECTED`. Both are retryable. The federation window uses `pwf3:collection.read` and receives `Pwf3IpcResult<T>`. Direct and routed reads obey §11.3.

### 8.4 Incremental Peer Directory Sync (`PEER_DIR_DELTA`, Fixing P1-1)

Instead of `O(P²)`/`O(P³)` full peer-directory replacement broadcasts on every connect/disconnect:
- Gateways maintain a monotonic `(directory_epoch: u64, seq: u64)` log.
- Peer joins, leaves, or profile updates emit coalesced (100 ms debounce) `Control 0x08 PEER_DIR_DELTA { epoch, base_seq, new_seq, upserts: PeerSummary[], removes: PeerId[] }` (`O(P)` work per event!).
- `PeerSummary` carries compact `(peer_id, display_name, core_features: u64, domain_profiles, status_flags: u16)` (~90 B/peer vs. ~2.5 KiB/peer in v1!).
- The Phase 1 desktop adds optional key 6 (`directoryMetadata`) to PeerSummary on NAVIGATION v2 and later. It uses this directory path only when `CORE_PEER_DIR_DELTA` is also negotiated. A v1 or unversioned projection keeps the five-field record for both pages and deltas. Without the feature, pages use the five-field record at every version and deltas are disabled. Routed reads carry no end-to-end NAVIGATION version and use that portable record.
- Only interested, authorized peers receive deltas. Initial sync and epoch or base gaps use a bounded, explicitly requested `PEER_DIRECTORY` snapshot. CollectionResponse key 3 carries the directory epoch and sequence. Atomically install the snapshot and cursor before resuming Control deltas. Exclude PEER_DIRECTORY from Lane 3 collection topics. No periodic replacement broadcast or second legacy publication to the same peer.
- Directory entries are discovery hints only. Deduplicate by stable owner identity across paths. On route change discard stale support and bindings (§11.3).

### 8.5 Detail, history and subscriptions

- `thread.describe {1: ThreadKey, 2: viewOnly (bool)}` returns `{1: ThreadKey, 2: ThreadDetailHeader, 3: snapshot (ReplayCursor)}`. Header keys 1–8 are thread ID, optional model, execution mode, provider state and lease, workspace count, inline summaries and manifest (§8.1). Bind the manifest to authorized collection IDs with count and revision. Omit inaccessible sections including Git. Link lookups require view-only. Reads never mark seen, claim activity, resume a provider or undo automatic archival.
- The view-only `thread.describe` inspection variant uses key 3 with selection `{6: true}` and requires grants 1 and 2 plus `CORE_THREAD_INSPECTION` on every hop. Without the bit, return `ERR_PROFILE_UNSUPPORTED` before forwarding. On a present or archived identity, selection key 10 supplies the pending-input flag and an optional bounded last error alongside authorized configuration. This bit is independent of the THREADS_CORE version. Other descriptions keep their existing requirements.
- `thread.history {1: ThreadKey, 2: limit (1..200 turns), 3?: beforeTurnId, 4?: gapCursor}` accepts at most one continuation. Return `{1: turns, 2?: earlierTurnId, 3?: gapCursor, 4: snapshot (ReplayCursor)}`. Page strictly before the anchor in owner order. Each turn carries ID and ordered typed items (item ID, role, text or ResourceRef, origin). Fit the Lane 2 budget with bounded item segments and explicit item offsets. For an oversized turn, preserve the visible ends and mark the missing **interior** with an opaque, snapshot-bound gap cursor. Fetch only that interval, deduplicate by turn/item/offset and never infer history completeness from event replay. Expired gap requires a fresh window.

**Bounded viewport (CORE_HISTORY_WINDOW).** Require bit 12 and both read grants on every hop before selecting `thread.window`. A route without that proof selects its existing history operation before dispatch. A denial, malformed response or expired position never triggers an automatic downgrade. The owner checks the current caller, projection, route and provider revision again before publishing.

- Request keys are 1 thread, 2 screen, 3 optional earlier position, 4 optional coverage array, 5 optional known membership, 6 optional cursor-only install and 7 optional point address. A cursor-only read has no position, address, coverage or membership claim. Each claim names one piece, its SHA-256 digest and a verified UTF-8 prefix length. Limit hints to 32 distinct pieces, at most 16 KiB each. Never accept a prefix inside a code point.
- A point address selects one item by turn ID, item ID and optional root turn ID. It excludes an earlier position. Validate all three fields against the authoritative row after seeking. Return that row alone without a live cut, or expire the position if the source cannot prove it. A miss is insufficient evidence of deletion. The owner can evict private seek hints with the corresponding piece. An indexed owner can seek without them.
- A viewer reopening a saved display can mark a claim with key 4 (`display`). Hash the UTF-8 JSON array `["display-v1",itemId,role]` as the lookup key. Rehash surviving bytes locally, obtain a fresh grant and verify the prefix against current owner text. Only a match on the last fragment may return `savedKey` referencing that claim. Verify the slot and resulting digest. Restore neither old membership nor a cursor from the saved copy.
- Reply keys are 1 result kind, 2 ordered membership digest, 3 optional earlier position, 4 live cut on newest reads only, 5 ordered entries and 6 optional working state on newest reads. Every result carries the current manifest. A replacement supplies all visible text. A delta identifies exactly how many bytes to retain in each covered piece. An unchanged result requires an identical known membership and sends zero body bytes. Verify assembled content before publishing any cursor. Empty coverage can require retransmission even when the membership still matches.
- A compact screen admits 8 entries and 32 KiB of text within 48 KiB decoded. A wide screen admits 16 entries and 96 KiB of text within 128 KiB decoded. A sliced item retains its provider ID, turn and writer. Its earlier pieces carry trailing byte counts. A deferred activity or attachment requires explicit detail demand. A short page says nothing about absent rows beyond its edge. Only an authorized fresh head installs a live cut. A cursor-only install carries no entries.
- The [shared runtime schema](../../packages/shared/src/contracts/pwf3-history-window.ts) defines ordering, optional fields and response checks. Provider positions stay with the owner. Treat viewer body bytes as disposable and scoped to the authenticated client. Revalidate membership after a route change even when digests match.
- A verified phone uses this same operation with the compact projection. For another owner it also requires that owner's authenticated dashboard coverage key 7. A replaced link must supply a fresh offer. An unverified ingress never advertises this operation. Read grants stay unchanged.
- Recheck inventory after the provider read and before sampling the writer. A live suffix can name the writer's absolute committed UTF-8 byte count in `liveEnd`. It must exceed the displayed fragment size, and is legal only on a sliced head. Compare the next offset against that count. Earlier pages cannot change the subscription. A new request for detailed activity or pictures is a separate user action.

**Busy owner reads.** An owner may finish the latest screen while items complete in the same active turn. Keep the returned cut tied to the original selection. A desktop owner can try a strict read and then one protected read. It must signal any later completions. A phone whose subscription epoch advanced follows the original cut and refreshes on reset. Recheck the producer, route, grant and thread visibility before publication. A new writer, rewind or older edit invalidates the exception. A stale position returns `ERR_CURSOR_EXPIRED`. Revoked access returns `ERR_SCOPE_DENIED` and retires saved coverage.

**Desktop entry projection (THREADS_CORE v4).** An explicitly negotiated desktop reader can append key 5 (`desktop: true`) to the request, including gap fills. Require v4 at each hop and repeat the same projection for a gap. Without this key the original history response schema applies. The subscription schema is unchanged. Desktop viewers that require full entries select compatibility before dispatch when the route lacks this projection. Provider cursors, viewer pagination tokens and wire turn anchors are distinct namespaces.

- An entry starts with one or more segments carrying optional key 6 (1–32,768 bytes), role `tool`, origin `desktop`, empty content and the original item ID. Offsets start at 2³¹ and increase by the byte length of each preceding piece. Message text follows in ordinary low-offset UTF-8 segments, so the live window can apply its committed cut. A new live message can precede its first metadata. Preserve entry order, optional turn membership, root identity and nested tool details. A turnless item uses an owner paging boundary without acquiring a parent in its desktop entry.
- Reassemble a maximum of 16 MiB per entry record. A four-byte big-endian length precedes the deterministic CBOR header (at most 256 KiB). Use the closed [desktop entry schemas](../../packages/shared/src/contracts/pwf3-history-entry.ts) with consecutive positive keys in declaration order. In depth-first field order, represent each text value longer than 1,024 UTF-16 code units by a four-byte big-endian byte length in a CBOR byte string. If the header would exceed 256 KiB, rebuild it using that representation for every text value longer than four UTF-8 bytes. Append the extracted UTF-8 values after the header in the same field order. A reader uses the byte-string markers to identify extracted fields regardless of length. Reject malformed lengths, UTF-8, identities, tags, offsets and unconsumed bytes before applying the projection.
- The message text field in the record is empty. Image URLs are zero-based decimal slot numbers for authorized ResourceRefs. Ordinary message parts or activity detail images come first, followed by the activity and detail browser screenshots. Never send a local image source URL. Record and text segments share the existing frame and gap rules. A viewer collecting a requested turn count across several frames must verify one snapshot throughout. A failed or oversized read cannot trigger a second protocol dispatch.

**Earlier-turn revision (THREADS_CORE v16).** On a latest-page desktop request, a viewer may append optional true `earlierRevision` (key 8). Reject it without `desktop`, with either continuation or below v16 at any hop. The window then may carry key 5 `earlierRevision`, a `ReplayCursor` for the last change the owner recorded outside its running turn. The value is opaque: compare both fields for equality only. While the same turn is still the latest and still running, an equal value lets a viewer keep the earlier turns it already holds and fetch one turn. On any other value, or none, fetch the full window. The owner moves the value for a change that names another turn or no turn, for a turn that starts or ends and for a rewind. It may leave the value alone for a change that cannot alter a transcript row. An owner that adds a row to a finished turn itself, such as its usage, MUST move the value once the row is stored. It gives an evicted or restarted journal a new epoch. It answers from that journal and never reads the earlier turns to do so. A viewer whose route is below v16 fetches the full window each time.

**Replay cursor.** `ReplayCursor = {1: epoch (u64), 2: seq (u64)}`. Bind the cursor and cached state to the authenticated owner, caller, topic and canonical scope. The owner assigns a non-repeating epoch per log incarnation and MUST change it before serving a restarted or replaced log without proven continuity. Within one epoch sequence numbers increase monotonically. Gateways MUST preserve the owner's cursor across route changes. Never compare sequences across epochs.

**Snapshot first.** `events.subscribe` and `thread.subscribe` use Lane 3 SUB_OPEN. For a new view, fetch the matching bounded read below. The owner MUST capture the authorized projection and cursor at one logical point, reflecting exactly the updates through that sequence. Atomically install both before subscribing. On reconnect reuse the last applied cursor only with its matching projection. Preserve the read grant throughout. Retire backend.event, backend.eventStream and Lite invalidations.

| Topic and scope | Atomic snapshot source | Cursor field |
|---|---|---|
| `collection` (collection ID, scope and window) | `collection.read` after applying the validated response to the requested window. Directory uses §8.4 instead. | CollectionResponse key 3 |
| `thread` (ThreadKey via thread.subscribe) | Latest `thread.history` window. Header-only reads use `thread.describe` key 3 for their own state. Earlier pages and gap fills never advance live replay. | History key 4 |
| `command` (caller-bound Lookup) | `command.receipt` for the original request | Receipt key 13 |
| `git` (watched directory) | `domain.read` Git status | Snapshot result key 2 |
| `terminal` (attached lease) | `domain.read` terminal state and exit, independent of Lane 4 byte sequencing | Snapshot result key 2 |
| `research` (run) | `domain.read` run snapshot | Snapshot result key 2 |
| `shutdown` or `update` (host) | `domain.read` corresponding host lifecycle state | Snapshot result key 2 |
| `owner` (`owner` + `interest`: `scheduled_actions`, `agent_notifications`, `todo_feed`, `shutdown`, `identity`, `setup_proposals` on THREADS_CORE v5; `thread_dependencies` on THREADS_CORE v9; `thread_list`, `sub_agent_activity`, `directory_set`, `star_map` on THREADS_CORE v17) | `domain.read` `owner.watch` | Snapshot result key 2 |

For each topic backed by `domain.read`, its registered snapshot result is `{1: typedState, 2: snapshot (ReplayCursor)}` inside RPC_OK result key 1. A missing or failed snapshot yields no usable cursor. No subscriber may infer a cursor from a timestamp, transport ACK or unrelated projection.

**Replay and reset.**

1. Send SUB_OPEN with the applied cursor at key 4. The owner MUST reject a different epoch, a future sequence or unavailable replay range with SUB_RESET (`reason_code = 0x0401 ERR_CURSOR_EXPIRED`) before sending any events. Otherwise acknowledge with SUB_ACK and replay every scoped update strictly after the supplied cursor, including changes during the snapshot round trip, then follow live updates without a gap. ACK and RESET carry the current high-water mark for diagnostics only.
2. Validate each EVENT_BATCH in full. Check key 6 against the applied epoch **before** duplicate suppression. Within that epoch require `base_seq < new_seq`. Ignore wholly applied duplicates (`new_seq <= applied.seq`). Otherwise require `base_seq == applied.seq` and apply the contiguous updates in `(base_seq, new_seq]` once in owner order. Commit projection, revision and `{epoch, new_seq}` together. Cancellation, failure or a superseded view leaves prior state and cursor intact.
3. On epoch mismatch, overlap, gap, invalidation or SUB_RESET, stop applying, retire the subscription ID, discard late frames and fetch a fresh snapshot before reopening with a new ID. The owner MUST reset live subscribers if continuity is lost. SUB_CLOSE releases interest. Neither pagination nor an earlier-turn anchor substitutes for replay.

**Trusted dashboard stream.** Use one direct events.subscribe topic `dashboard` with §8.2.1 scope and the applied cursor at SUB_OPEN key 4. Require the same profiles and grant. Reject generic collection subscriptions for this scope. Coalesce before numbering. Each dashboard change consumes one sequence number, so require `new_seq - base_seq == events.length` before applying any part of a batch. Each event is {collectionRev: bstr32, order: Key[0..50], upserts: qualified item[0..50], metadata, nextCursor?: bstr≤64}. Key = {owner, backend, threadId}. Order is the complete new head membership in §8.2.1 order. Upserts may arrive in any order. Check their relative rank using the ordered keys and verify the full order against the reconstructed rows before commit. Remove absent keys, apply only unique matching upserts, require every ordered key to resolve, and commit coverage, continuation, revision and cursor atomically. Discard later pages on revision change and repair the loaded range. This membership event requires neither Delta nor cancellation. Ordinary Delta and RPC_CANCEL retain their feature gates. On loss of authority purge affected data and reset before any further delivery. Never replay prior-grant history.

### 8.6 Commands and durable receipts

Use Lane 2 with a closed text tag per operation. `domain.read {1: tag, 2: selector}` returns the registered bounded result for that tag. Commands and receipts share this contract, extending [durable turn requests](../../packages/shared/src/contracts/durable-turn-requests.ts).

```text
Dispatch = {1: tag, 2: owner, 3: requestId, 4: createdAtMs, 5: payloadHash,
            6: target, 7: typedInput, 8?: callerScope}
Lookup   = {1: tag, 2: owner, 3: requestId, 4: target, 5?: callerScope}
Receipt  = {1: requestId, 2: owner, 3: payloadHash, 4: state, 5: acceptedAtMs,
            6: updatedAtMs, 7: expiresAtMs, 8?: queueEntryId, 9?: result,
            10?: outcome, 11: tag, 12: target, 13: snapshot (ReplayCursor)}
```

**Message delivery.** Both viewers freeze the owner, target, request ID, creation time, delivery, content and attachment order before sending. The existing command tags distinguish receipt namespaces. A submit uses `turn.start` with a busy policy. A join sets key 25 on the same command. An exact `turn.steer` requires the expected turn and an explicit fallback. The fallback is an owner decision within that command. Queue-only commands retain `turn.queue`. Client recovery verifies the original target and payload digest by `command.receipt`, even after route replacement. It never issues a fresh start on a later turn.

A computer route requires bit 13 at each hop for a join. The ordinary thread grants still apply. Staged resources also require THREADS_CORE 2 and blob write. A join carries no model change, access change, contact override, Factory admission or durable file layout. The verified device uses the established CONNECT 12 admission rules on each leg. The digest and old pending replies survive the field rename. A reserved work ID alone cannot acknowledge queue insertion. An accepted queue entry, confirmed backend dispatch, terminal answer and unknown outcome have distinct effects on the composer.

**Desktop V1 durable file variant (THREADS_CORE v3).** Append optional true `durableFiles` to the turn.start target for both submit and lookup. Append a corresponding optional record to typedInput with key 1 optional zero-based text position and key 2 ordered kinds (1–8 entries, each file, sizedFile, image or namedImage). Supply exactly one committed turnInput ref per kind and at most one text item. Omitted text position requires empty input. An unnamed image uses resource name `image`. Only queue policy queue, optional model, clientUserMessageId and new_turn delivery are supported. No Factory or delegated target. Every hop requires mask 519, turn_control, durable_turn_requests_v1 and turn_input_blobs, including receipt reads. Select compatibility before staging for an older first hop or a different V1 input shape. Probe a routed v3 lookup before upload and refuse an unsupported onward link.

**Full Access (THREADS_CORE v6).** A desktop operator can run a remote thread at Full Access wherever a command names an execution mode. `execution.set`, `execution.queue`, `turn.start`, `thread.create`, `thread.fork`, `schedule.upsert` and the `environment.continue` fallback already carry `full-access`. The `launchpad.materialize` draft and the `handoff.send` continuation were published with `default` and `auto` only. For those, send `auto` and append optional true `fullAccess`. Require v6 at each hop, so an older owner refuses the command and never runs it with less access. A viewer whose negotiated route is below v6 asks for an update before it dispatches any Full Access command. An operator's reply omits the mode and runs at the thread's own access; `execution.set` and `execution.queue` change it. The owner refuses Full Access from a delegated caller. For agent or automation requests, the attribution must name the operator-started to-do card or identify a thread agent and its source thread. The sender checks the agent's access. On an agent turn, the owner also checks that the request stays within the target thread's current access unless the operator approved it. `execution.set`, `execution.queue`, `thread.create` and `thread.fork` carry no attribution. For those, the access ceiling on the agent's own instance applies. The owner refuses a peer without full thread access on a thread that it did not create, and refuses a mode that its own configuration does not allow. It refuses a raw sandbox or approval policy on a scheduled turn. It makes these checks before admission, so a refusal never becomes an `uncertain` receipt.

For this variant alone, Dispatch and Receipt carry the V1 canonical SHA-256 digest. The owner verifies the bytes and reconstructs the ordered canonical request, including names, media types, optional sizes, createdAt and destination, before checking its hash and 64 KiB limit in the existing durable inbox. Transfer IDs and temporary paths never enter the digest. Retain the attachment grant and advance the receipt revision in each existing state commit. A lost reply permits lookup only. A queued receipt keeps its queue identity until independent owner evidence of a turn start.

**Messaging contact variant (THREADS_CORE v7).** Append optional `messagingOrigin` to the typedInput of `turn.start` (key 24) and `turn.steer` (key 9) when a messaging contact wrote the input: optional display `messaging`, optional `source` (ownerId, requestId, connectionId, surfaceSelector) and optional true `fullAccess`. It names no machine. The owner stamps the source with the authenticated origin and marks a contact without a source ambiguous. Reject it beside `messageOrigin`, any execution override, a steer `fallback` other than `none`, a follow-up turn, durable files, Connect images or Factory admission. Every hop requires v7 and mask 2055 (2567 with attachments), and the owner requires `messaging_route` and no delegated namespace. The turn runs at the thread's own access. The owner refuses a start with `ERR_CONFLICT` if the turn would run with Full Access, counting a change that waits for the current turn, unless `fullAccess` says that the sender cleared the contact for it. It checks again after admission and then fails the receipt. A sender must refuse locally below v7 and never omit the field to reach an older owner, which would run the input as the operator's.

**Contacts on schedules and agent requests (THREADS_CORE v8).** Append optional `messagingOrigin` (key 13) to the `turn` of a `schedule.upsert` write, with the v7 record. Reject it beside `messageOrigin`, any execution override, or a create whose `origin` is not `messaging`. It requires v8 at every hop, mask 2056, `messaging_route` and no delegated namespace. A viewer that negotiated v8 sends optional true `contacts` in `scheduleSelection` (key 2 with an action ID, key 9 with a query). Only then does a returned action carry `messagingOrigin`, and never its `source`. Without `contacts`, the owner omits the sender, because an older viewer would reject the page. Append optional `causalMessagingSource` (key 4) and true `causalMessagingAmbiguous` (key 5) to the attribution record of `turn.start`, `turn.steer`, `turn.queue`, `turn.control`, `queue.edit`, `launchpad.materialize` and `schedule.upsert`, when a contact's message caused the agent's request. Reject both together. They require v8 at every hop; a source also requires scope 2048 and `messaging_route`. The source names the machine that can verify the contact, which may be a third one; the owner fills in the authenticated origin when it names none. A false name gains nothing: that machine must know the request, and an attribution without a contact runs with fewer limits. A sender must refuse locally below v8 and never omit these fields. For `turn.steer` with `messagingOrigin`, the owner refuses with `ERR_CONFLICT` when the running turn has Full Access and `fullAccess` is absent. An owner checks a queued or scheduled contact again when its turn starts.

**Queued contact refusal reasons (THREADS_CORE v10).** Append optional true `refusalReason` (key 5) to the target of `turn.start` when a viewer wants the owner to record why a queued contact message was refused on its receipt. Reject it without `messagingOrigin`, or beside `factoryAdmission` or `durableFiles`. Every hop requires v10, mask 2055 (2567 with attachments on dispatch), `messaging_route` and no delegated namespace, including `command.receipt` and `events.subscribe` for `command`. Only when `refusalReason` is present on the target may a cancelled `turn.start` receipt carry `{ 2: refusalReason }` (1..1024 UTF-8 bytes) as its `result` instead of `{ 1: turnId }`. A viewer below v10 omits the marker so older owners still accept the reply and keep the queued notice, and a v10 owner omits the reason when the marker is absent so older viewers never reject the receipt.

**PR merge methods, admin bypass, and viewer desktop operations (THREADS_CORE v11).** Append optional `method` (`squash`, `merge`, `rebase`) and optional boolean `bypassChecks` to `git.preflight` (selector keys 3 and 4) and `git.squashMerge` (typedInput keys 5 and 6), preserving `strategy: "squash"` at key 3 for v1.6.32 compatibility; require v11 at every hop whenever `method !== "squash"` or `bypassChecks` is true, and require `viewerCanMergeAsAdmin` on a non-stacked GitHub PR before applying `--admin`. Append optional `mergeProtectionBlocked` (key 36) and `viewerCanMergeAsAdmin` (key 37) to `pullRequest`, omitting both keys whenever encoding for a link or viewer below `THREADS_CORE` v11 so closed `<= v10` decoders never see unregistered keys. Append optional true `viewer` to `admin.applications` (selector key 4), `admin.workspace` (selector key 2), and the owner targets of `admin.launch`, `admin.reloadMcp`, `admin.icon`, `admin.name`, and `admin.intake` (target key 2, both dispatch and receipt lookup). Viewer-scoped desktop UI reads require mask 3 (`remote_window`), and viewer-scoped desktop UI commands require mask 4 (plus 512 when `admin.intake` attaches `resources`) and their operation capability with no delegated caller namespace, leaving privileged peer-admin operations behind `SCOPE_PEER_ADMIN` and `native_peer_admins`. Full-peer gateway pins carry migrated `SCOPE_GIT_WRITE` bidirectionally alongside `SCOPE_FACTORY_OPERATE`.

**MCP authorization failures (THREADS_CORE v13).** When every hop supports v13, a viewer may request `mcpAuthorizationFailures: true` (selector key 5) alongside `mcpDetails: true` (key 4) on `mcp.describe`. The owner omits `authorizationFailures` (`mcpReport` key 7) unless the viewer opts in. The existing details request still requires only v5.

**MCP Events discovery (THREADS_CORE v24).** When every hop supports v24, a viewer can request `mcpEventDiscovery: true` (selector key 6) with `mcpDetails` on `mcp.describe`. Only then may a connection in `mcpReport` carry `eventDiscovery` (key 9). Optional keys 1 and 2 report the native and gateway sessions separately. Each is one of `legacy`, `unavailable`, `available`, `timed_out` or `late`. The owner reports only ready local sessions with Events enabled. No command runs to answer this request.

**Star Map intake (THREADS_CORE v15).** A viewer sends `pwragentOrigin: true` on `launchpad.materialize` for a plain PwrAgent intake launch. It requires v15 at every hop. Reject the launch if the route cannot preserve its origin or if the request also carries `messageOrigin`.

**Scheduled returns (THREADS_CORE v19).** Desktop list entries, selected headers and selected configurations may append an optional `scheduledReturn` record. Key 1 is the optional estimated return time in Unix milliseconds. Keys 2 and 3 are required booleans for recurrence and whether the agent is waiting. The owner reports its earliest live timer and omits the record when none remain. The viewer never starts a turn from this estimate. Omit the field for earlier versions, including when forwarding cached rows. The timer prompt stays out of the row.

**Thread-list changes (THREADS_CORE v17).** The `thread_list` interest of the `owner` topic announces changes to any thread row, directory or pin of the owner. It needs v17 at every hop, `event_subscriptions` and `thread_navigation`, as the `navigation` class of a legacy subscription does. One marker serves every viewer. The owner sends the first change at once and then at most one marker per 250 ms.

A marker holds up to 64 `changes`. Each names the backend, the source method and the identities needed to limit a read, and never holds thread content. A marker without `changes`, or with `partial: true`, means that any row can have changed. The snapshot that opens the watch is such a marker. On overflow the owner drops row changes, sets `partial` and keeps `settled` changes, which also end the viewer's messaging bindings.

A change with source method `backend/acpRuntimeCapabilities/updated` names a provider whose catalog changed. The viewer reads that provider again and keeps its thread lists. The owner also sends it for a status change of Antigravity. It survives an overflow.

A viewer may treat its cached rows as current only while the owner has acknowledged this watch and it has not failed. A route below v17 announces no thread rows, so its cached rows must expire.

**Other owner updates (THREADS_CORE v17).** Three more interests of the `owner` topic need v17 at every hop, `event_subscriptions` and `thread_navigation`. These are the grants of the legacy event classes that they replace.

- `sub_agent_activity` carries what each running sub-agent does. A marker lists up to 64 threads, each with the newest line of its changed cards (`activities`) and the cards that ended (`cleared`). The owner keeps only the newest line per card and sends at most one marker per second. What does not fit waits for the next marker. The snapshot is empty.
- `directory_set` announces that the owner's set of directories changed. The marker holds no other field. An index that a viewer read after the owner acknowledged the watch is current until the next marker. The owner closes the feed when its last follower leaves.
- `star_map` carries moved cards in `entries`, up to 100 per marker with offsets in whole pixels, and the progress of an intake in `intake`. The snapshot is the first page of the stored arrangement. While a page has `next`, the viewer reads `owner.watch` again with that value in `after`. Only this interest accepts `after`. The newest `updatedAt` of a card wins, so pages and markers can arrive in any order.

IDs and tags are nonempty text, times u64. Target is a ThreadKey or registered owner, project, service or allocation selector. `command.dispatch` takes Dispatch and returns Receipt. `command.receipt` takes Lookup and returns the same record under the same grants. Both responses include key 13 captured atomically with the returned receipt state in the command topic's log (§8.5). This read metadata is excluded from the payload hash. Bind the outer idempotency key to requestId. Hash the canonical map of keys 1, 2, 6 and 7 with SHA-256 (32 bytes), including preconditions and committed refs. Keep the original payload hash and lookup semantics for retained pre-cutover receipts.

The owner authenticates the origin and any delegated caller namespace (preserve `phone:device-<key>` through upgrades and route changes). Never key on last hop or trust a self-asserted namespace. Deduplicate by owner, authenticated origin, caller namespace and request ID, across connections and concurrent paths. Verify tag, target and hash on reuse. Mismatch returns `ERR_CONFLICT`. Atomically persist acceptance and the unique work/queue ID before acknowledging acceptance. Return the existing receipt for identical retries.

A transport ACK confirms delivery only. States are `accepted`, `dispatching`, `dispatched`, `completed` and `uncertain`. Only completed carries a terminal outcome (completed, failed or cancelled). Steer acceptance does not complete the running turn. Preserve queueEntryId for queued work, including durable turns, and seven-day turn receipt retention. After disconnect, timeout or ambiguous dispatch, look up the original receipt. Report uncertainty if the effect cannot be established, including missing or expired evidence. Never automatically resubmit a mutation on that basis. A retryable WireError cannot override this rule.

**Replies after an effect.** An owner validates a request strictly before it runs, and refuses an unregistered field. Once the command has run, its reply cannot fail it. The owner projects its local result onto the closed result schema, keeps any unregistered field off the wire and reports the drift locally. If the wire cannot represent a registered value, the receipt keeps its state and outcome and omits the result. The bytes sent always satisfy the closed schema, so §6.3 still applies to every decoder. A field that some variant of a result registers is never treated as drift, even when its value is invalid.

A closed link, a withdrawn grant or authority that narrows while the command runs is not the owner's answer. A sender that loses a dispatch this way reports `ERR_PEER_DISCONNECTED`, and an owner or relay that must withhold the finished receipt answers `ERR_INTERNAL`. Neither may answer with a refusal. After any dispatch error, unless the requester cancelled, the requester looks up the original receipt. A matching receipt means the owner took the command: return its answer or report uncertainty, never failure. After `ERR_INVALID_REQUEST`, `ERR_ITEM_TOO_LARGE` or `ERR_FRAME_TOO_LARGE`, only a missing receipt proves that nothing ran.

| Command family | Required input and owner rule |
|---|---|
| `thread.create`, fork, manage | Selected owner, backend and creation options or source ThreadKey. Return the new ThreadKey. Management mask 8. |
| `turn.start`, `turn.steer` | Mask 7, input and committed refs. Steer requires expectedTurnId. Check active turn at application. Preserve queue policy and explicit fallback (§8.7). |
| Turn control, approvals and reviews | Mask 4. Bind expected turn, pending request ID and decision or specific review target. Reject stale or already-resolved decisions. Never bypass execution-mode policy. |
| `queue.edit/cancel/release/reorder/pause` | Mask 4. Queue entry ID, expected revision and replacement, position or paused flag as applicable. Preserve owner ordering. |
| `schedule.upsert/cancel/run` | Mask 8. Action ID for existing work, revision, schedule and typed thread, PR review or extended review target for upsert. |
| Todo and dependency writes | Mask 8. Target, item or edge ID, revision and typed patch or action. Recheck action-specific authority. |
| Git | Status and diff are bounded reads. `git.squashMerge` requires repository, PR, expected head and base, explicit squash strategy and mask 32. Owner rechecks revisions, mergeability, checks, permissions and policy at execution. Conflict cannot select another strategy. |
| Service, PTY and other commands | Use the registered control inputs (§8.8) and §8.9 variant. Retain receipts independently of session-local stream IDs. |

**Reviewed Daybreak starts.** A start card uses the selected destination’s model catalog. A Daybreak choice applies to one new thread, including its first turn. An unselected card MUST NOT inherit Cyber access from a source thread, dispatch history or an unconsumed destination draft. The destination MUST validate the explicit OpenAI model and program against its current catalog before starting. If the viewer executes the reviewed start, the choice stays with the viewer until launchpad materialization. If a separate card owner executes it, use the native profile 3 `todo.action` command with the reviewed start choices. A caller MUST NOT pass an extra Cyber field to a legacy to-do action or retry a rejected choice as Standard.

For `todo.action` with actionId `start_thread`, optional typed-input key 4 carries the reviewed Daybreak start. Its integer keys are 1 model ID, 2 program (`daybreakBlue` or `daybreakRed`), 3 SHA-256 digest of the UTF-8 reviewed prompt, 4 reviewed execution mode, 5 optional reviewed native access mode, 6 optional destination instance, 7 optional reasoning effort, 8 optional work mode, 9 optional environment, 10 optional speed, 11 optional placement, 12 optional start-from-message flag and 13 optional allow-open-items flag. The target is the raising thread. The existing item revision binds the reviewed card (unsigned updatedAt milliseconds in the low eight bytes, high eight bytes zero). Reject other action IDs or scopes with these choices. Older decoders must refuse the unknown field. All ordinary execution-mode, stale-card and destination checks still apply. The completed receipt result retains revision at key 1 and may include key 2 started thread (1 backend, 2 threadId, 3 optional instanceId, 4 optional instance label, 5 optional setup failure), key 3 bounded operator-visible result or failure text, and optional key 4 indicating a known pre-launch refusal that permits a corrected submission. The owner compares the digest to the current action prompt before execution. After a deadline the viewer follows the existing receipt while work is pending. A corrected choice can acquire a new request ID after a confirmed pre-launch refusal. An uncertain start cannot be replaced this way. The viewer updates the reviewed card directly from this receipt.

The desktop owner grants native thread management to pinned, full peers named in `[federation].native_thread_manage_peers` (an array of instance IDs). The default list is empty. Reconnect to negotiate the grant. The viewer may request management from the owner independently of its own reverse-direction grant. On a routed start, every receiving hop must authorize its ingress peer and the authenticated origin. An owner executing its own card can send the selected program in the existing destination launchpad.

### 8.7 Resources and raw bulk transfer

```text
ResourceRef = {1: transferId (text), 2: digest (SHA-256, 32 bytes), 3: length (u64),
               4: name (text), 5: mediaType (text), 6: owner (text),
               7: lifetime (expiry ms, u64), 8: purpose (text enum)}
purpose = threadFile | turnInput | filePush | filePull | transcriptMedia
        | preview | messagingAttachment
```

Purpose is explicit. Never classify by `thread-file:`, synthetic MIME, extension or ID. Keep the [#5570](https://github.com/pwrdrvr/PwrAgent/pull/5570) profile 2 v2 and per-hop blob-write checks, including at final use. Scope transfers to caller, owner, target and purpose. Recheck policy on every operation. Separate filesystem browsing and path authorization from content access. A rendered cover or preview has its own digest, lifetime and authorization. As in T3Code's `assets.ts`, `chatAttachment.ts` and `filesystem.ts`, identity, upload and browsing are distinct. All bytes remain inside encrypted PWF3. No HTTP side channel.

| Lane 2 method | Typed exchange |
|---|---|
| `resource.prepare` | Upload metadata (digest, length, name, media type, requested lifetime, purpose, target) or authorized download selector → owner-bound ResourceRef and status |
| `resource.open` | Ref, direction, link stream ID and verified offset → accepted offset and binding. Nonzero offset requires bit 6 and a matching verified prefix. |
| `resource.status` | Ref → state (prepared, transferring, committed, aborted or expired) and verified contiguous offset |
| `resource.commit` | Ref → verified committed ref after barrier, full length and digest checks. Repeat returns the same result. |
| `resource.abort` | `{ref, release?: true}` → final status. An ordinary abort discards uncommitted staging and releases bindings. Explicit release also surrenders the caller’s unclaimed upload stage, even after commit. Neither removes a published inbox file or revokes a claimed upload. |

**Review continuation (THREADS_CORE v25).** Review options key 11 and scheduled review key 14 carry the instruction to send after success (up to 32,768 UTF-8 bytes). For a longer local instruction saved before this limit, the read projection sets scheduled review key 15 (`continuationTooLong`) and omits key 14. The owner retains the instruction. A viewer opts in with `nextSteps: true` on schedule selections, Auto-fix reads and the disarm command target. The latter binds the selected reply to the receipt and its subscription. Disarm value key 4 (`displayedStep`) requires this opt-in. Only an exact match with the armed instruction acknowledges it. A missing or stale value causes the owner to save a recovery card before it disarms. Only those reads include scheduled continuations or the Auto-fix status dictionary at key 3. On schedule cancellation, input key 3 acknowledges that the viewer could see the step. Without it the owner recovers an unseen instruction on a To-do card. The minimum revision applies across the entire route.

**Bounded window message origins (THREADS_CORE v26).** `thread.window` request key 9 (`messageOrigins: true`, wide screens only, never with `cursorOnly`) opts into rich desktop `AppServerThreadMessageOrigin` metadata at message key 20 (`messageOrigin`), reusing the `THREADS_CORE` v4 `messageOrigin` schema without local-only admission flags. Every `messageOrigin` must match the message's key 17 `origin` kind and aggregate UTF-8 JSON origin metadata across one reply is capped at 16 KiB so the 128 KiB wide record budget holds alongside a full 96 KiB text window. Older v20 and compact peers omit key 9 and continue receiving their existing replies unchanged.

**Inline visualizations (THREADS_CORE v21).** A `resource.prepare` download with purpose `preview` and a thread target may select an HTML chart with `visualizationPath` at selector key 8. Require scope mask 259, as for other previews. The owner checks file-pull permission, thread ownership, the resolved HTML extension and the 1 MiB limit before transfer. If the peer lacks v21, do not retry with the ordinary path selector. Ordinary previews retain their v2 encoding and admission rules.

**Saved visualizations (THREADS_CORE v22).** Preview selector key 9 adds the assistant message ID to key 8. Optional key 10 supplies the turn ID for replay. The same grants apply. Only the owning thread may supply the saved HTML. The resource media type is `application/vnd.pwragent.visualization+html` for saved bytes and `text/plain` for a live fallback. A v21 peer receives only key 8. No viewer request creates a saved copy.

**Usage timeline (THREADS_CORE v23).** `usage.activity` window key 4, `includeTimeline`, asks when each row's usage was reported. The reply's rows may then carry key 6, `running`, and key 7, `checkpoints`: the line's earlier running totals with the times they were last reported and replaced. The same grants apply. A v22 owner never receives key 4, and a viewer that omits it receives the earlier row shape.

Lane 5 BLOB_CHUNK contains only `u64_be(offset) || raw bytes`. Enforce ordered offsets, credit, bounded staging and backpressure. BLOB_ACK records hop progress. STREAM_BARRIER must traverse the downstream chain before success. Recover interrupted commit by status, never infer success from a fragment ACK. Reject foreign, corrupt, mismatched or expired refs. A turn references only committed resources. The owner verifies inbox files, sanitizes names and generates the manifest locally from actual paths, sizes and digests. Ignore peer-supplied manifests. Only the same authorized steer and its immediate, definitively safe fallback may reuse the prepared files. An uncertain steer requires receipt recovery first.

**Desktop thread attachments (§6.1.1).** A turn can carry up to eight files totaling at most 128 MiB. The desktop checks local access, reads the sources and computes their lengths and SHA-256 digests before reserving resources. The desktop maps a `localFile` marked `THREAD_FILE_MIME` (`application/vnd.pwragent.thread-file`) to `threadFile`. Ordinary files and images select `turnInput`. The receiver uses the explicit wire purpose. `filePush` requires a separate `file.push` command (see File delivery below). Disabling file push leaves authorized thread inbox delivery available.

1. In input order, the sender calls `resource.prepare` for each file with its purpose, metadata, thread target and a ten-minute requested lifetime, then `resource.open` to bind the returned owner reference to a link stream. A gateway preserves the reference and binds a stream on its next link. The sender streams the bytes and waits for the barrier ACK for each file.
2. Once the whole batch has transferred, the sender calls `resource.commit` for each reference. Only a verified `threadFile` commit writes an inbox file, under a sanitized basename in a private owner directory. A committed `turnInput` stays staged for the turn.

   If a commit answer is lost, query `resource.status` for that exact reference. Continue only on `committed` with `verifiedOffset == length`. After recovering a commit, query `resource.status` for every earlier `turnInput` and require the same state and full offset before dispatch. This rebinds unclaimed inputs to the live authenticated owner session even when only a gateway’s downstream connection changed. Published `threadFile` references need no session binding.

   If preparation, transfer, commit or verification fails, do not dispatch. Send `resource.abort` with `{ref, release: true}` for each prepared reference, including earlier commits. A plain abort leaves committed stages reserved.

3. After confirming every commit, send Lane 2 `command.dispatch` for `turn.start` or `turn.steer` with the prompt in `typedInput.input` and the ordered references in `typedInput.resources`. The owner checks the complete batch against the caller and target and re-reads inbox files to verify length and digest. It appends one JSON line per inbox file in input order, with owner-local `path`, `bytes` and hex `sha256`, to the prompt. It converts ordinary attachments to local file or image input items. The owner alone selects the inbox paths and builds the manifest.
4. A retry with the same request ID and content after an uncertain dispatch checks `command.receipt` before preparing replacement transfers. A matching receipt recovers the result without uploading or submitting again.

Desktop reserves up to 1 GiB and 1,024 directories per profile across local and remote inbox deliveries. Reserve before writing, including pending writes. Use private directories under `state/thread-inbox` and exclusive file creation. Refuse over-budget admission without evicting queued files. A local handoff releases its reservation if it fails before delivery. The hourly sweep protects prompts in the local queue and in every profile owner’s durable restart and project-hold queues. It refreshes referenced directories, removes empty directories after an hour and expires unclaimed directories after seven days. This file lifetime does not extend the resource reference.

**Pipelined resources.** Desktop senders keep up to 24 data chunks outstanding per binding, each carrying at most 262,120 data bytes. Each chunk requires one ordered `BLOB_ACK` containing its exact ending offset as a big-endian u64. A gateway may forward more chunks as downstream writes complete. It returns each upstream ACK only after validating the corresponding downstream ACK. The sender drains all data ACKs before sending the barrier, whose ACK repeats the final offset. Transport credit alone cannot advance a resume checkpoint.

**File delivery.** For `filePush`, the desktop hashes an open source file before preparation and streams from that handle. The owner reserves disk capacity and stages the data on the destination volume. An ACK covers only contiguous written bytes. A reconnect can rewind to a proven prefix under the same authenticated caller and reference. After digest verification, `resource.commit` seals the stage for one authorized `file.push` claim. Publication must be atomic and preserve existing destinations. Abort, release of an unclaimed stage, grant loss and expiry clean up private files. Results carry an exact nonnegative integer byte count through `2^53 - 1`. Transfers above `2^32 - 1` bytes require bit 10 on every hop at preparation because earlier implementations validate receipts as u32.

**Phone turn attachments (§6.1).** A verified phone with the additional attachment permission uploads a mixed batch through Lane 5. On this device a single draft entry must fit the existing protected 5 MiB vault limit. A message has at most eight entries. The owner validates the destination thread at preparation, rechecks policy at redemption, checks image support and materializes only its own paths. The draft retains the picked bytes on the device. It binds each pending transfer to the current pairing, gateway, owner, thread and source digest. A retry first asks for the status of that same reference. Only a committed result for the whole resource permits sending without a new transfer. A change of owner never reuses a reservation. An accepted message keeps its original order even if the transfers finish out of order.

**Existing image clients.** On an older connection, or without the added permission, CONNECT ≥9 can still send photos using bounded `connect.image` Lane 2 calls (§11.3.2). CONNECT ≥11 can read transcript pictures this way. The adapter accepts no other kind of file.

### 8.8 Terminal and service streams

Use profile 10 controls for PTY list, open, snapshot, resize, detach, reattach and close. Bind owner, caller, terminal session, lease and stream before I/O. Open returns a session and initial size. Resize takes positive columns and rows. Reattach uses a snapshot and last output sequence, with an explicit reset if continuity is lost. Profile 11 controls list services and lease, renew, release, open, close or remove an authorized forward. Validate owner-issued lease, service ID, port and expiry. Commands own lifecycle and receipts. Reads return typed listings or snapshots.

A viewer can ask the owner to declare a thread's loopback link with `tcp.declareLink` (profile 11 and THREADS_CORE ≥5). The owner checks the thread, port evidence and forwarding permission. With REALTIME_TCP ≥4 on every hop, a viewer may append `refusalReason: true` (target key 3) to the declaration, receipt lookup and command subscription. Only a completed, failed declaration with this marker can carry a refusal result (key 13), either `port_unmentioned` or `forwarding_disabled`. The viewer renders its own message. An unmarked declaration uses the original service result or fails without a result. A lost outcome remains uncertain.

With REALTIME_TCP ≥3 and THREADS_CORE ≥5, `tcp.servers` returns up to 64 listening servers for one visible thread. Each row contains an opaque process identity, port and command name. With THREADS_CORE ≥14, a viewer may set selector key 3 (`shortLived: true`). The owner then sets row key 4 (`shortLived: true`) on a server that is probably a test or a helper: its process started less than a minute ago, on a port from the operating system's dynamic range. The receipted `tcp.stopServer` command targets that thread and carries the identity and port. The owner verifies the process start identity, ownership and current authority before signaling. Both controls require mask 128. Never infer authority to stop a process from a lease, a port number or discovery alone.

A viewer can ask the owner to unbind one messaging conversation from a thread with `messaging.unbind` (MESSAGING ≥3 and THREADS_CORE ≥5). The command targets the thread and carries the `bindingId` and, for a named connection, its `connectionId`. It requires masks 4 and 2048, `turn_control` and authority over the thread's origin, and rejects a device namespace. The owner revokes the binding only if its own row for that thread shows it. The receipt's `outcome` is `revoked`, or `not_found` when that thread has no such active binding, and `notifiedPlatform` reports whether the platform got its confirmation. An owner that offers MESSAGING 1 or 2 refuses the tag with `ERR_PROFILE_UNSUPPORTED`.

One bound Lane 4 stream carries raw PTY input and output (eight-byte output sequence prefix) or TCP bytes. PTY_RESIZE and TCP_OPEN apply only to the matching binding. Never mirror bytes over RPC, base64 polling or another window protocol, except for the phone localhost pages below. Detach drops the binding and output interest without closing the shell. Forward exit and interruption explicitly. An owner sends the exit after the viewer has returned credit for all output, or has returned none for 10 seconds. If the link drops first, the exit waits for the viewer to reconnect within the disconnect grace. §11.3 governs relay and credit.

**One exception: localhost pages on a phone.** A phone whose verified ingress negotiated CONNECT ≥8 has no Lane 4. For these pages only, `connect.link` carries TCP bytes in bounded unary Lane 2 calls between the phone and its own gateway (§11.3.2). The gateway terminates those calls. On a native owner leg the same page uses the profile 11 controls and Lane 4 bytes defined here. The exception never covers a PTY, a desktop link, a routed call or an older CONNECT version, and it adds no grant. It is one more typed operation of the same protocol, negotiated like any other (§6.1).

### 8.9 Complete backend disposition

The [backend registry](../../packages/federation/src/federation-backend-methods.ts) at `9e206c5bd` contains **183 names**. Each suffix below omits `backend.` and appears once. This is a migration inventory, never a wire dispatch table. Q and D denote the typed families in §6.3. Where several source names share a row, preserve their distinct selectors or actions under that family. No pass-through method string or arbitrary payload is allowed. Retired handlers have no native opcode.

| Profile | Native disposition | Source names |
|---|---|---|
| 1 | collection.read THREAD_LIST (lens, project, archive, search, exact) | `getNavigationQueryPage`, `getProjectPage`, `lookupArchivedThreads`, `searchNavigationThreads`, `searchFederatedThreads`, `resolveThread` |
| 1 | search.threads / RPC_CANCEL | `searchThreadContent`, `cancelThreadContentSearch` |
| — | Retire upgrade-only handlers. Use bounded THREAD_LIST. | `getNavigationDescendantPage`, `getNavigationSnapshot`, `listThreads` |
| 1 | Q directory, roots and launchpad | `listRemoteProjectRoots`, `browseRemoteProjectFolders`, `getNavigationLaunchpadConfig` |
| 1 | D directory registration, removal, archive, seen and attention lease | `registerRemoteProjectFolder`, `removeNavigationDirectory`, `archiveNavigationDirectory`, `markNavigationDirectorySeen`, `releaseNavigationAttentionView` |
| 5 | D clone and cancellation | `cloneRemoteProjectRepository`, `cancelRemoteProjectClone` |
| 2 | thread.describe (link is view-only) | `getNavigationSelectedDetail`, `getNavigationThreadLinkDetail` |
| 2 | thread.history (window or turn reply) | `readThread`, `readTurnAssistantReply` |
| 2 | collection.read THREAD_QUEUE summary / entry | `getNavigationQueueProjection`, `readQueuedTurn` |
| 2 | Q admission, skills, backends and model recents (mask 1) | `resolveThreadAdmissionState`, `listSkills`, `listBackends`, `listModelSettingsRecents` |
| 2 | Q usage, pricing, history analysis and output (mask 3) | `readUsageActivity`, `readThreadFamilyPricing`, `analyzeUsageActivity`, `inspectTokenMiserOutput`, `analyzeThreadToolHistory` |
| 2 v2 | resource.prepare + open (transcript media or preview) | `readTranscriptAudio`, `readTranscriptImage`, `renderTranscriptPdfCover`, `readTranscriptPdf` |
| 2 | D seen, reaction, lock, hibernation and placement (8) | `markThreadSeen`, `setThreadReaction`, `setThreadLock`, `setThreadCheckoutHibernation`, `setThreadPin`, `setThreadSettledV1`, `settleDirectoryUnpinnedV1`, `setThreadSnoozeV1`, `undoThreadPlacementV1`, `reorderThreadPins`, `setDirectoryPin`, `reorderDirectoryPins` |
| 4 | Retire obsolete merge holds, use explicit dependency commands | `manageThreadMergeHolds` |
| 4 | collection.read THREAD_DEPENDENCIES / D edge mutation / events.subscribe `owner` (`thread_dependencies`, THREADS_CORE v9) | `manageThreadDependencies` |
| 2 | D mount, parent, order and collapse (8) | `mountRemoteChild`, `setThreadParent`, `mutateThreadParentV1`, `updateSubthreadOrder`, `setSubthreadsCollapsed` |
| 5 | Q forge, merge preflight and held wakes | `readForge`, `readThreadPullRequestMergeV1`, `listProjectHeldWakeups` |
| 5 | D PR attachment, dispatch, watches, automation and wakes | `detachThreadPullRequest`, `setThreadPrAutoDispatch`, `cancelThreadPrAutoDispatch`, `sendThreadPrAutoDispatchNow`, `manageThreadPrWatchesV1`, `setProjectForgeAutomation`, `resolveProjectHeldWakeups` |
| 5 | D merge with explicit strategy and preconditions | `mergeThreadPullRequestV1` |
| 2 | D archive, restore, create, fork and rename (8) | `archiveThread`, `restoreThread`, `undoArchiveThreadV1`, `startThread`, `forkThread`, `renameThread` |
| 2 | D turn.start / turn.steer (7) | `startTurn`, `submitTurnRequest`, `submitSteerRequest`, `steerTurn` |
| 2 | command.receipt for start / steer (7) | `getTurnRequest`, `getSteerRequest` |
| 2 | D queue edit, cancel, release, reorder and pause (4) | `replaceQueuedMessage`, `cancelQueuedTurn`, `releaseQueuedTurn`, `moveQueuedTurn`, `setQueuedTurnPaused` |
| 2 | Q active turn ID (4) | `resolveActiveTurn` |
| 2 | D recovery, reviews and active turn control (4) | `controlThreadTurnRecovery`, `startReview`, `startPullRequestReview`, `startExtendedReview`, `controlActiveTurn`, `interruptTurn`, `stopSubAgent`, `dismissFailedSubAgents` |
| 2 + 7 | D messaging review (4 + 2048) | `startMessagingClaudeReview` |
| 6 | collection.read SCHEDULED_ACTIONS | `listScheduledThreadActions` |
| 6 | D schedule.upsert by target, cancel and run | `createScheduledThreadAction`, `createScheduledPullRequestReview`, `updateScheduledThreadAction`, `updateScheduledPullRequestReview`, `createScheduledExtendedReview`, `updateScheduledExtendedReview`, `cancelScheduledThreadAction`, `sendScheduledThreadActionNow` |
| 2 | D compact, rewind and undo (4) | `compactThread`, `rewindThread`, `undoThreadRewind` |
| 2 | Q rewind preview, MCP and memory (3) | `previewThreadRewind`, `listMcpConnections`, `readThreadMcpConnections`, `describeThreadMcpConnections`, `readMcpApp`, `listThreadMcpServers`, `readAgentMemory` |
| 2 | D MCP settings, execution mode, runtime, agent, memory, model and recents (8) | `setThreadMcpConnections`, `setThreadExecutionMode`, `queueThreadExecutionMode`, `cancelThreadExecutionModeQueue`, `setAcpSessionRuntimeOption`, `setThreadAgent`, `writeAgentMemory`, `setThreadTokenMiser`, `setThreadJobMonitorCreation`, `setThreadModelSettings`, `recordModelSettingsRecent` |
| 2 | D MCP tool call and approval decisions (4 plus tool policy) | `callMcpAppTool`, `submitServerRequest`, `approveGuardianDeniedAction` |
| 2 | D environment startup, failure, run and stop (4) | `continueThreadEnvironmentStartup`, `acknowledgeThreadEnvironmentFailure`, `runCodexEnvironmentAction`, `stopCodexEnvironmentAction` |
| 2 | D environment, directory and launchpad management (8) | `setCodexThreadEnvironment`, `ensureDirectoryLaunchpad`, `attachDirectoryToThread`, `detachDirectoryFromThread`, `materializeDirectoryLaunchpad`, `manageLaunchpadCreation` |
| 2 | Q / D recent file references (3 / 8) | `listRecentFileReferences`, `recordRecentFileReferences` |
| 5 | Q drift, commit plan, PR and Git status, commits, diff and lock | `checkThreadBranchDrift`, `readThreadCommitPushPlan`, `refreshThreadPullRequests`, `refreshDirectoryGitStatuses`, `refreshThreadGitWorkingState`, `listWorktreeUnpublishedCommits`, `getWorktreeUnpublishedCommitDiff`, `readThreadWorktreeLock` |
| 5 | D expected branch, switch, draft, commit and push | `updateThreadExpectedBranch`, `retainThreadBranchDrift`, `switchThreadBranch`, `draftThreadCommitMessage`, `commitAndPushThread` |
| 5 | D handoff, new worktree, recreate, move and removal | `handoffThreadWorkspace`, `handoffThreadWorkspaceToNewWorktree`, `recreateThreadWorktree`, `moveThreadToMainCheckout`, `removeLockedThreadWorktrees` |
| 10 | Q / D background terminal inventory and termination | `listBackgroundTerminals`, `terminateBackgroundTerminal` |
| 7 | Q PDF support and platform status | `supportsMessagingPdfTools`, `readMessagingPlatformStatuses` |
| 1 admin | Q applications, capture and load | `applicationWorkspaceExists`, `readApplications`, `readPwrSnapConnectionStatus`, `getLoadStatus` |
| 1 admin | D MCP reload, app launch, trust, identity and intake | `reloadCodexMcpConfig`, `openApplication`, `trustCodexProject`, `setCelestialIcon`, `setFederationShortName`, `starMapIntake` |
| 8 | Q items, PR states, projects and policies | `readFactoryPeerLocalItems`, `readFactoryPeerPrStates`, `listFactoryPeerProjects`, `readFactoryPeerPolicies` |
| 8 | D step, PR, continuation, autopilot and refinery assignment | `advanceFactoryLocalStep`, `openFactoryLocalPullRequest`, `controlFactoryThreadContinuation`, `setFactoryPeerAutopilotMode`, `syncFactoryRefineryAssignment` |

**Added after the baseline.** The registry now contains 188 names: the 183 above and these five. Record a later name here and leave the baseline table unchanged.

| Profile | Native disposition | Source names |
|---|---|---|
| 6 | D schedule.upsert for a messaging review to-do (8 + 2048) | `createMessagingReviewTodo` |
| 8 | Q factory.policies, fleet status | `readFactoryPeerStatus` |
| 8 | D factory.step, keyed fleet dispatch | `dispatchFactoryPeerThread` |
| 8 | D factory.autopilot, fleet configuration | `configureFactoryPeer` |
| 7 + 2 | D messaging.unbind, revoke one binding of an owned thread (4 + 2048) | `revokeThreadMessagingBindingV1` |

The four retired names stay in the baseline table and count toward the 183. [pwf3-tier2-dispatch.test.ts](../../apps/desktop/src/main/__tests__/pwf3-tier2-dispatch.test.ts) reads both tables. It fails when a registry name is missing, repeated or stale here, when a retired name is dropped, or when a live name has no native desktop method.

**Outside the 183.** The following independently registered operations also gate deletion. Keep administrative and owner-only restrictions even if a peer implements the schema.

| Source surface | Native disposition |
|---|---|
| Thread todos and reviews | 3 collection for thread, project and feed. Q for review, dispatch environment and auto-fix state. D for review update, resolve/batch, check, project, access, action, plan, disarm and CI deployment. Feed acknowledgement is scoped. |
| Operator requests and agent notifications | 2 Q (3) list, pending, dismissed and snapshot. D (4) reply, mark seen, dismiss and manage. Thread handoff prepare, send and import use D (8) with verified resources. |
| Messaging | 7 Q destination and binding lookup. D for authorized delivery and contained upload. Originals and attachments additionally require resource grants and applicable navigation access. Preserve contained-operation limits. |
| Setup proposals (`setupProposals.list` and `setupProposals.decide`, added in #5824) | 2 Q (3) `setup.proposals` list. D (4) `setup.decide` approve, deny, refresh or retry, naming the proposal ID and version. Both need THREADS_CORE v5, `setup_proposals` and `pending_request_control`. Reading also needs `thread_detail`, and deciding needs `turn_control`. Both refuse a caller with a device namespace. A decision must target the owner that receives it, and that owner does not apply it to a different proposal version. Subscribe to `owner` (`setup_proposals`) for changes. |
| Research | 9 Q snapshot, changes, events, search, readItem, harnessStatus, harnessCheck and listMathosSwarms. D work, prepare, withdraw, update, harnessStart and harnessReconcile. Subscribe to run changes. |
| `resourceCheckouts.authority.v2` | 12 Q discovery/status and D request, extend, release, cancel and authorized delegation. Preserve holder, authority, generation, expiry and idempotency. Definition and ownership resolution stay local. |
| Peer roles, membership and probe | Session role and route checks plus 1 admin Q/D for authorized policy reads and changes. A member declaration cannot set grants. |
| Outpost and shutdown | 1 admin Q host policy, D model sync, update and shutdown. Drain new work, publish typed progress or failure, interrupt remaining streams explicitly, renegotiate pins and grants on reconnect and recover pending receipts. |
| Connect | `thread.readPage` → `thread.history`, `thread.reply` → `command.dispatch` (turn.start or turn.steer), `thread.receipt` → `command.receipt`. Preserve the device namespace. |
| Files, PTY, services and old subscriptions | §§8.5–8.8 replace begin/chunk/checkpoint/finish/cancel, pull and transcript resolution, polling, exchange, legacy windows and backend notifications. |

---

## 9. Security, Privacy & Operational Considerations

1. **Zero Plaintext Leakage to Cloudflared / Proxies / Passthrough Relays:** Under Carrier A (SIGMA-I), Cloudflare Tunnel edge nodes and reverse proxies observe only TLS-terminated opaque binary WebSocket frames containing bounded AEAD records. Both `server_peer_id` and `client_peer_id` are encrypted in Flights 2 and 3, preventing peer-graph correlation by intermediaries.
2. **Downgrade, Narrowing & Reflection Resistance:** `CanonicalTranscript_1_2` (`th_12`) binds `ver=3`, both ephemeral keys, both nonces, `offered_features`, `CanonicalProfiles(offered_profiles)`, `requested_scopes`, `selected_features`, and optional PQ KEM artifacts into the HKDF key schedule and AEAD AAD. `ServerSigInput` (`sig_s`) additionally binds `server_peer_id`, `server_ed25519_pk`, `CanonicalProfiles(selected_profiles)`, and `granted_scopes` under the server's long-term `Ed25519` key (while keeping them encrypted inside `enc_server_auth`), and `ClientSigInput` (`sig_c`) binds `th_full = SHA-256(th_12 || enc_server_auth)`, `client_peer_id`, and `client_ed25519_pk` using role-separated domain strings (`"PWF3-handshake-server-v3\0"` vs `"PWF3-handshake-client-v3\0"`). Active version, PQ, profile, or scope narrowing/escalation breaks both AEAD authentication and Ed25519 verification.
3. **Constant-Time Peer Pin Verification:** Following Dormer `noise/ik.rs:148-158`, the server MUST verify `Ed25519` proof of possession BEFORE scanning `enrolled_peers` in constant time, closing any enrolled-peer membership timing oracle.
4. **Contributory DH, Constant-Time Elligator 2 & Key Zeroization:** Both ends MUST reject all-zero X25519 shared secrets (RFC 7748 §6.1), compute CPace255 Elligator 2 map-to-curve using constant-time fixed-limb `GF(2^255 - 19)` arithmetic (never variable-time `BigInt` modular exponentiation), and zeroize ephemeral secrets, scratch limbs, and retired epoch keys immediately.
5. **Decompression Bomb & Memory Exhaustion Defense:** Pre-auth frames are capped at `4 KiB`; post-auth payloads are capped at `64 KiB` (Control/Event/Realtime) or `256 KiB` (InteractiveRpc/BulkBlob) BOTH on wire and after Zstd decompression. `PayloadLen` and declared `uncompressed_len` are verified BEFORE buffer allocation.
6. **Route Independence & Loopback Isolation (`t3code` `05_remote.md`):** Saved routes are untrusted hints. Clients MUST verify the pinned `Ed25519` peer identity before transmitting any domain data, MUST NEVER fall back to `127.0.0.1` when a remote route fails, and MUST NEVER downgrade `wss://` to `ws://` for a peer paired over HTTPS.
7. **Fenced Delegated Work (`t3code` `linkOrigin`):** Threads spawned by a peer lacking `SCOPE_PEER_ADMIN` / full-access scope carry an immutable `link_origin` stamp restricting mutations to that origin's threads and preventing escalation to host settings or further pairing.
8. **Auditability Without Secrets:** Security audit logs record `(ts_ms, event_kind, peer_id, granted_scopes, close_code)` and MUST NEVER log CPace codes, ephemeral keys, session keys, or thread content.

---

## 10. Canonical Wire & Cross-Implementation Crypto Test Vectors

The TypeScript codec and [Python oracles](../../packages/federation/test-vectors/) cover the pre-freeze fixtures. Vectors 1–5 and 8–9 retain their inputs. Vector 6 carries an epoch-bound cursor. Vectors 7 and 10 below replace the old handshake and dependent record outputs. Vectors 11–15 specify new application cases. Updating executable fixtures and verifying identical bytes, decoded values and failures in desktop TypeScript and iOS Swift are Tier 1 gates.

See [application compatibility checks](../../packages/federation/test-vectors/README.md) for the published baseline, executable positive and negative examples and remaining coverage limits. Frame `6.scalar` preserves the earlier compatibility encoding separately from vector 6.

Identity keys use RFC 8032 Ed25519 test vector 1 (host seed `9d61b19d...cae7f60`, pk `d75a9801...f707511a`) and test vector 2 (viewer seed `4ccd089b...4fb8a6fb`, pk `3d4017c3...2af4660c`).

### Vector 1 — Control `PING` Frame (27 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x01 (Control)`, `flags=0x00`, `type=0x03 (PING)`, `stream=0`, `len=11`
- Payload: Deterministic CBOR `{ 1: 1700000000000 }` (`a1 01 1b 00 00 01 8b cf e5 68 00`)
```hex
50 57 46 33 03 01 00 03 00 00 00 00 00 00 00 0b
a1 01 1b 00 00 01 8b cf e5 68 00
```

### Vector 2 — Control `ERROR` Frame (`ERR_ITEM_TOO_LARGE`, 31 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x01`, `flags=0x00`, `type=0x05 (ERROR)`, `stream=0`, `len=15`
- Payload: Deterministic CBOR `{ 1: 0x0402, 2: false, 5: "budget" }`
```hex
50 57 46 33 03 01 00 05 00 00 00 00 00 00 00 0f
a3 01 19 04 02 02 f4 05 66 62 75 64 67 65 74
```

### Vector 3 — InteractiveRpc `RPC_CANCEL` Frame (21 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x02 (InteractiveRpc)`, `flags=0x00`, `type=0x04 (RPC_CANCEL)`, `stream=7`, `len=5`
- Payload: Deterministic CBOR `{ 1: 0x0105 (ERR_CANCELLED) }`
```hex
50 57 46 33 03 02 00 04 00 00 00 07 00 00 00 05
a1 01 19 01 05
```

### Vector 4 — RealtimeIo `PTY_DATA` Frame (Raw Binary, 23 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x04 (RealtimeIo)`, `flags=0x00`, `type=0x01 (PTY_DATA)`, `stream=42 (0x2a)`, `len=7`
- Payload: Raw UTF-8 `"ls -la\n"` (zero base64, zero JSON!)
```hex
50 57 46 33 03 04 00 01 00 00 00 2a 00 00 00 07
6c 73 20 2d 6c 61 0a
```

### Vector 5 — BulkBlob `BLOB_CHUNK` Final Frame (28 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x05 (BulkBlob)`, `flags=0x01 (END_STREAM)`, `type=0x02 (BLOB_CHUNK)`, `stream=99 (0x63)`, `len=12`
- Payload: `u64_be(offset = 0) || de ad be ef`
```hex
50 57 46 33 03 05 01 02 00 00 00 63 00 00 00 0c
00 00 00 00 00 00 00 00 de ad be ef
```

### Vector 6 — `CollectionResponse.Unchanged` Frame (62 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x02`, `flags=0x01 (END_STREAM)`, `type=0x02 (RPC_OK)`, `stream=12 (0x0c)`, `len=46 (0x2e)`
- Payload: Deterministic CBOR `{ 1: { 1: 1 (Unchanged), 2: SHA-256("pwf3-page-0"), 3: {1: 7, 2: 0} (ReplayCursor) } }`
- `rev0 = 6d21077a58052e29b9d114869fa35dfa477664b3dc62b4eca33d98ae7002f225`
```hex
50 57 46 33 03 02 01 02 00 00 00 0c 00 00 00 2e
a1 01 a3 01 01 02 58 20 6d 21 07 7a 58 05 2e 29 b9 d1
14 86 9f a3 5d fa 47 76 64 b3 dc 62 b4 ec a3 3d
98 ae 70 02 f2 25 03 a2 01 07 02 00
```

### Vector 7 — Reconciled SIGMA-I Full Transcript, CBOR, HKDF, Mutual Ed25519 & AEAD
- Inputs: `ver=3`, `e_c_sk = 0x11^32` (`e_c = 7b4e909b...0f73f13`), `e_s_sk = 0x22^32` (`e_s = 0faa684e...78570f20`), `n_c = 0x33^32`, `n_s = 0x44^32`, `offered_features = 0x12f`, `offered_profiles = { 1: 1, 2: 3 }`, `requested_scopes = 0x0f`, `selected_features = 0x12c`, `selected_profiles = { 1: 1, 2: 2 }` (version narrowing `2 <= 3`), `granted_scopes = 0x07`, `server_peer_id = "peer-host-01"` (RFC 8032 vector 1), `client_peer_id = "peer-viewer-01"` (RFC 8032 vector 2)
- `th_12 = SHA-256(CanonicalTranscript_1_2)` (182 B transcript):
```hex
dc1df8458fb9b3eea7550dd2c35eecfc55091a1364e3f746fc74142dd6530cdb
```
- `dh = X25519(e_c_sk, e_s)`: `9e004098efc091d4ec2663b4e9f5cfd4d7064571690b4bea97ab146ab9f35056`
- `k_hs_s2c`: `faed7f28777a71ba8f618c242c7c0aa4893b6ee017c93ca1d99417f8131007b3`
- `k_hs_c2s`: `ae5f7048c8cdd49055fe3775667a078e9a20f9a08ba67d74e21c29d400525a89`
- `k_app_c2s`: `60c101024b16b3d2696d9400aee667a00cf8ba65d6e0c09790f31eb7871521a2`
- `k_app_s2c`: `3b82395512785bc63d998508d8e0dad837b377a6ad0728cb746e04d23b188a3d`
- `session_id`: `1124bf943e2c439fad2bb45a083944e1fcda1a1b91a9f13cb011b64a742d88a2`
- `sig_s = Ed25519_Sign(sk_s, ServerSigInput)` (64 B):
```hex
ab3e65479f9d4186e8028e86207704f057453f05f6522600def11faad7c3ac11
0cf3cb18d3eaf2177a1e38bd04784d7731412b539c4ae52e723237c80613a206
```
- `th_full = SHA-256(th_12 || enc_server_auth)`:
```hex
5e7af9d89fb79525e7bce74fc269baf4529897f55cf58214ae707400f0b4454f
```
- `sig_c = Ed25519_Sign(sk_c, ClientSigInput)` (64 B):
```hex
36a809b76cb63f97dfaf1dd146300a6038d7bb6628c759b10943276fb854b5c0
bfc63c5cecf4dbf57a6636551bee7abe4800949a4563faef26fb24e40b4d7306
```
Use the §3.2.4 maps with the masks above. CBOR key 4 encodes the offer as `19 01 2f` and the selection as `19 01 2c`. The transcript uses fixed-width u64 masks. The version 3 offer for profile 2 is a synthetic narrowing test.

### Vector 8 — CPace255 (`draft-irtf-cfrg-cpace-17`) AD, Context, Generator, ISK & Enrollment Key
- Official `draft-irtf-cfrg-cpace-17` Appendix B.1.1 generator (`PRS="Password"`, `CI=6f630b425f726573706f6e6465720b415f696e69746961746f72`, `sid=7e4b4791d6a8ef019b936c79fb7f2c57`):
  `64e8099e3ea682cfdc5cb665c057ebb514d06bf23ebc9f743b51b82242327074`
- `AD_host` (`host_peer_id = "peer-host-01"`, `host_display_name = "Mac Studio"`, `host_ed25519_pk = d75a98...511a`, `offered_grant_scopes = 0x3f`, 88 bytes):
```hex
50 57 46 33 2d 63 70 61 63 65 2d 61 64 2d 68 6f
73 74 2d 76 33 00 00 0c 70 65 65 72 2d 68 6f 73
74 2d 30 31 00 0a 4d 61 63 20 53 74 75 64 69 6f
d7 5a 98 01 82 b1 0a b7 d5 4b fe d3 c9 64 07 3a
0e e1 72 f3 da a6 23 25 af 02 1a 68 f7 07 51 1a
00 00 00 00 00 00 00 3f
```
- `SHA-256(AD_host)`: `e25f2328d438f1648b9a7e0ed9913a7cb4b60e710187fdc3d42dede89a6f963f`
- PWF3 pairing flow (`code="ABCDEFGHJKMNPQRS"`, `sid=0xaa^16`, `viewer=("peer-viewer-01","MacBook Pro",pk_2,0x0f)`, `ya_sk=0x31^32`, `yb_sk=0x42^32`):
  - `G`: `f14ae1b270718f3b216672bd10c22a393c0c4d93074a927e00499e98118cf229`
  - `ISK`: `a3f87c13afa37885596fe454e0d83d154270163fdead236f7ae6444eeda6341b084a89db1d36db5ad9ca4e863cb660570a3b0022cc8790c1efe6e10cf9cfc114`
  - `confirm_digest`: `3112c9d1f560100ff606fe0638a8633fed2261cccf1c8328306131b08e5d224d`
  - `enrollment_key`: `c4aa0c9e1401931d4f598392de7bf7126ab7c7dc97a2b8807b2e1db0b4031731`

### Vector 9 — Nearby Commit-Reveal Full-Transcript SAS Derivation
- Inputs: `ver=3`, `host_peer_id = "peer-host-01"`, `viewer_peer_id = "peer-viewer-01"`, `host_ed25519_pk = d75a98...511a`, `viewer_ed25519_pk = 0x55^32`, `host_nonce = 0x77^32`, `viewer_nonce = 0x66^32`, `requested_grant_scopes = 0x0f` (184 bytes)
- `commitment = SHA-256("PWF3-pair-commit-v3\0" || 0x55^32 || 0x66^32)`: `cdf352b58e62d59d69a3796be2efaf057ed1ea2abc2d0061b53055b303c475ab`
- `sas_digest = SHA-256(sas_transcript)`: `4fc8d05f1b0f6f4a3d919baf88b4bcd3b9a52e4f1d5179259f006ad38c56ff98`
- **6-Digit Display Code:** `560607` (`0x4fc8d05f % 1_000_000`)
- **4-Word Phonetic Mnemonic:** `cepeba vajeva gunafo somuce` (`sas_digest[4..10] = 1b 0f 6f 4a 3d 91`)

### Vector 10 — Dormer-Style `RecordCipher` AES-256-GCM & Epoch Rekey
- Key epoch 0 (`k_app_c2s` from Vector 7), counter `0`, plaintext `"pwf3-record-epoch-0"`:
  `000000000000000060b82e07d82023477b55fec7f9494966ecbd9d9cd835a66146ee01ad3d7396171f4fb4`
- Key epoch 1 (`HKDF-Expand(k_app_c2s, "PWF3-rekey-v3\0" || 0x01, 32)`):
  `89e62a78542e5bc83d661a1a74784fb91621d65992cead130bdbcfadfd5676bb`
- Record epoch 1, counter `0`, plaintext `"pwf3-record-epoch-1"`:
  `00000000000000007751e9d1cb827ea871cd196296f6555a4f9d0b6442ce79b3eeb0a78a32755a5e7645b0`

### Vector 11 — Session and operation admission

- A pre-freeze offer or selection of `0xa8` fails with `0x0102`. `0x1a8` includes native and relay support. Client SESSION_ROLE `{1:1,2:0}` encodes as `a2 01 01 02 00`. An unknown key or a nonzero client receive mask closes the session with `ERR_PROTOCOL_VIOLATION` (`0x0101`).
- With `0x1a8`, selected profiles `{1:1,10:1,11:1}` (`a3 01 01 0a 01 0b 01`) and mask 64, relay.pty passes the transport gate and relay.tcp fails with `0x0202`. With mask 64 and only profile 1, relay.pty fails with `0x0303`. With profile 2 v1 and mask 512 reject thread-file prepare until v2.
- Verify each registered variant with exact success, malformed input, missing profile, denied grant and typed error round trips. Include both directions and narrowing during streaming.

### Vector 12 — Delta total

CollectionResponse payload (before RPC_OK wrapping), using zero-filled revision and token bytes for decoder testing. Spaces and line breaks are insignificant.

```hex
a7 01 04 02 5820
0000000000000000000000000000000000000000000000000000000000000000
03 a2 01 07 02 01 04 5820
0000000000000000000000000000000000000000000000000000000000000000
05 50 00000000000000000000000000000000
06 81 82 01 00 08 1a ffffffff
```

Expect Delta, epoch 7, seq 1, Keep(0) against one prior row and total 4294967295. Replace the final value with `00` for present zero, `20` or `1b 0000000100000000` for rejection. Remove key and value and change `a7` to `a6` for absence. Repeat with Page and a valid row through every §8.2 path.

### Vector 13 — Composite anchors

For two rows with thread ID `t`, the complete request key 5 and value are `05 a2 01 61 74 02 65 636f646578` for codex and `05 a2 01 61 74 02 66 636c61756465` for claude. Anchor each independently in both projections and resume each subscription. Expect distinct rows, cache entries, receipts and independently tracked cursors. With the same caller, scope, projection, order rule and two-row window, refresh revision A at revision B using the retained A baseline. Reversing the rows uses `[Keep(1), Keep(0)]` (`82 82 01 01 82 01 00`). A stale A continuation instead returns `0x0401`. Changing projection invalidates the baseline and requires a Page. Reject `05 61 74` and an unsupported list scope with `0x0404`. An absent well-formed anchor yields `0x0403`.

With profile 1 v1, reject `{1:1,2:{1:"lens",2:"summary",3:{1:"inventory"}},4:50}` and its SUB_OPEN. With v4, test successful and failed selected verification, a detached link and rejection of verification subscriptions. With v3, test a rename on an empty inventory and omission of the name when negotiating down to v2. With v2, require the same row and metadata validation for Page, Delta inserts and events. Reject a link with key 12 in this list. Accept it only in the corresponding exact summary. Reject summary fields under `compact` and keys 5 or 6 on history in both versions.

### Vector 14 — Snapshot race, restart and closed events

- A command receipt at epoch 7, sequence 9 carries key 13 and value `0d a2 01 07 02 09`. It changes at sequence 10 before the read reaches the client. SUB_OPEN for ID 1 carries key 4 and value `04 a2 01 07 02 09`. SUB_ACK payload `a2 01 01 02 a2 01 07 02 0a` leaves the applied sequence at 9. A valid batch with epoch 7, base 9 and new sequence 10 advances it once. Repeat the race for each §8.5 snapshot source using its own cursor field.
- Reopen ID 1 on a new session after the owner restarts at epoch 8 and reaches sequence 10 again. Presenting (7,10) MUST yield SUB_RESET payload `a3 01 01 02 a2 01 08 02 0a 03 19 04 01` and no replay. A late epoch 7 batch cannot update epoch 8 state.
- Replace the last event in an otherwise valid batch with an unknown variant, then with a malformed known variant. Both fail the entire batch, including the valid prefix. Preserve the prior cursor. Reject scalar cursors and missing EVENT_BATCH key 6.

### Vector 15 — Finite stream credit

Stream 200 `search.content` hits with 3 KiB excerpts. Excerpts alone total 614,400 bytes, exceeding the 524,288-byte initial stream credit. With an actively consuming reader, verify WINDOW_UPDATE before RPC_OK on every hop, completion without a stall and exact credit balance including headers. Repeat with cancellation after a partial credit batch and verify the remainder is returned exactly once.

---

## 11. 1.6.x → 1.7.0 Implementation Order of Operations & Legacy Removal

### 11.1 Protocol selection in 1.6.x

At the review baseline, legacy is the default. The following selection rules apply to the native target. No mode permits an embedded legacy payload.

| `[federation] protocol_mode` | Experimental switch | Production behavior |
|---|---|---|
| `legacy` (default) | Off | Use legacy connections. |
| `auto` | On | Select compatible native routes. Default only after Tier 1 and Tier 2 pass. |
| `experimental_v3` | On | Same migration and route rules as `auto`. |
| `force_legacy` | Off | Disable PWF3 even with an explicit carrier override. |

Changing the switch writes `auto` or `legacy`. An unchanged effective configuration MUST NOT restart Federation. A Settings write already handled by the config subscription MUST await the pending restart. `FederationRestartCoalescer` serializes passes and combines changes arriving during a pass into one pending pass.

### 11.2 Endpoint migration and isolation

In 1.6.x an explicitly selected legacy session MAY use the standalone `/` listener. Isolate its dispatch, codecs, directory publication and routes. Never forward between protocols. An old requester can use that independent listener only under legacy policy. Native callers choose another compatible native path or surface upgrade required. This applies in both mixed-version directions.

The old `pwf3_ready_v1` signal, migration proof and saved `gatewayPwf3Migration` record cannot establish native compatibility or grant access. Treat saved endpoints only as hints. Reauthenticate the pinned peer and require §6 before dispatch, including after explicit rollback and re-enable. A failed negotiation MUST NOT initiate a legacy retry.

**Desktop routes.** On the designated Cloudflare endpoint, the client presents the Access service token headers or a Sign-In OAuth bearer token and, when configured, the mTLS client certificate and key. Credentials MUST stay scoped to that endpoint and out of diagnostics. The SSH carrier opens `ws://` over the authenticated forward socket. A secure pairing MUST reject ordinary cleartext WebSockets. Every route still requires the pinned SIGMA-I handshake and encryption under §3.2.3.

For Cloudflare ingress, the gateway MUST require an enabled, loopback-delivered tunnel and a successful `verifyCloudflareAccessAssertion` before upgrading `/v3/fed/ws` or serving `/v3/fed/pair/*`. Missing or invalid assertions fail closed with 403 on upgrade and the legacy concealed 404 on pairing. Unavailable or misconfigured verifiers return HTTP 503 and MUST NOT invalidate a cached Sign-In OAuth token. Apply the same checks to device sessions. `closeCloudflareConnections()` destroys pending and active Cloudflare carriers while preserving direct LAN and Tailscale sessions.

Only genuine Cloudflare Access 401/403 token rejections invalidate a cached Sign-In OAuth token so the next attempt can refresh it. Service-token and mTLS 403 responses surface a credential refusal. Authentication, certificate and pin failures MUST NOT select legacy. A 404, 426 or missing subprotocol cannot authorize downgrade. While connected, the client refreshes OAuth access tokens in the background without interrupting PWF3 and warns before the grant expires. A grant requiring renewed sign-in closes the connection.

### 11.3 Multi-hop graph protocol

Each adjacent pair negotiates an independent pinned SIGMA-I session. This is trusted gateway forwarding. A gateway terminates its two sessions and can see the forwarded content. No end-to-end cryptographic session between nonadjacent peers is implied. The native routes below use Lane 2 request or Lane 3 subscription metadata and session-local IDs. They leave `HAS_ROUTE_HOP` clear.

**Route admission.** A path is an ordered array of one to eight distinct instance IDs, starting at the requester and ending at the authenticated sender. Neither the receiver nor destination may occur in it. The receiver MUST authenticate the origin against the live reverse route through the sender, check the origin's enrolled role and authorization, and enforce the receiving session's grant. A gateway MUST select a live next hop outside the path, append itself and enforce the next session's grant. A ninth link is forbidden. A path is never proof of authority. Reject revoked identities with `ERR_PEER_REVOKED` and insufficient rights with `ERR_SCOPE_DENIED`. Failure of authentication, signatures or pin checks never selects a legacy route.

**Forwarding.** Direct calls omit route metadata. Routed RPC_REQ and SUB_OPEN use key 5 `{1: destination, 2: path, 3: effectiveScopeMask, 4?: delegatedCaller}`. At ingress require a singleton path matching the authenticated requester. The first gateway verifies the pin, derives the caller namespace and intersects the claimed mask with both inbound and outbound grants and policy. Only an authorized transit gateway can append path entries or attest a delegated caller. Bind the reverse route for the client to the live ingress session, without publishing a client directory entry. Subsequent gateways verify the reverse path and narrow again against outbound grant and current origin policy. The owner intersects with its receiving grant and authorizes the original caller and target. Bind every subscription and data stream to that same authorization. Never substitute gateway identity or privileges. A forwarding gateway MUST NOT answer a remote query from its own inventory.

Use the same method and typed params at every hop, including `collection.read`. Reject a missing destination on transit requests. Retire the pre-freeze `relay.collection.read` params 9/10. Allocate fresh link IDs, retain bounded reverse mappings, subtract elapsed monotonic time including queueing from the remaining budget, and forward errors, cancellation and closure. Reject exhausted budgets with `ERR_DEADLINE_EXCEEDED`. No generic native-to-legacy translator is permitted.

Track eligible paths by owner and authenticated next-hop session. Select one preferred path at a time, discard stale profiles, grants and bindings on route change, and recheck before forwarding and before delivering late replies. Try a compatible alternative before dispatch or return `ERR_UPGRADE_REQUIRED` when no native next hop exists. Distinguish an offline peer (`ERR_PEER_OFFLINE`), unsupported negotiated profile (`ERR_PROFILE_UNSUPPORTED`) and interrupted link (`ERR_PEER_DISCONNECTED`). Recover in-flight mutations by receipt only.

**Realtime streams.** Require `CORE_STREAM_RELAY` on each link for Lane 2 `relay.pty` (PTY scope) or `relay.tcp` (TCP scope). Require profiles 10 and 11 respectively. Use the route above and params `{1: link_stream_id}`. IDs in `0x40000000..0x7fffffff` are reserved for relays. The low bit is 1 for the connection initiator and 0 for the responder. Each gateway pairs the incoming ID with a fresh outgoing ID. The success map `{1: owner_link_stream_id}` returns the final ID through the chain. Limit each session to 64 relay bindings. The setup budget starts at 5000 ms.

Bind the returned ID to §8.8 control, source and final gateway. Forward bytes unchanged, rewriting only the link stream ID. Await downstream credit before releasing inbound credit. PTY_RESET, TCP_CLOSE, scope loss or disconnect retires the binding and signals the surviving leg. Drop late frames. Rebind a live shell only through a fresh authorized snapshot. Resources likewise use independent hop credit, ACKs and aborts with the §8.7 barrier.

For relayed PTY and TCP traffic, queue admission reserves space and carrier completion permits another ordered write. Each gateway can pipeline a window of writes. It returns the inbound charge for each frame only when downstream `WINDOW_UPDATE` covers that frame, including its header, or when the binding retires. This also keeps `TCP_OPEN` and `PTY_RESIZE` in the credit order. The finite RPC rule in §4.4 still permits incremental credit on downstream acceptance under backpressure.

The desktop scheduler leaves room in each relay window for a terminal frame. On relay links it also reserves 1,152 connection bytes for up to 64 interruptions of 18 bytes each. Outstanding realtime relay data is capped at 1,984 KiB so stalled relay readers alone cannot trigger the 2 MiB socket pause. These scheduling limits preserve the wire windows and the receiver's aggregate backpressure thresholds.

An empty `TCP_CLOSE` carries orderly EOF behind preceding bytes. An interruption uses the existing two-byte big-endian reason field with `ERR_CANCELLED` (0x0105). Like `PTY_RESET`, it can interrupt a stalled handler. Older gateways that discard the reason may still serialize closure behind data.

#### 11.3.1 Connect phone circuits (retired)

CONNECT v1 let a phone pair separately with another owner and reach it through a gateway inside a nested encrypted session. Builds 1.6.32 to 1.6.35 shipped it. It required a per-phone forwarding switch, an owner sharing switch and a second pairing. A phone paired with a gateway now reaches every connected owner through §11.3.2, so this mode is removed.

Lane 4 type 7 on stream 1 stays reserved and must not be reused. Those builds can still send it. On a session that negotiated profile 13, return its flow-control credit and discard the frame. Never answer it, open a circuit or relay its content. Without profile 13 it remains a protocol violation.

#### 11.3.2 Trusted Connect dashboard (CONNECT v2)

Pair once at the trusted gateway. The phone connects through verified Cloudflare Access and pins the gateway on an encrypted PWF3 session. That session negotiates the verified phone offer in §6.1, a subset of this same protocol. The gateway can read requested content. The phone requests the dashboard without a second switch, an owner list or per-owner phone enrollment. Negotiate CONNECT v2 only where this contract is implemented. The unshipped v2 proposal for Lane 4 kinds 7–12 is retired.

Derive the caller from the authenticated device and its live gateway binding. Resolve exactly one authorized federation principal under existing policy. Neither an ordinary desktop identity nor the gateway’s privileges can stand in for that principal. Missing, revoked, conflicting or ambiguous bindings fail closed. Never infer additional rights from profile negotiation. Local-only grants stay local. Preserve existing pairing identities, local drafts and pending receipts.

**Other computers (CONNECT v25, verified phone ingress only).** An explicit
`connect.computers` read requires mask 3 and no route. Desktop-only revisions
22–24 remain unavailable on this leg. The dashboard retains its own coverage,
revision, cursors and 31 remote slots. The picker uses two request variants
with integer keys in the following order.

- `scan`, optionally followed by the current scan revision and cursor together.
  Check up to 16 candidates outside dashboard coverage, at most four at a time.
  One gateway directory snapshot supplies identity order. Only a live direct
  summary read or successful sibling grant probe can expose an entry. Each
  entry carries the federation ID, optional display name, ordinary rights
  (3, 7 or 15), shared CONNECT version capped at 20, a display code and
  a boolean for image calls. A sibling route never advertises images.
  Without image support, omit named pictures and their activity extension.
  The code is the first eight uppercase hexadecimal digits of SHA-256 over
  the exact UTF-8 federation ID. For `00000000-0000-4000-8000-000000000001`
  it is `11E594F4`. For `pwr_00000000-0000-4000-8000-000000000001` it is
  `CF6930EE`. Codes may collide. Never route or authorize by code or name.
- `threads`, revision, selected federation ID and optional cursor. Select only
  from the last scan page or refresh the same live selection. Recheck discovery,
  binding and read permission for each page of at most 25 summary rows.
  Use explicit history reads. There is no standing subscription.

Both replies carry a revision, rows and an optional next cursor. Revisions and
single-use cursors are opaque 16-byte values bound to one session. A scan lasts
up to two minutes. Selection replaces the page and expires after 15 minutes
without another thread-list read. A continuation may reveal coarse directory
size or response timing, even on an empty page. It promises no reachable
computer. Withhold missing, ambiguous, offline and denied entries alike.
Invalid or expired selections return the same unavailable result. Disconnect,
pairing, scope or route changes fence prior work. A choice never grants access.
Recheck every ordinary routed operation at the gateway and destination.

**Phone placement (CONNECT v24, desktop legs only).** The voice gateway sends
`connect.placement` with an empty map on behalf of an authenticated phone with
start access (15). The destination checks the delegated caller and live grant
before and after reading. Each desktop leg must support the operation. The
phone uses its existing voice contract. The reply has key 1 sample time in
Unix milliseconds, optional key 2 CPU pool (1 capacity, 2 granted CPU units,
3 queued request count), optional key 3 availability (`available`, `draining`,
`unavailable`) and optional key 4 connection class (`wired`, `wifi`, `metered`).
The owner opts into keys 2 and 3 together and key 4 independently. Never send
a holder, plan, note, network identifier or probe output. Discard future
samples and samples older than 60 seconds. Unknown facts do not exclude a
computer. This read grants no checkout or Factory access.

Use §11.3 routing and ordinary typed operations for remote data. Authenticate the origin and reverse path on each hop, intersect the device grant with ingress policy, the live route, capabilities, both directional link grants and current owner policy. Each owner must authorize the caller and target independently before reading, on changes and before delivery. Only authorized owners may contribute metadata or rows. Do not serve remote rows from a desktop’s cached copies. A conflicting identity fails closed. Deduplicate equivalent routes by owner identity. Invalidate and purge on authority loss, replacement or revocation, including late results and retained replay. Do not log payloads.

**Direct owner leg.** Between desktops, CONNECT v2 plus NAVIGATION ≥1 negotiates a native, one-shot THREAD_LIST collection.read with scope {kind: "connect-owner", projection: "summary", owner: peer, device: bstr32}. The gateway attests the public device key from verified phone ingress. The principal is the authenticated gateway and that device together. The device field alone grants nothing. The only operation delegated is list summary read (mask 3). Require a gateway or dual caller, the pinned direct owner as target, both directional masks, active full federation membership, gateway_relay, thread_navigation and thread_detail. Revalidate on delivery. No route envelope, subscription or legacy read can use this scope. The phone-facing projection still requires NAVIGATION ≥3. A desktop advertising this owner leg does not enable phone ingress.

Page limit 1–50, optional opaque cursor only. The owner returns Page with inventory list summaries and coverageState, ordered by §8.2.1 and restricted to locally owned rows. Bind continuations to the session, principal, target, scope and projection revision. Later routes require separate negotiation. Never substitute a cached desktop list or a generic desktop request for an unsupported owner.

**One sibling through a trusted hub (desktop CONNECT ≥23).** A paired phone's gateway G may ask a hub H for the live phone policy at sibling S. The verified phone offer does not change. Both desktop sessions must support this extension. The gateway uses the unique authenticated directory route and revision to S. S independently requires the reverse directory route to G through H. A label, a preferred path among conflicting claims or an advertisement alone confers no authority.

The sibling's profile accepts an explicit list under `[federation].phone_relay_grants`. Each string is `<gateway instance ID>/device-<base64url public key>/<mode>`. Modes are `read` (3), `send` (7) and `manage` (15). Missing or duplicate entries for this pairing give no access. Removing the entry withdraws the grant. G's verified pairing and each full desktop link's two masks and live policy can only reduce the owner's grant. Only `manage` permits confirmed launches. A relayed card can send a message or start a thread with a verified admission. No optional phone services are inherited. Like other trusted relays H sees the content and attests the previous hop.

The gateway probes one candidate with `connect.phoneGrant`, an empty map and the existing phone route to S. H verifies the sender G on path [device, G], appends itself and sends to the direct owner S only. S checks [device, G, H], delegated caller, current grant and link policy. It replies with {1: access}, bounded by the request. An unavailable or unauthorized route appears offline. Every actual operation rechecks current policy. A probe is neither a bearer credential nor a reservation. A routed THREAD_LIST uses the existing connect-owner scope with device and destination equal to the route. Receipts remain scoped to the device and original gateway.

The signed phone dashboard retains its first coverage map across pages. The gateway keeps the first 31 eligible direct owners in instance ID order plus itself and reports partial coverage when there are more. Voice can discover additional owners by instance ID on each directory page. The dashboard never rotates identities under an existing cursor.

**Conditional direct owner head (CONNECT ≥3).** Only on the authenticated desktop-to-desktop leg, a head request may supply key 6 (`knownRev`, bstr32) in place of a continuation. All v2 admission, projection and delivery checks still apply. Check the current authorized snapshot on every request. Return Unchanged (kind 1, matching revision, current snapshot cursor and coverage metadata) on a match, otherwise a new Page. No Delta, anchor, baseline, resume or route is allowed. Negotiate down to ordinary v2 pages on older links. Phone requests are unchanged.

The gateway may retain the first owner pages for the same device view and unchanged link bindings, capped at 1.5 MiB of encoded pages within the 2 MiB view budget. Send a revision only for a retained page. Reuse that page only after a matching authorized Unchanged reply in the current read. A missing page, denial, error, timeout or mismatched revision never authorizes reuse. Reconcile all owners before publishing a refresh. A single owner's arrival or departure reuses no retained page and follows §8.2.1. Do not replace a first-page baseline with a continuation. Discard baselines with the view.

The projection reads summaries only. Search spans all authorized targets independently of the pages loaded on the phone. Preparing new work selects an eligible owner locally. Detail, search, dispatch and receipt operations each need their own negotiated capability, target checks and grants. A read-only device cannot mutate. Never retry a mutation on reconnect. Reconcile outstanding receipts under their original identity (§8.6).

**Thread access for other owners (CONNECT ≥5).** The phone may open a thread that another authorized owner contributed, and reply to it, through the gateway. It uses the ordinary typed operations `thread.history`, `thread.subscribe`, and `command.dispatch` and `command.receipt` with tag `turn.start`. Every operation, tag and thread option that neither this list nor CONNECT ≥7 below names is refused with `ERR_SCOPE_DENIED`. Both the phone's verified dashboard ingress and the direct owner link must negotiate v5. An older owner stays summary only.

The Connect projection maps message text to portable turns. The owner bounds both the number of projected rows (at most the requested limit or ten, whichever is smaller) and the text per response (16,000 UTF-16 code units plus a possible surrogate pair boundary). Long messages occupy consecutive portable turns with stable part IDs. Each part uses UTF-8 byte offsets from zero. Read earlier parts with the ordinary earlier-turn anchor. There is no interior gap in this projection. A page without visible text can still carry an opaque continuation. Only the owner resolves these anchors, scoped to the authorized reader and thread. A refresh may retain the reader’s older anchor while replacing the newest window.

* *Phone leg.* The request carries the §11.3 route {destination: owner, path: [device], effectiveScopeMask}, without delegatedCaller. The device is the authenticated phone. The gateway refuses any other path or its own ID as the destination.
* *Phone authority.* Pairing the phone with the gateway is the operator's only approval. Its pairing grant, read (3) or read and send (15), covers every directly connected owner, within the access that owner already gives the gateway. There is no per-phone or per-owner switch. Revoking the phone ends its access everywhere.
* *Owner leg.* The gateway rebuilds the route as {destination: owner, path: [device, gateway], mask, delegatedCaller: "phone:" + device}. The mask is the intersection of the phone's current grant, both directional link grants, the gateway's policy for the owner and the requested mask. Only a directly connected owner qualifies. Later hops require separate negotiation.
* *Owner admission.* The principal is the authenticated gateway and the device together. Require a gateway or dual peer, exactly that path and caller, and the owner's live gateway_relay, thread_navigation and thread_detail for reads (mask 3), with turn_control for replies (mask 7). Check them again after each awaited step and before delivery. An owner serves a routed phone the same surface as its own paired phone: messages, a change feed that asks for a reread, and queued text turns under the thread's existing permissions.
* *Receipts.* The owner stores each reply durably under the principal, so two gateways that attest one phone never share receipts. The gateway attempts each call once and keeps no copy. After any disconnect the phone looks up its receipt and never resubmits it.
* *Failure.* An owner that is unknown, not connected, or not eligible for this phone's dashboard is `ERR_PEER_OFFLINE`, and one that disconnects during a call is `ERR_PEER_DISCONNECTED`. Neither ends the phone's session. The feed resets when the owner disconnects, or when either side narrows its grant. A reset never carries another owner's identity.

**Actions for other owners (CONNECT ≥7).** Everything a phone can do on the computer it is paired with, it can do on every connected owner. In addition to v5, the phone may route:

| Operation | Params |
| --- | --- |
| `collection.read` THREAD_TODOS | scope {kind: "feed", "connect"} or one thread's to-dos |
| `collection.read` PROJECT_DIRS | scope {kind: "roots"}: launch projects and ready providers. CONNECT ≥10 adds their settings |
| `collection.read` THREAD_LIST | scope {kind: "exact", projection: "summary"} with `verify`: one live review check |
| `command.dispatch`, `command.receipt` | tags `thread.create`, `todo.action`, `todo.resolve`, `todo.check`, `todo.deploy` |

An exact summary without `verify` is not routed. The dashboard already carries every summary the phone may see. Both links must negotiate v7. A v5 or v6 link keeps threads and replies, and refuses these with `ERR_SCOPE_DENIED`. The route, principal, single attempt, deadlines and failures are those of v5.

* *Projection.* Both legs use the NAVIGATION v5 phone projections of these reads. CONNECT v7 implies them on the owner leg, whatever NAVIGATION version that link negotiated for its own reads. The phone leg must negotiate NAVIGATION ≥5 itself.
* *Manage right.* A new thread and a to-do action need mask 15 from the phone. The phone's pairing supplies manage (8). The desktop link supplies operate (7), and never needs a manage grant of its own: two computers in one Federation already start threads and act on to-dos with turn_control. No switch, consent or second pairing is involved. Without mask 7 on the link the owner stays read only, for these operations as for replies.
* *Owner admission.* As in v5, and through the same owner services as a phone paired with that computer. The owner answers from its own state: its own projects, providers, to-dos, forge account and shared request budget. Check admission again after each awaited step, before the owner starts any work with an effect and before delivery.
* *Review check.* The owner checks one review that is attached to one of its own threads. A refusal covers that check only. It never ends the phone's session or withdraws a row.
* *At most once.* Before starting a thread or performing a to-do action, the owner durably claims the command in its PWF3 receipt log. The identity is the original owner, authenticated principal, operation and request ID. A paired device is its own principal here. For a delegated call the device and authenticating gateway together are the principal (§11.3.2, v5). A connection or route change that preserves that authority keeps the same claim. A changed target or input conflicts. Check today's grant for both dispatch and lookup.
* *Recovery.* The gateway makes one attempt. The phone retains the ID after a lost answer. Only the operator repeats a command. A matching retry or lookup can recover the original thread identity or card revision across restart. The owner keeps the digest and result metadata. Prompts, files, action output and setup diagnostics stay off disk. A definitive to-do refusal completes the claim with its error code. Only the live caller receives any explanatory text. Failure after submission or while recording an external result leaves the effect unconfirmed. A claim without a confirmed result returns `ERR_INTERNAL` with an unconfirmed outcome. It never authorizes another attempt. A refusal before the claim leaves the request eligible for admission.
* *Bounds.* Keep the claim for at least an hour from admission, through the expiry on the receipt. Without a live claim, refuse a creation timestamp at least an hour old or over five minutes ahead. Retain through an hour after any accepted future timestamp and persist the sweep time so clock rollback cannot revive a pruned request. Admit at most 4,096 new actions per profile per UTC hour and run at most eight concurrently per handler. Capacity pressure refuses new work with `ERR_OVERLOADED_BUSY` and leaves existing results available.
* *Refusal text.* An owner may explain a refused command in the error message, as it does for its own paired phone. The gateway forwards that text to the phone unchanged and never logs it.

**Phones with several pairings.** Each pairing keeps its own session, keys, dashboard and receipts. The phone merges the dashboards. No gateway learns about another pairing.

* A computer is identified by `gatewayOwner` for a paired gateway and by `owner` for the rows it carries. A thread is that identity, its backend and thread ID. Show it once.
* A pairing with the owner itself always wins while the phone still holds its rows, including during a reconnect. Otherwise prefer a live pairing, then the one with more `access`, then the higher `version`, then pairing order.
* The route of the row that is shown decides where every read and command goes. A command never moves to another route after it was sent.
* An older gateway sends no identity. Hide another gateway's row only when backend, thread ID and creation time all match.
* Ask each other owner for its to-dos through one pairing only. Read one owner at a time, and only an owner whose own rows changed.

The gateway's own settings may name connected owners that are missing from the dashboard and say why: the legacy protocol, an indirect route, an older build or a missing grant. Never send that list, its size or its existence to a phone.

Use at most four concurrent upstream reads, 32 owners per view and eight retained views per gateway. At capacity evict the earliest detached view. If all views are attached, return `ERR_OVERLOADED_BUSY` to the new reader without resetting a live subscription. Limit retained encoded state to 2 MiB per view including up to 128 replay records, 256 KiB and 90 seconds of history. Keep at most one event write in flight per view and reset on overflow. Coalesce invalidations before assigning sequence numbers. Reset for pruned, future, discontinuous or more expensive than snapshot replay. A current valid cursor needs only ACK. Recheck authority before reattachment, including during grace. Drop session authority on disconnect immediately. Only independently authorized read-only monitoring may survive. Stop any monitor requiring a live phone immediately. Fence the 90-second expiry by attachment generation and release all mobile-only resources on expiry, eviction, revocation or shutdown.

**Direct-leg resume.** The initial head read establishes a fresh random epoch for this device and page limit. Continuations report the same stream position and never advance the live head. A new head read replaces that view. Track invalidations between the read and SUB_OPEN and while detached. A reconnect may present the applied cursor before any new read. The one-shot owner leg provides no standing authorization, so revalidate remote contributors with a fresh authorized head read before reattachment. Suppress unchanged results on the phone link. Never reissue delegated reads during grace without an attached phone. If a contributor disappears, discard all replay history before publishing further rows, then publish its removal (CONNECT ≥6) or reset (§8.2.1). While the phone is detached, only record the departure. A cursor older than it expires. If the phone's own binding changes, reset. A refused or expired view cannot be revived by a late completion.

The comparison with T3 Code's `shell.ts`, `steadyShells.ts`, `ShellStream.ts` and mobile wakeups informs applied-sequence recovery, bounded replay and retained visible rows. Here the bounded merge lives at the gateway. Its epoch belongs to this view and never replaces an owner's own cursor.

**Localhost pages (CONNECT ≥8, verified phone ingress).** A loopback link in a thread names a port on the thread's owner. A phone has no Lane 4, so the TCP streams behind the page travel in unary Lane 2 calls to its gateway. This is the only exception to the Lane 4 rule in §8.8. The method is `connect.link` (mask 7, no route):

| Tag | Params | Result |
| --- | --- | --- |
| `open` | thread, `http` or `https`, loopback host, port 1024–65535, optional owner (absent: the gateway) | `{link: u32}` |
| `pull` | link | up to 64 stream changes and 128 KiB; waits up to 8 seconds for the first |
| `push` | link, up to 64 stream changes | empty |
| `close` | link | empty |

A stream change is `{stream: u32, data?: bstr 1–32768, end?, reset?, hold?}`. The phone numbers streams upward from 1, and the first change to a new number opens a TCP connection. `end` is a FIN in one direction, `reset` drops the stream, and `hold` asks the receiver to stop or resume sending on that stream alone. A phone keeps one `pull` waiting and one `push` in flight per link.

* *Authority.* `open` grants nothing by itself. The gateway declares and leases the port with the same checks that a desktop viewer gets on its selected transport: the thread names the port, and its owner has Allow port forwarding on. For another owner the gateway is the viewer, so that owner sees the gateway's lease. The phone also needs its pairing's send grant, and access 7 to a remote owner. All of this is checked again on every call. Losing any of it ends the link with a reason.
* *Lifetime.* A link belongs to one session and is never resumed. It ends on `close`, when the session ends, or after 45 seconds without a call. A phone may hold two.
* *Versions.* Desktop links never carry `connect.link`, whichever version they negotiate. A gateway on v8 opens pages from any owner that can forward a port to it. The gateway terminates phone calls locally. On a native owner leg it uses profile 11 controls and Lane 4 data, including through a relay. Only the standalone legacy transport uses service RPC envelopes.

**Live voice (CONNECT ≥15, verified phone ingress).** A phone holds a voice call with the gateway it is paired with. Audio never crosses PWF3: it travels between the phone and the realtime service over WebRTC. `connect.voice` (mask 3 except for the three v27 variants, Lane 2, gateway-terminated like `connect.link`) carries the rest.

| Tag | Params | Result |
|---|---|---|
| `status` | — | `ready`, `busy`, `old-codex` or `signed-out`, whether this pairing may act, and a sentence for the person |
| `start` | call ID, SDP offer, whether the person allows spoken approvals | Empty. The SDP answer arrives as an event |
| `pull` | call ID, connection number, last sequence number that the phone holds | Up to 64 events. The gateway holds an empty pull for 8 s |
| `push` | call ID, connection number and exactly one change: speaker, microphone, mute, screen, thread on screen, typed text, a dismissed question, or the switch for spoken approvals | Empty |
| `end` | call ID | Empty |
| `startPlayback` (v19) | Same fields as `start` | Empty. Opts this call into spoken hang-up |
| `startLaunch` (v27) | Same fields as `startPlayback`, requires 15 | Empty. Enables requests for launch permission |
| `listenLaunch` (v27) | Same fields as `listen`, requires 15 | Same events plus optional pending launch with tool use number, random request ID, computer and project |
| `decideLaunch` (v27) | Call ID, connection number, request ID and allow flag, requires 15 | Whether the answer matched a pending launch |
| `listen` (v19) | Same fields as `pull` | Same events plus `closing` with the request sequence and final summary |
| `resume` (v19) | Call ID, connection number, request sequence | Empty. Cancels that request only. Safe to repeat after a lost reply |
| `text` (v29) | Call ID, connection number, random message ID, plain text (1–8000 UTF-8 bytes), viewed owner/backend/thread (or empty list view) | `pending`, `accepted`, `uncertain` or `missing` |
| `textStatus` (v29) | Call ID, connection number, original message ID | Same states. Never appends, even for a missing ID |
| `openStatus` (v29) | Call ID, connection number, tool use number, exact owner/backend/thread target | Whether that exact open is still pending, visible and authorized now |

* *Events.* `answer`, `live`, `said`, `thinking`, `tool`, `threads`, `open`, `ask` and `ended`. They are numbered from one. A `pull` acknowledges every event up to its `after`, and an event that may have been delivered never changes. A phone that reconnects therefore misses none and applies none twice.
* *One call.* The gateway has one voice session, shared by its own windows, dictation and every phone. A call belongs to the phone's device key, not to a connection. The same key replaces its own call. A repeated `start` with the same ID starts nothing.
* *Order.* The phone counts its connections in a call from one. The gateway refuses a `pull` or `push` from a lower number than it has seen, because a broken connection can still deliver what it held.
* *Loss.* While no connection speaks for the phone, the call holds no rights. After 20 s without a phone it ends. The gateway stops the service session on every end, and repeats a stop that failed.
* *Rights.* A tool acts with the live pairing grant on the named computer. Another computer's rows are passed on only while that computer itself answers this phone's summary read. Approvals and to-do actions on another computer are the phone's own `connect.inbox` and `command.dispatch` calls, so that computer's checks apply unchanged.
* *Consent.* The voice cannot approve. It can only have one request read out. [Phone voice](../native-live-voice.md#phone-voice) gives the rules for the spoken yes.
* *Launch permission.* Only a verified phone using `startLaunch` may answer a Full Access request. A retry must retain the call’s capabilities. The phone applies its own tap, call or saved preference to each request. A matching `decideLaunch` consumes the request once. A denial, timeout after 30 seconds, lock, reconnect or end cancels it. Ordinary launches stay at Default Access. The gateway binds the selected mode to the existing one-use admission token. For Full Access the token is `full:` followed by a random UUID. The owner checks the requested access against that mode and redeems the complete token over the authenticated return path before any workspace effect. A modified token fails redemption. Previous owners refuse elevated starts.
* *Spoken hang-up.* Both peers must support `startPlayback`. A legacy `start` keeps manual hang-up. Only an explicit request in the person's finished speech can authorize `closing`. The request sequence names that `said` event. The phone checks playback of the matching response and sends `end` after the last audio or a 35-second deadline. An interruption cancels the pending request. During the final summary a broken control line stays down unless the person interrupts.
* *Versions.* Desktop links never carry `connect.voice`, whatever version they select. A phone on v15 that finds an older gateway says that PwrAgent on the computer needs an update.

CONNECT 29 text receipts are scoped to the authenticated phone and call, retain
128 message IDs without eviction, bind text plus submitted view by hash, and
serialize complete messages so numbered context parts cannot interleave.
Admission returns pending immediately. Provider failure after admission is
uncertain, including partial appends; duplicate submits only read the first
receipt. A full map or competing submission is refused before dispatch.
Every submit and check revalidates the live pairing and connection number.
Checks have no consent, navigation, model or persistence side effects.
A new call never replays text from a prior one. Typed text withdraws spoken
consent without answering its underlying Inbox request. Reconnect invalidates
the viewed context. A new phone checks an open's exact tool use and target
before navigating; older gateways offer a tappable thread instead.

**Image compatibility (CONNECT ≥9, verified phone ingress).** When the turn attachment path in §8.7 is unavailable, a phone sends images ahead of the message and names them in the turn. This is the image exception to Lane 5. `connect.image` (mask 7, routed like the CONNECT v7 calls) has two variants:

| Tag | Params | Result |
| --- | --- | --- |
| `check` | a thread, or a backend and optional model for a new one | `{refusal?: text}`, a sentence for the person |
| `put` | SHA-256 of the image, `image/png` or `image/jpeg`, length up to 5 MiB, offset, up to 60 KiB of bytes | `{complete: bool}` |

Offsets are multiples of 60 KiB, and only the last piece is shorter. `turn.start` then adds input field 23, `connectImages`: up to eight `{digest, mediaType}` rows in order. The command hash covers them, so a turn is bound to exact bytes. The text may be empty when images are present. `thread.history` accepts field 6, `images: true`, and then adds to a message the number of images it has. CONNECT v11 names them instead.

* *Repeats.* A piece is stored by content, so sending it again changes nothing, and the first piece reports an image that the owner already holds. The owner looks up the durable receipt before the images. A repeated `turn.start` returns its receipt after the images are gone, and a different payload under that ID is a conflict.
* *Authority.* The owner of the thread checks grant 7 on every call and again after each wait, and it checks the model when the turn arrives as well as on `check`. A phone can only name images that it sent. It never sends a path, a name or a URL.
* *Storage.* Pieces stay in the owner's memory: 40 MiB and 32 images per phone, 120 MiB in all, dropped after ten idle minutes. An accepted turn does not drop its images, because the phone may have been told that one is `complete` for another message. An owner that is full drops used images first, then the same phone's oldest, or answers busy. An authorized turn checks each digest, file signature and pixel count, then decodes the image and stores it like any other attachment.
* *Refusals.* A refusal of a turn for its images has a message and proves that the turn was not accepted. Any other failure is ambiguous, and the phone looks up the receipt.
* *Versions.* Links between computers offer v9. A caller never sends these fields on a lower version. The phone says which computer needs an update and still sends text there.

**Pictures in a transcript (CONNECT ≥13, verified phone ingress).** `thread.history` accepts field 9, `pictures: true`, in place of field 6. Each message with images then has field 6 as an array of up to 255 rows `{1: ref, 2?: width, 3?: height, 4?: source, 5?: alt}`. `ref` is 16 bytes that only its owner can make: a truncated SHA-256 over the thread, the message and the picture's address there. `source` is the absolute address of a picture that the message's own text embeds, so the phone can put it in that place. When an owner splits a long message into parts, its first part has the rows. Rows count toward the size of a page. A row whose `source` or `alt` would take a message's rows past 12 KiB goes without it. The variant `get` of `connect.image` reads one, with mask 3 and the routing of the other two:

| Tag | Params | Result |
| --- | --- | --- |
| `get` | the thread, the message ID, `ref`, `preview` or `full`, offset | `{digest, mediaType, length, data, reduced?: true}`, up to 60 KiB of bytes |

* *Authority.* Reading a picture takes what reading its message takes. The owner checks the thread and the grant on every call and again after it reads the file. A phone never sends a path, a name or a URL, and a `ref` from another thread or message finds nothing. The owner serves only what its own transcript shows, from the folders that its desktop window may read for that thread.
* *Consistency.* Every piece carries the digest and length of the whole file. The phone drops a picture whose pieces disagree. The owner keeps a file that is being read in memory, 64 MiB in all, for about a minute after its last piece.
* *Size.* A `preview` is scaled for an inline frame when that saves enough. `reduced` says so. Without it the preview is the original, and the phone does not read it twice.
* *Restart.* An owner that no longer knows a `ref` looks for it on the thread's newest page, then answers `ERR_RESOURCE_NOT_FOUND`.
* *Versions.* A caller never sends field 9 or `get` below v13. The phone asks a v9 to v12 owner for the count and shows that.

**Files that a reply links (CONNECT ≥28, verified phone ingress).** The variant `file` of `connect.image` opens a file that an assistant's reply links or cites, with mask 3 and the routing of `get`:

| Tag | Params | Result |
| --- | --- | --- |
| `file` | the thread, the link's path, offset | `{digest, length, data}`, up to 60 KiB of bytes |

* *Authority.* The path names a link, not a file to fetch. The owner opens it only after it finds the same link in an assistant's reply in that thread: in the live reply, the newest 10 turns, then up to 20 older pages of 50 turns. It reads its own copy of the replies, as Markdown, so a path in a person's message, in code or in plain text opens nothing. Otherwise it answers `ERR_RESOURCE_NOT_FOUND`. The owner checks the thread and the grant on every call and again after it reads the file.
* *Scope.* A linked file may be outside the thread's folders, as an agent's output often is. This needs no file pull grant, because the phone cannot choose a path. The host's own path rules still apply, before and after links on disk are resolved: PwrAgent's private files, devices and network shares that the operator has not approved stay closed.
* *Size.* A file has 1 byte to 32 MiB. Consistency and the owner's memory limit are those of pictures.
* *Versions.* A caller never sends `file` below v28. The gateway relays it only to the computers on its dashboard, not to one chosen in the computer browser.

**What a turn did (CONNECT ≥14, verified phone ingress).** `thread.history` accepts field 10, `activity: true`, with fields 7 and 9. It adds no operation.

* *Messages.* A message then has field 7, the time in milliseconds when it was sent or finished, and field 8, `{1: count, 2?: failed, 3?: start, 4?: end}`, for the steps between it and the message before it. A step is one tool call or one stretch of thinking. An unknown time is absent.
* *Newest page.* Field 6 is `{1?: since, 2?: steps, 3?: latest}`: when the running turn started, the count of the steps after the newest message, and up to 8 of the latest steps while the thread works. Rows are `{1: kind, 2: label, 3?: status, 4?: start, 5?: end, 6?: text}`, without text here. They use only the room that the messages leave.
* *Steps on demand.* Field 11, `steps: true`, with `beforeTurnId` set to a message ID, returns no turns and field 7, `{1: rows, 2?: omitted}`: the steps before that message, with up to 2,000 UTF-16 units of text each. The reply holds at most 200 rows and 48 KiB, and the newest rows win. The owner reads its provider again and checks access before and after. Its page cache holds counts and times, never a label, a path or output.
* *Text of a running turn.* The owner appends text to the thread feed as its provider writes it. An answer uses its message ID. Thinking uses role `tool` and origin `thinking`, in rows of up to 2,000 units, of which only the latest matters. The newest page contains all text sent up to its cursor, so a later append always continues it, also when a later message such as a steer follows that text. The page keeps the newest finished message of a turn that the provider's history does not list yet. A tool call that starts resets only the feeds that asked with field 10, once per 300 ms, and never a list or dashboard. An owner that did not see the start of a message sends nothing until its history has the message. A message over 16,000 units also waits for that.
* *Versions.* A caller never sends field 10 or 11 below v14, and the owner appends text only for a phone that asked with field 10.

**What a new thread runs with (CONNECT ≥10, verified phone ingress).** A phone can choose the model, reasoning effort, speed, access, workspace and environment of a thread it starts. It adds no operation.

* *Offer.* The PROJECT_DIRS scope takes `{1: roots, 2: true}`. The answer then adds field 5 to a project row, `local` or `worktree`: where a thread opens, absent where the project has no choice. Field 6 lists up to 16 of the project’s environments as `{id, name?}`, and field 7 names the one New Chat opens on there. Both are absent where the project has none, or where its folder did not answer within 1.5 seconds. Field 4 of a backend row lists up to 100 models with their efforts and speeds, how many more there are, the model and speed New Chat would open on, the access the provider has here, and the one New Chat would open on. One answer spends at most 96 KiB on models and 32 KiB on environments. Metadata counts toward the 256 KiB page, and an owner sets its bytes aside before it admits rows. Without field 2 the answer is the v5 one, byte for byte.
* *Request.* `thread.create` may name input fields 5 (`executionMode`), 6 (`serviceTier`), 7 (`reasoningEffort`), 8 (`fastMode`), 14 (`workMode`) and 22 (`codexEnvironmentRuntime`), which the operation already had. Field 22 holds only an environment ID and the execution target `local`. No ID means no environment, and no field means the one New Chat opens on. The commands always come from the owner’s own files. Any other field past 4 is refused. The command hash covers them all.
* *Admission.* The owner checks every value against its own catalog when the request arrives, and never against what it offered. It replaces nothing: a model, effort, speed, access level, environment or worktree that is gone refuses the start with a sentence for the person.
* *Access.* A phone that may start threads may start one with any access the provider has here, `full-access` included. A start that names none runs on `default`. The owner never raises it.
* *Setup.* The owner runs the environment’s setup in the thread’s workspace, as New Chat does. When it fails the thread still exists, and result field 7 says why. The phone then opens the thread and keeps the first message unsent.
* *Slow starts.* A start that names any of these settings is answered within 5 seconds, and one with a worktree or a setup to make as soon as the owner has claimed it. If the owner is still working, the receipt has the state `dispatching` and no result. The caller then asks `command.receipt` until the state is `completed` or the start is refused, and never dispatches again by itself. The owner keeps the outcome for a caller that has left. A progress answer can precede the durable claim while the owner checks launch settings. `ERR_RESOURCE_NOT_FOUND` means the owner has no live receipt. The outcome is unknown.
* *Retry.* A receipt answers a repeated request before admission, so an uncertain start that already ran returns its thread even if its model has gone since.
* *Memory.* The owner keeps the model, effort, speed, access and workspace of a start as New Chat’s last used for that provider, and the environment as the project’s.
* *Versions.* Links between computers offer v10. A caller never sends these fields on a lower version. The phone then starts threads on the computer’s defaults and says which computer needs an update.

**The action inbox (CONNECT ≥11, verified phone ingress).** `connect.inbox` lists pending work at one owner and shows an individual item. A phone merges the lists. The gateway checks each leg before choosing the answer protocol.

With CONNECT 17 and bit 14 on the required legs, use `command.dispatch` with tag `operator.respond`, target action `decide` and mask 15 for a phone or voice decision. Bind the device, owner, thread, request kind, request ID, creation time, item digest, choice and answers before sending. On an uncertain outcome look up the original identity with `command.receipt`. Verify the target and payload hash before accepting the result. Never resend an uncertain decision through the compatibility adapter. If the path lacks that revision, decide via the CONNECT 11 adapter from the outset.

| Tag | Mask | Params | Result |
| --- | --- | --- | --- |
| `list` | 3 | order, optional project keys, optional position {openedAtMs, key}, up to 50 | items, next position, total, revision, projects, `hidden`, `withheld` |
| `item` | 3 | item key | the item, a 32-byte digest and either `request` or `todo` |
| `decide` (compatibility) | 15 | request ID, item key, digest, choice, answers | `answered`, `replied` or `dismissed` |

* *Items.* An approval, an MCP approval, an MCP input form, a questionnaire, an asynchronous question, a request from a thread that another thread waits on (`dependency`) or an open to-do. A `dependency` has no choices: its answer is a reply in its thread, and the wait can belong to a computer that has not verified the phone. `openedAtMs` is when the owner recorded the item. It never follows the thread, and reopening a to-do keeps it. Equal times are ordered by owner, then key.
* *Paging.* A position is a time and a key, not an offset, so items that open or close between pages move no other item. A phone that merges owners shows nothing past the first unread position of any owner.
* *Projects.* An item names its project by the opaque key of the launch targets. `projects` gives each key its label, its repository identities and its count. Two computers' projects are one only when they share a repository identity. A shared folder name joins nothing.
* *Coverage.* `hidden` counts items on threads that this phone cannot open. `withheld` says that requests wait here and that this link may not answer them. Neither describes an item.
* *Decision.* The digest covers what the person read and what the owner would answer. The owner compares it again right before it answers and refuses a request that changed. It offers the choices that the thread's own card offers, and builds the response itself. A choice that was not offered is refused. A request too long to show in full offers no choice that allows it, and an MCP page that must be opened on the computer can only be declined.
* *Answers.* An allowing choice sends one answer per field that was shown. `values` holds the chosen options, or the typed text of a field without options. `text` is the person's own answer beside the options. Empty `values` without `text` clear the field. The owner keeps a form's default only for a field that the answers leave out. A phone does not keep a `secret` field's answer after its form closes.
* *One answer.* The first accepted answer closes a request. A repeated request ID returns the first outcome, and another payload under that ID is a conflict. An asynchronous question takes one reply, and stays listed as `answered` until its thread reads it. CONNECT 17 decisions use the owner’s durable command receipts. The compatibility adapter keeps its receipts in memory.
* *Authority.* On top of mask 15, a request on another computer needs that link's `pending_request_control`, as it does from a desktop. The owner checks it again right before it answers. A to-do keeps its own v7 commands and confirmations.
* *Versions.* An owner below v11 refuses the call with `ERR_SCOPE_DENIED`. The phone reads its Coverage version first, names the computer that needs an update and still offers its to-dos on v7.

**Taking back a dismissed to-do (CONNECT ≥16, verified phone ingress).** A phone can open a to-do again that it just dismissed. It adds no operation.

* *Request.* `todo.resolve` adds input field 3, `reopen: true`. `revision` is then the one in the receipt of the dismissal, not the one that the phone listed. The command hash covers both, and the call is routed like the CONNECT v7 actions.
* *Meaning.* The owner opens the card only while it is dismissed at exactly that revision. It refuses a card that is open, done or changed since with `ERR_CONFLICT`. The refusals of the desktop's Undo also apply: a pull request that merged or closed, and a newer card with the same key. The error detail is a sentence for the person.
* *Repeats.* A retry carries the same request ID and gets the first receipt, even if the card was dismissed again in between.
* *Versions.* Links between computers offer v16. A caller never sends the field on a lower version, and the phone then offers no Undo. A computer cannot send it for itself.

**Steps of a slow start (CONNECT ≥18, verified phone ingress).** A phone can show how far a thread start is. It adds no operation.

* *Request.* The `command.receipt` lookup for `thread.create` adds field 6, `stages: true`. It is no part of the command, so it changes neither the hash nor the request ID. `command.dispatch` never carries it.
* *Answer.* While the state is `dispatching`, the receipt adds field 14, `stages`: up to 3 records of `id` (`worktree`, `setup` or `provider`), `startedAtMs`, optional `endedAtMs` and optional `outcome` (`failed`, `cancelled` or `skipped`). Only steps that have begun are listed, in order. All times are the owner's, and `updatedAtMs` is then the time of the answer, so the phone can count without comparing clocks. No output of a setup is sent.
* *Refusals.* A receipt in any other state, one that answers a dispatch, and one that answers a lookup without field 6 must not carry field 14.
* *Versions.* Links between computers offer v18. A caller never sends field 6 on a lower version, on any leg, and the phone then shows only that the start is running.

**Dreaming and Factory (CONNECT ≥20, verified phone ingress).** The phone requests `collection.read` for THREAD_TODOS with scope `{kind:"feed",feedId:"connect-factory"}` and mask 3. The phone requires NAVIGATION ≥5 and THREAD_TODOS ≥1. Both legs must negotiate CONNECT ≥20. This is a separate projection from the ordinary `connect` feed. An earlier phone never requests it and an earlier computer keeps its existing to-dos.

The separate `connect-dreaming` selector uses the same mask, page budget and prerequisites on both links. It adds saved scan receipts, review-only guidance, pending adoption, measurements and schedules. Fields 11–14 are optional scope (project, profile, or profile with a target), visible actor label, still-open count and coverage status. Optional fields 15 and 16 identify a visible local fix thread and the matching visible scan scopes for an open review. Only the exact completed scan supplies a count. The owner checks visible actors, project and current card identity before counting. Withheld reviews make the result partial. Missing counts remain unknown. The owner reads persisted state without scanning or changing it. Unsupported selectors are unavailable and do not fall back to a broader query.

The owner joins open Dreaming cards, Factory notices and the 100 most recent workflow runs to its own visible threads. The page holds up to 100 rows within a 180 KiB row budget. Metadata field 1 counts matching rows before truncation. A row carries kind, title, optional opaque project key and label, update time, optional evidence or hold summary, optional to-do ID, state, up to eight step summaries and optional hold expiry. A repair names its target project. Sampled evidence can cover the owner's profile. The projection contains no action prompt, transcript or raw log. Review uses the full Inbox item. The existing command, grant, reviewed prompt, access, revision and durable receipt checks still apply. No Factory mutation or Dreaming run is available here.

**Factory board (CONNECT ≥26, verified phone ingress).** The separate `connect-factory-board` selector uses the same collection, mask, NAVIGATION requirement and page budget. Both links must negotiate CONNECT ≥26. Each row contains a kind, state and title. Optional fields 4–13 carry an opaque project key, project label, display summary, update and retry timestamps, age of the last successful check in milliseconds, a visible local thread key, an open to-do ID, up to eight step labels and an incomplete coverage flag. A missing or incomplete result cannot establish that the owner is idle. The phone and its voice session use the same read-only projection. A thread key or to-do ID confers no authority.

**Steering from a phone (CONNECT ≥12, verified phone ingress).** A reply can join the turn that is running. It adds no operation.

* *Offer.* `thread.history` accepts field 7, `working: true`. The page then has field 5, a boolean that says whether a turn is running. Sub-agents and background tasks that outlive a turn do not count, because no turn is left to join.
* *Request.* `turn.start` adds input field 25, `joinRunning: true` (formerly called `connectSteer`). The command hash covers it, and `queuePolicy` stays `queue`. The receipt, its lookup and its retention are those of any other `turn.start`.
* *Meaning.* The reply enters the thread's queue in order. At the head it joins the running turn, or starts one if none runs. It therefore needs no expected turn, and a turn that ends on the way cannot lose it. Where the provider cannot steer, or while the turn compacts, it waits like a queued reply.
* *Answer.* The owner waits up to 2 seconds for the running turn to take the reply. The receipt is then `dispatched` and names that turn. Otherwise it is `accepted` and names the queue entry.
* *Versions.* Links between computers offer v12 or later. A caller never sends either field on a lower version, and the phone then queues every reply.

### 11.4 Graph acceptance gate

Connect a phone client C to G1 with owners A and B. Add G2, a G1–G2 link and paths from G2 to both owners. Exercise direct and redundant routes in both preference orders. Keep B busy with unrelated turns, Git changes and PTY output. While C watches A's transcript, has an attached PTY and awaits an accepted mutation whose response is withheld, switch preference to the indirect path and disconnect G2. Repeat during replay, grant narrowing and reconnect.

- Trace IDs, path lengths, remaining budgets, effective grants, bytes by lane/owner and active subscription counts at both gateways and C before, during and after failure. Assert bounded forwarding, no loops, no duplicate owners or applied events and no stale-path delivery.
- Preserve caller identity and grants without amplification. Require deterministic snapshot/resume or explicit stream interruption, a recoverable receipt and **exactly one owner effect**. Verify no leaked bindings after detach or backgrounding and zero unrequested transcript, Git or PTY bytes from B at C.
- Through the gateway create a thread on A, attach a verified file, submit and recover a turn, answer an approval, inspect Git status and diff, test stale and valid squash preconditions, open/resize/detach/reattach a PTY and exercise queue, scheduling, todos, dependencies and previews. Use a contract client for screens still pending.

### 11.5 Release gates

**Evidence so far.** Two dated documents hold it. Neither closes a gate, freezes the wire or changes a default. The gates below are unchanged.

- The [Tier 2 verification record](../pwf3-tier2-verification.md) (2026-12-23) holds the commits, commands, results and limits. It stops at CONNECT v8.
- The [owner evidence map](../pwf3-tier2-owner-evidence.md) (2026-12-24, at `f130a3c729`) sorts 86 queries and 165 commands by whether a production owner or only a bound port was behind the test. In seven families (to-do, review, schedule, dependency, notification, queue and checkout) it runs one command each through the failure cases below and reads the result from the owner's own state.

**Changes since the map.** At `d80840ba56` (2026-12-25) the registry has 87 queries and 167 commands. It added `setup.proposals`, `setup.decide` (#5824) and `messaging.unbind` (#5735), and removed none. The desktop offer (§6.1) rose from THREADS_CORE v5, MESSAGING v2 and CONNECT v9 to v11, v3 and v10. CONNECT has since reached v11 (transcript pictures, §11.3.2). The dispatch tests read the live registry, so they include the three additions. The map does not. Later work, such as chunked `domain.read` replies (#5825) and pull request merge methods (#5831), has its own tests. The map records no real effect for any Git or forge write. The #5831 tests run the owner's merge rules against a stubbed forge, so they add none.

**Separate results.** Two signed commits from 2026-12-25 began on their own local branches from `d80840ba56`, and their tests ran separately. Both have since merged, the Git commit in #5851 and the to-do commit in #5853. The map, the counts above and the table below do not include either.

- **Git writes (`5c4d66085a`, 3 tests).** `git.switch` and `git.commitPush` ran against a real checkout and a local bare repository, direct and routed. Duplicate requests acted once. A push whose reply was lost was recovered from its receipt and not sent again. Changed input under a used request ID was refused, and access revoked before the effect left the repository unchanged. In a routed test, a push that the bare repository refused kept the local commit and recorded the refusal. The provider thread is a fake. The tests cover no other Git write, live forge, network remote or credentials, and no owner process that dies.
- **To-dos (`5846173d0b`, 15 tests).** `todo.plan` wrote real cards to isolated storage, direct and routed, with duplicates, conflicting reuse, revocation, the origin fence and refused input. The commit also changes owner code so that refused plans end as `failed`, not `uncertain`. A `todo.cards` read found the right environments for two cards on one thread. Later tests cover the two contracts below against the real service, direct and routed.

**Compact to-do contracts (settled 2026-12-25).** The wire encoding, operation IDs, negotiation and defaults did not change.

- **`todo.plan`** raises the thread's plan card. If the thread has an open plan card, `itemId` and `revision` must name it as the caller last read it, and the owner compares them again under its write lock. A mismatch writes nothing and ends as completed with outcome `failed`. If no plan card is open, the owner creates one and does not read `itemId` or `revision`, so a plan sent for a card that was just resolved creates a new card. `todo.change` with `raisePlan` carries no revision and still updates the open card.
- **`todo.environment`** answers for the thread: `available` if a handoff card raised by that thread, in its own project, would offer at least one environment, otherwise `none`. A thread the owner cannot place also gets `none`. The revision covers the environment IDs and the default one, so it moves when either changes. If the ID in `threadId` is a to-do card's, the owner answers for that card, as it did before.

| Area | Demonstrated | Still pending |
|---|---|---|
| Operations | Every registered query and command, direct and routed, with duplicate IDs, revocation, reconnect and receipt recovery. Owners are recording ports. Selected operations also run against real owner services, seven of them through the failure cases. | Owner-visible effects of every operation and optional field. The map has none for Git or forge writes. The failure cases outside the map's coverage. An owner process that dies between an effect and its receipt. |
| Mixed versions | v1.6.32 and v1.6.33 source codecs in both directions with generated values. Historical session offers are synthetic. | Historical executables and hosts |
| Legacy removal | Source, registry and decoded-frame checks that run in CI | Standalone listener removal in 1.7.0 |
| Graph gate (§11.4) | Four-node runs with isolated owner processes, including gateway loss and concurrent PTY and file load | Matched timings on the merged code. PTY and file latency parity is not established. |
| Clients | Swift and Python application vectors. The phone's TypeScript client over serialized sessions. | An installed app, a physical phone and a live Cloudflare route |
| CONNECT v9 (message images), v10 (new-thread settings), v13 (transcript pictures) and v14 (turn activity, §11.3.2) | Neither document covers them. Their own tests run the phone page over encrypted sessions, to the gateway and to one owner behind it. Images are refused with a v7 owner or a v8 gateway, and text still sends. With v9 on either, a thread starts on the owner's defaults. With v12 on either, a transcript counts its images. The provider, turn receipts and thread list are fakes. | A dated record. A real provider, a published build on either end, a physical phone and a live Cloudflare route. A Simulator test covers v9 and v10 over a local socket, but CI only bundles it. |
| CONNECT v11 (action inbox, §11.3.2) | Neither document covers it. Its own tests list, open and answer items over encrypted sessions, at the gateway and at one owner behind it, and refuse a v10 owner and a link without `pending_request_control`. The registry that takes the answers is a fake. | A dated record. A real provider, a published build on either end, a physical phone and a live Cloudflare route |
| CONNECT v15 (live voice, §11.3.2) | Neither document covers it. Its own tests run whole calls over encrypted sessions, with approvals at the gateway and at one owner behind it. The realtime service is a fake there |
| CONNECT v16 (taking back a dismissed to-do, §11.3.2) | Neither document covers it. Its own tests run the owner's to-do service and table over encrypted sessions, at the gateway and at one owner behind it, and refuse v15 on either. The thread list is a fake | A dated record. A published build on either end, a physical phone and a live Cloudflare route |
| CONNECT v18 (steps of a slow start, §11.3.2) | Neither document covers it. Its own tests run the shipped phone page and owner port over encrypted sessions, at the gateway and at one owner behind it, and against v17 behind the gateway. The provider and its setup are fakes | A dated record. A published build on either end, a physical phone and a live Cloudflare route |

**Tier 1 — before wire freeze and before default auto**

1. Before changing callers, instrument method selection **and actual serialization**. Record direct/routed, carrier, profiles, inner method, bytes, fallback reason and outcome without content. Capture the baseline. A handshake alone proves only link setup.
2. Drive production desktop sidebar → selected detail → queue, direct and via gateway. Demonstrate failure on the current envelope path, then require zero envelopes and parity with local fields, ordering, scope, pagination, permission and cancellation.
3. Generate the §6.3 registry and §10 fixtures, verify independent TypeScript, Swift and Python results, reject pre-freeze peers in both directions and pass §11.4 including disconnect recovery.

**Tier 2 — complete native cutover before default auto in 1.6.x**

- Migrate every caller and handler in §8, including all §8.9 dispositions. Compare the inventory mechanically with the source registries. Test each operation direct, routed, mixed-version both ways, revoked, stale-route and reconnect. Verify owner-visible effects, duplicate IDs, oversized items, interrupted commit and uncertain receipt recovery.
- Delete 100% of embedded legacy. A required build/boundary test MUST fail on `federation.envelope`, any legacy codec dependency, `backend.readThread` or other serialized legacy stream payload, serialized `blob_chunk` on Lane 5, the `legacy` capability flag or `FEDERATION_CAPABILITIES`, duplicate directory publication, `/v3/fed/lite` or a Lite-only method table. Check imports and generated registration plus decoded wire traces, including direct desktop links. Assert one directory path per peer and raw resource byte equality.
- Re-run the graph gate after cutover. Measure whole-operation bytes, active subscriptions, peak retained memory and latency for cold opens, long turns, reconnect and concurrent PTY/file load. Verify §4 bounds and no starvation. Only then may `protocol_mode = "auto"` become the default.

**1.7.0 — [PWR-767](https://linear.app/pwrdrvr/issue/PWR-767)** removes the standalone Federation v1/navigation v2 listener, old pairing aliases, codecs, capability lists, paging and proof engines, migration exchange, saved-state dependency and mode switch. Require zero unmapped operations and repeat graph and endpoint tests including headless Outpost and Cloudflare. Embedded removal is already mandatory in Tier 2.

**Tier 3 — additive work.** Deliver mobile screens incrementally against the complete shared contract. Compression, derivative refinements, richer progress and future carriers can evolve independently of cutover.
