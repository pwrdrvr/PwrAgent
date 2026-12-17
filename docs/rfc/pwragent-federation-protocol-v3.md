# PwrAgent Federation & Navigation Protocol v3 (`PWF3`) — Normative Specification

```text
Protocol:       PwrAgent Wire Federation v3 (PWF3)
Status:         Normative specification with the 1.6.x compatibility rules in §11
Target Release: Introduce PWF3 in PwrAgent 1.6.x (baseline: 1.6.22);
                remove legacy Federation v1 & Navigation v2 completely in PwrAgent 1.7.0
Baseline SHA:   889676ad885f8983354c40c80fa6392537532f87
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
10. [Canonical Wire Test Vectors](#10-canonical-wire-test-vectors)
11. [1.6.x → 1.7.0 Implementation Order of Operations & Legacy Removal](#11-16x--170-implementation-order-of-operations--legacy-removal)

---

## 1. Introduction, Goals & 5-Way Sibling Comparison

### 1.1 Background & Versioning (`v3`)

PwrAgent connects Electron desktop instances, headless Node Outposts, container sandboxes, and remote viewers across LAN, Tailscale, Cloudflare Tunnels (`cloudflared`), reverse proxies, and SSH tunnels. Its legacy stack consists of **Federation v1** (`FEDERATION_PROTOCOL_VERSION = 1`, JSON-over-WebSocket with `PWB1` Brotli and hand-rolled `Noise_IK`) carrying **Navigation Query v2** (`NAVIGATION_QUERY_PROTOCOL_VERSION = 2`, 7 divergent paging contracts, 3 overlapping delta/proof layers, and a 107-field `NavigationThreadSummary`).

As documented with line-level evidence in [`protocol-gaps-v1.md`](protocol-gaps-v1.md), that stack suffers from 12 P0 structural defects: single-stream HoL blocking, 77-string capability explosion (~2.2 KiB stamped onto remote objects), fragmented JSON byte budgeting across 91 call sites, `O(k²)` serialization hotspots, unpaged 5×-duplicated Git branch arrays causing `[navigation_item_too_large]` on 17+ repo threads, string-matched error codes across Electron IPC, uncanonicalized `JSON.stringify` signing/hashing, asymmetric Noise channel binding, 64 MiB synchronous Brotli amplification, and a write-only 64 MiB page pool cache.

To eliminate all ambiguity between legacy Federation v1 and Navigation v2, this specification defines **PwrAgent Federation & Navigation Protocol v3 (`PWF3`)**:
- **Introduced in PwrAgent `1.6.x`** alongside legacy v1/nav-v2 so the operator's fleet can upgrade and soak-test end-to-end.
- **Legacy v1 & nav-v2 completely removed in PwrAgent `1.7.0`**—no perpetual dual-protocol maintenance burden.

### 1.2 Design Goals

1. **Mandatory End-to-End Encryption Everywhere (Crypto-Agile, No `Noise_IK` Lock-In):** Every federated byte MUST be end-to-end authenticated and encrypted between peers—including across TLS-terminating intermediaries (`cloudflared`, Tailscale Funnel, nginx/Caddy reverse proxies, SSH `-W`, and untrusted LANs). `PWF3` uses a clean **1-RTT SIGMA-I inner E2EE session** (ephemeral X25519 + optional hybrid PQ `X25519MLKEM768` + encrypted mutual Ed25519 signatures over canonical transcripts + 64 KiB AES-256-GCM records) over WebSocket/tunnel carriers, and supports native **QUIC v1 + TLS 1.3 (`EXPORTER-pwragent-fed-v3`)** with `1× E2EE` and zero double encryption on direct UDP / zero-knowledge SNI relay paths.
2. **Zero Inter-Class Head-of-Line Blocking:** Separate Control, Interactive RPCs, Events, Realtime I/O (PTY/TCP), and Bulk Blobs into 5 isolated lanes with strict priority scheduling and bounded per-lane credits on WS/SSH, and 1:1 native QUIC streams on direct UDP.
3. **Single-Boundary Deterministic Framing & `O(k)` Budgets:** Universal 16-byte big-endian `PWF3` frame header + Deterministic CBOR (RFC 8949 §4.2) with integer map keys and optional per-frame ID interning tables. Wire bytes ARE the canonical SHA-256 revision input. Byte budgets are computed in `O(k)` exclusively inside `packages/federation`'s codec.
4. **Compact Orthogonal Negotiation & Narrowing-Only Grants:** Replace 77 strings with `core_features: u64`, `domain_profiles: Map<u16, u16>`, and `grant_scopes: u64`, negotiated once with symmetric intersection, client anti-escalation checks, and static per-RPC scope enforcement.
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
   - Reconnecting subscribers present a monotonic `resume_seq` and receive either `Unchanged`/`Resumable` + bounded replay or an explicit `BaselineReset` when exceeding the replay ceiling.
3. **Forward-Compatible Schema Decoding (`baseSchemas.ts` `ForwardCompatibleUnion`/`ForwardCompatibleArray`):** Unknown future enum tags or union members inside arrays degrade cleanly during decode (skipped or surfaced as `Unknown`) while malformed *known* variants fail closed immediately.
4. **One Transport Retry Supervisor, In-Place Renewal & 20 s Reverse-Proxy Heartbeat (`09_connection-runtime.md`, `socketHeartbeat.ts`):** A single per-peer supervisor owns reconnects with jittered exponential backoff; foreground/network events probe the healthy session before replacing it; credential renewal happens in-place without dropping open streams; Control lane emits a 20 s `PING`/`PONG` so Cloudflare/nginx/ALB proxies never time out idle sockets at 60 s.
5. **Narrowing-Only Scopes, Static Per-RPC Authorization & Fenced `linkOrigin` (`04_environment-auth.md`, `05_remote.md`):** Grants narrow only (never expand on split), every RPC statically declares its required `grant_scopes` bit, routes are untrusted hints (never fall back to loopback when a remote endpoint fails; never downgrade HTTPS→HTTP), and delegated remote threads carry immutable `link_origin` metadata fenced below full access.
6. **URL Fragment Pairing Secrets (`05_remote.md:51-53`):** Pairing links place one-time CPace secrets strictly in the URL `#code=` fragment (never query parameters) so secrets never leak to HTTP access logs, proxies, or browser history.

**What `PWF3` deliberately does NOT copy from `t3code`:** `t3code` relies on outer HTTPS + DPoP without inner E2EE (exposing plaintext to `cloudflared`/reverse proxies) and splits initial snapshots across separate HTTP GET endpoints with WebSocket fallbacks (maintaining dual HTTP+WS serialization & auth paths). `PWF3` keeps **one multiplexed, end-to-end encrypted wire protocol** across all carriers.

---

## 2. Conventions & Terminology

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174).

- **Owner:** The PwrAgent instance (Electron desktop or headless Node Outpost) that owns a thread, SQLite profile state, Git worktrees, and provider sessions.
- **Viewer:** A peer instance (desktop, remote viewer, or messaging bridge) reading projections from or issuing RPCs to an Owner.
- **Gateway / Relay:** An enrolled peer that forwards `PWF3` frames between two other peers when direct connectivity is unavailable. A Gateway MAY inspect outer routing headers (`target_peer_id`, `lane`, `stream_id`) for relay routing, OR operate as a zero-knowledge SNI/ciphertext passthrough; it MUST NEVER decrypt end-to-end peer-to-peer payloads when P2P E2EE is established.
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
- **Lite endpoint (PwrAgent Connect):** `GET /v3/fed/lite` is a separate thin-client upgrade. The gateway MUST verify Cloudflare Access before upgrading and use a separate device pin set. Lite exposes only local reads, invalidations and explicitly authorized replies. It MUST NOT relay, forward TCP, open shells, push files or inherit desktop peer trust.
- **Mandatory Subprotocol:** Client MUST send `Sec-WebSocket-Protocol: pwragent-fed.v3`. Server MUST echo `Sec-WebSocket-Protocol: pwragent-fed.v3` or reject with HTTP `426 Upgrade Required` / `400 Bad Request`.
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

Desktop and Outpost initiate with fresh X25519 and native ML-KEM-768 (FIPS 203) when available. An initiator without native support, including a WebCrypto Lite client, can omit `pq_ek`. In that case even a hybrid responder MUST use X25519 alone and omit `pq_ct`. When offered a key, the responder MUST encapsulate or abort. The initiator MUST reject a missing or invalid ciphertext and MUST NOT automatically retry classically. Experimental 1.6.26 responders reject hybrid offers. Upgrade responders before deploying hybrid initiators, or coordinate upgrades for bidirectional peers.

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
  - Default mode (`peer-key`): Server presents a throwaway self-signed TLS 1.3 leaf (`SNI = pwragent.invalid` for privacy). Both peers export 32 bytes from `TLS-Exporter("EXPORTER-pwragent-fed-v3", "", 32)` (RFC 5705 / RFC 8446 §7.5) and exchange Ed25519 signatures over `"PWF3-quic-auth-v3\0" || role || exporter_32 || SHA-256(ClientHello || ServerHello)` on Stream 0.
  - Optional enterprise dual-anchor mode (`tls-and-peer-key`): Validates BOTH a WebPKI/private-CA X.509 certificate (exact DNS SAN, wildcards off by default) AND the exporter-bound Ed25519 peer proof. Never allow opportunistic TLS-to-TOFU downgrade!
- **Stream Mapping:**
  - Bidirectional Stream `0`: Lane 1 (`Control`) + handshake.
  - Unidirectional Server Stream `3`: Lane 3 (`EventStream`).
  - Independent Client-Initiated Bidirectional Streams (`4, 8, 12, ...`): Lane 2 (`InteractiveRpc`), Lane 4 (`RealtimeIo`), Lane 5 (`BulkBlob`).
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
  - Bit 2 (`0x04`): `HAS_ROUTE_HOP` — payload begins with compact relay header `(target_peer_hash: 16 B, remaining_hops: u8)` for gateway-relayed frames.
  - Bits 3..7 (`0xF8`): MUST be `0` in v3; decoders MUST reject non-zero reserved bits.
- **`FrameType` (1 B):** Scoped per `Lane` (see §4.2).
- **`StreamId` (4 B):** `0` for connection-level Control (`Lane 1`) and connection-level Events (`Lane 3`). Odd client-initiated / even server-initiated `1..0x7FFFFFFF` for multiplexed streams on Lanes 2, 4, and 5.
- **`PayloadLen` (4 B):** Exact payload byte length. **MUST be validated against the lane's `max_payload_len` BEFORE allocating any receive buffer.**

### 4.2 Five Isolated Lanes & Strict Per-Lane Ceilings

| Lane | ID | Encoding | `max_payload_len` (Wire & Decoded) | Priority | Frame Types (`FrameType: u8`) |
|---|---:|---|---:|---:|---|
| **`Control`** | `0x01` | Det. CBOR | **64 KiB** (`65,536` B; `4 KiB` pre-auth) | 1 (Highest, preemptive) | `0x01 HELLO`, `0x02 HELLO_ACK`, `0x03 PING`, `0x04 PONG`, `0x05 ERROR`, `0x06 WINDOW_UPDATE`, `0x07 KEY_UPDATE`, `0x08 PEER_DIR_DELTA`, `0x09 CLOSE`, `0x0A GRANT_RENEW` |
| **`InteractiveRpc`** | `0x02` | Det. CBOR | **256 KiB** (`262,144` B) | 2 (Interactive) | `0x01 RPC_REQ`, `0x02 RPC_OK`, `0x03 RPC_ERR`, `0x04 RPC_CANCEL`, `0x05 RPC_STREAM_ITEM` |
| **`EventStream`** | `0x03` | Det. CBOR | **64 KiB** (`65,536` B) | 3 (Live updates) | `0x01 EVENT_BATCH`, `0x02 SUB_OPEN`, `0x03 SUB_ACK`, `0x04 SUB_CLOSE`, `0x05 SUB_RESET` |
| **`RealtimeIo`** | `0x04` | **Raw binary** | **64 KiB** (`65,536` B) | 2 (Latency-sensitive, bounded quota) | `0x01 PTY_DATA`, `0x02 PTY_RESIZE`, `0x03 TCP_OPEN`, `0x04 TCP_DATA`, `0x05 TCP_CLOSE`, `0x06 PTY_RESET` |
| **`BulkBlob`** | `0x05` | **Raw binary** | **256 KiB** (`262,144` B) | 4 (Background) | `0x01 BLOB_OPEN`, `0x02 BLOB_CHUNK` (`u64_be(offset) \|\| bytes`), `0x03 BLOB_ACK`, `0x04 STREAM_BARRIER`, `0x05 BLOB_ABORT` |

**Payload accounting (P0-9).** After authentication the table limits apply to `PayloadLen` and to the decoded payload, including any routing prefix. The fixed 16-byte header is additional and counts toward flow-control credit. Before authentication the 4 KiB limit includes the header. Large responses MUST stream within these limits. In 1.6.x `backend.readThread` uses Lane 2 `RPC_STREAM_ITEM`. Lane 5 carries binary blob chunks with an eight-byte offset and commits staged data at `STREAM_BARRIER`.

### 4.3 Bounded Credit Flow Control, Priority Scheduling & Heartbeat

1. **No Unbounded Queues (Fixing P0-1):** On Carrier A (WebSocket / SSH), every lane has a bounded outbound queue and an explicit per-stream + per-lane byte credit window (`initial_stream_window = 512 KiB`, `initial_conn_window = 4 MiB`), replenished by `0x06 WINDOW_UPDATE { lane, stream_id, delta_bytes }`.
2. **Control priority and deficit round-robin.** At each frame boundary the writer MUST service queued Control first. The 1.6.x mux visits InteractiveRpc, RealtimeIo, EventStream and BulkBlob in that order with respective byte quanta of 64, 64, 32 and 16 KiB. Credit-blocked streams yield to eligible streams. Deficits accumulate so even a full blob frame can make progress under load. A quantum is a scheduling weight, not a chunk size.
3. **Inbound backpressure.** The receiver MUST pause socket reads at 2 MiB of pending work and resume only below 512 KiB. Charge the larger of encoded frame size and decoded payload size until the handler completes. Return credit with `WINDOW_UPDATE` on completion.
4. **Heartbeat.** Both endpoints send Control `PING` every 20 seconds on established links, including busy links. The receiver MUST echo the monotonic timestamp in `PONG`. An unanswered ping at the next tick closes the session.
5. **Relative Hop Deadlines & End-to-End Cancellation (Fixing P1-3):** `RPC_REQ` carries `remaining_budget_ms: u32` (NEVER sender wall-clock epoch `deadlineAt`!). Each forwarding hop decrements elapsed monotonic milliseconds and rejects if `<= 0`. When a caller aborts an `AbortSignal`, the client MUST transmit `0x04 RPC_CANCEL { 1: reason_code }` on `StreamId` (or QUIC `STOP_SENDING`), forwarded end-to-end to cancel remote SQLite/Git work immediately.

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
| `InteractiveRpc 0x01 RPC_REQ` | `{ 1: method (tstr), 2: remaining_budget_ms (u32), 3: params (DetCBOR), 4?: idempotency_key (tstr) }` |
| `InteractiveRpc 0x02 RPC_OK` | `{ 1: result (DetCBOR) }` (for `collection.read`, `CollectionResponse` keys `1..9` in §8.2) |
| `InteractiveRpc 0x04 RPC_CANCEL` | `{ 1: reason_code (u16) }` |
| `InteractiveRpc 0x05 RPC_STREAM_ITEM` | `{ 1: seq (u32), 2: item (DetCBOR) }` |
| `EventStream 0x01 EVENT_BATCH` | `{ 1: sub_id (u32), 2: base_seq (u64), 3: new_seq (u64), 4: events (DetCBOR[]), 5?: string_table (tstr[]) }` |
| `EventStream 0x02 SUB_OPEN` | `{ 1: sub_id (u32), 2: collection_id (u16), 3: scope_params (DetCBOR), 4?: resume_seq (u64) }` |
| `EventStream 0x03 SUB_ACK` | `{ 1: sub_id (u32), 2: current_seq (u64) }` |
| `EventStream 0x04 SUB_CLOSE` | `{ 1: sub_id (u32), 2?: reason_code (u16) }` |
| `EventStream 0x05 SUB_RESET` | `{ 1: sub_id (u32), 2: current_seq (u64), 3: reason_code (u16) }` |

Lite uses Lane 2 profile `2` version 1 for `thread.readPage` (transport mask 2, Lite owner mask 3), `thread.reply` and `thread.receipt` (both require mask 7 and local reply support). The latter two MUST use the same durable caller identity across upgrades. Connect retains the original `phone:device-<key>` storage namespace independently of the Lite route so retries recover the original receipt. A grant renewal may retain or clear any granted bits, never restore them. Return credit per terminal RPC stream. On the persistent invalidation stream, aggregate consumed frame bytes up to a 32 KiB threshold before returning credit.

---

## 5. Pairing, Enrollment & Peer Trust Hygiene

Modeled on **Dormer's `pair.rs` / `nearby-pair-and-lock-audit.md` (PWR-544)** and **`t3code`'s `04_environment-auth.md` / `05_remote.md`**, `PWF3` collapses all 3 legacy HTTP pairing prefixes onto **one canonical endpoint family** (`/v3/fed/pair/*`) and supports two complementary zero-trust pairing flows:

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

### 5.3a Mode 3 — QR-pinned in-band approval on Lite

Reserve `pair-` and `device-` for Lite enrollment and approved devices. The QR pins the host key and supplies a five-minute nonce. After verifying the signed ClientFinish for `pair-<nonce>`, the responder calls `observePairing` and ends the handshake without granting a session. Only the first candidate for a live nonce is eligible. Compare the first eight uppercase hexadecimal characters of SHA-256 over the UTF-8 string `PwrAgent pairing v3/<nonce>/<key>`, where key is the unpadded base64url device Ed25519 public key. Explicit approval consumes the nonce and pins the device. A fresh handshake as `device-<key>` is required.

### 5.4 Mandatory Credential & Authorization Hygiene (Dormer PWR-544 + `t3code`)
1. **OS Credential Store Protection:** Stable `Ed25519` private keys MUST be stored in macOS Keychain, Windows DPAPI/CNG, or Linux Secret Service where available. If headless/container environments fall back to file storage, enforce `0700` dir / `0600` file, verify owner/mode on every load, and surface an explicit degraded-storage indicator. The 1.6.x `Pwf3IdentityKeyStore` requires an available, encrypted backend. Desktop uses Electron `safeStorage`. Headless Outposts may use `file-key`. An unavailable or plaintext backend MUST NOT enable the carrier.
2. **Explicit Unattended-Access Labeling & Least Privilege:** Pairing UI MUST state explicitly what durable authority is being granted (Read-Only Viewer, Interactive Operator, Full Outpost/Admin) and default to the narrowest requested scope.
3. **Immediate Teardown on Revocation:** Revoking a peer in the Paired Devices UI MUST atomically (a) delete/tombstone the peer pin, (b) immediately terminate all active `PWF3` sessions and relayed routes for that peer with `0x0203 ERR_PEER_REVOKED`, and (c) cancel all in-flight RPCs/PTYs/forwards belonging to that peer.
4. **Per-Source + Global Rate Limiting:** Pairing HTTP routes MUST enforce BOTH per-source token buckets (e.g., 5 attempts / 60 s per source IP/subnet) AND a global ceiling (e.g., 20 attempts / 60 s, max 4 pending SAS prompts), preventing LAN DoS starvation.
5. **Anti-CSRF / Anti-DNS-Rebinding:** Pairing endpoints MUST reject requests carrying a browser `Origin` header, validate `Host`, and refuse forwarded-IP headers unless explicitly behind a configured tunnel.

---

## 6. Session Handshake, Capability Negotiation & Authorization

### 6.1 Orthogonal 3-Part Negotiation (Replacing 77 Capability Strings)

`PWF3` replaces the 77-entry `FEDERATION_CAPABILITIES` string array and 3 ad-hoc top-level version fields with three compact, orthogonal structures negotiated **once** during session establishment (and NEVER stamped onto navigation rows or thread details):

1. **`core_features: u64` (Wire Transport & Framing Bitmask):**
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
   | `8..63` | Reserved | MUST be `0` in v3.0; unknown bits MUST be ignored during intersection (`offered & supported`) |

2. **`domain_profiles: Map<u16, u16>` (Compact Feature-Group Version Table):**
   Collapses all 77 legacy granular strings into **12 versioned domain profiles** (~36 bytes total in CBOR vs. 1,843 bytes in v1 JSON!):
   | Profile ID | Domain | v1 Equivalent Replaced |
   |---:|---|---|
   | `0x0001` | `NAVIGATION` | `navigation_query_v2`, `navigation_selected_detail`, `navigation_queue_projection`, etc. |
   | `0x0002` | `THREADS_CORE` | `threads_read`, `threads_turn_start`, `threads_interrupt`, `threads_fork`, `threads_rewind`, etc. |
   | `0x0003` | `THREAD_TODOS` | Collapses all **9** `thread_todo_*` strings into 1 integer version! |
   | `0x0004` | `THREAD_DEPENDENCIES` | Collapses all **5** `thread_dependency_*` strings into 1 integer version! |
   | `0x0005` | `WORKSPACE_GIT` | Linked repo summaries, paged branches/commits, worktree operations |
   | `0x0006` | `SCHEDULED_ACTIONS` | Scheduled thread actions & wake projections |
   | `0x0007` | `MESSAGING` | Messaging bindings, browsing, attachments |
   | `0x0008` | `FACTORY` | Collapses `factory_federation_*` & lease/DAG operations |
   | `0x0009` | `RESEARCH` | Native Research run coordination |
   | `0x000A` | `REALTIME_PTY` | Lane 4 raw binary PTY sessions |
   | `0x000B` | `REALTIME_TCP` | Lane 4 raw binary service forwarding (replaces `service_forward_v1`/`v2`) |
   | `0x000C` | `RESOURCE_CHECKOUTS` | `resourceCheckoutProtocol: 2` |

3. **`grant_scopes: u64` (Narrowing-Only Authorization Bitmask — Dormer + `t3code` Model):**
   | Bit | Scope | Authorized Operations |
   |---:|---|---|
   | `0` | `SCOPE_NAV_READ` | Browse threads, projects, selected detail headers, collections, search |
   | `1` | `SCOPE_TRANSCRIPT_READ` | Read thread transcripts, diffs, logs, attachments |
   | `2` | `SCOPE_THREAD_OPERATE` | Send turns, reply, approve/decline requests, interrupt, fork, rewind |
   | `3` | `SCOPE_THREAD_MANAGE` | Create/archive/delete/rename threads, todos, dependencies, scheduled actions |
   | `4` | `SCOPE_GIT_READ` | Read workspace Git summaries, branches, commits, diffs |
   | `5` | `SCOPE_GIT_WRITE` | Checkout, create worktrees, commit, push, PR actions |
   | `6` | `SCOPE_PTY_OPERATE` | Open/write/resize remote PTY sessions (Lane 4) |
   | `7` | `SCOPE_TCP_FORWARD` | Open remote TCP service forwards (Lane 4) |
   | `8` | `SCOPE_BLOB_READ` | Pull files & media blobs (Lane 5) |
   | `9` | `SCOPE_BLOB_WRITE` | Push files & media blobs (Lane 5) |
   | `10` | `SCOPE_FACTORY_OPERATE` | Claim/lease/drive Factory runs & research runs |
   | `11` | `SCOPE_MESSAGING_MANAGE` | Read/mutate messaging bindings & channel deliveries |
   | `12` | `SCOPE_PEER_ADMIN` | Pair/revoke peers, relay administration, update host |
   | `13..63` | Reserved | MUST be `0` |

**1.6.x production offer.** The tables define the registry. The desktop host offers `0xa8` (`CORE_PEER_DIR_DELTA`, `CORE_RPC_CANCEL` and `CORE_STREAM_RELAY`) and version 1 of profiles 1 through 6 except for profile 2 (THREADS_CORE), which offers version 2. Its scope ceiling includes navigation read, transcript read, Git read, PTY, TCP and blob write. A ceiling is an upper bound. The effective grant can be narrower. In particular, support for a codec or a compatibility RPC does not advertise its corresponding optional feature.

### 6.1.1 THREADS_CORE v2 — agent thread inbox

**Route admission.** Profile key `0x0002` offers version 2 (DetCBOR singleton profile map `a1 02 02`). Apply §6.2 independently on every hop. The selected version MUST be ≥2 and the live grant MUST include `SCOPE_BLOB_WRITE` (bit 9, mask `0x0200`) for both file data and the subsequent references. The owner must advertise `turn_input_blobs` and each receiving router requires that capability from its incoming peer. Normal origin, relay, target and turn authorization still apply. Recheck the current grant after renewal. Peer directory advertisements cannot substitute for session negotiation.

For B → A → C → D, B can preflight B → A only. A and C must check their incoming and outgoing sessions and D must check its incoming session. If A → C selects v1 or loses blob write, A refuses the transfer or reference. Never send the prompt without its files or fall back to a legacy transport. A v1 selection still permits ordinary v1 composer blobs. The separate `/v3/fed/lite` offer remains at profile 2 version 1 without blob write.

**Data and references.** Use existing Lane 5 (§4.2) and the existing turn-bearing request. There is no new RPC, CBOR key, blob purpose or destination path. The sender authorizes absolute workspace source paths locally. It sends one file per transfer with a fresh `thread-file:`-prefixed ID (desktop appends a UUID). The prefix selects the inbox. Omit `purpose` and never use `file_push`. The owner chooses the destination, so `allow_file_push = false` does not disable inbox delivery.

Each logical chunk is a separate BulkBlob stream carrying exactly `ASCII("PWRBLOB1") || u32_be(header_bytes) || header || data`. The UTF-8 JSON header is `{"kind":"envelope","envelope":{…}}` with normal routing fields and the following fields inside `envelope`. Relays preserve source and transfer identity and update hop count. The binary tail is excluded from JSON.

| Field | JSON type and constraint |
|---|---|
| `kind`, `inputType` | Strings `blob_chunk`, `localFile` |
| `transferId`, `name` | Nonempty strings, at most 120 and 200 UTF-16 code units respectively. Sanitize the name as a basename. |
| `mimeType` | Optional string. Desktop sends `application/vnd.pwragent.thread-file`. |
| `totalSize`, `chunkCount`, `chunkIndex` | Integers in bytes, chunks and zero-based index. For size S, count is max(1, ceil(S / 524288)). Each tail is 524288 bytes except the last, which carries the remainder including zero for an empty file. |
| `sha256` | 64 lowercase hex characters over the entire original file |

`0x01 BLOB_OPEN` carries `u64_be(encoded_length) || u64_be(0) || SHA256(encoded_chunk)[32]`. Each `0x02 BLOB_CHUNK` carries `u64_be(offset) || bytes`. Wait for `0x03 BLOB_ACK` with the next byte offset (u64 big-endian) after open, each frame and the empty `0x04 STREAM_BARRIER`. A relay waits for downstream commit before acknowledging the barrier. The final logical chunk's barrier requires whole-file size and digest verification and successful owner publication.

Only then send the ordinary request with `params.input` containing a text prompt and ordered `{"type":"federationBlob","transferId":"thread-file:…"}` entries. Lane 2 `federation.envelope` uses its existing RPC arguments map `{1: fragment_index (uint, from zero), 2: bytes (bstr), 3: final (bool)}` over the UTF-8 JSON socket message. The owner replaces references with a manifest appended to the first text item, one JSON record per file with owner-local `path` (string), `bytes` (integer) and `sha256` (hex string).

**Bounds and retries.** Allow 1–8 files totaling ≤128 MiB per attachment batch. Desktop accepts eight incomplete transfers per source, 256 MiB of buffered logical chunks per receiver and eight simultaneous incoming Lane 5 streams per session. Incomplete transfers time out after 30 seconds without progress. The owner keys receipts by authenticated origin and transfer ID. Identical duplicate chunks wait for any pending publication and never republish a completed file. Reject conflicting metadata or bytes. Discard unfinished conflicting transfers, preserving publication in progress or already completed.

A completed receipt resolves for ten minutes from publication, independently of the connection, while the owner process retains it. An immediate idle-steer fallback may reuse it. Missing, expired or foreign references fail without waiting. After expiry or owner restart, retransmit the batch with fresh transfer IDs before retrying the same logical request. For accepted steering retries compare the original prompt and ordered verified names, lengths and digests independently of temporary paths.

Desktop reserves up to 1 GiB and 1,024 directories per profile across local and remote inbox deliveries. Reserve before writing, including pending writes. Use private directories under `state/thread-inbox` and exclusive file creation. Refuse over-budget admission without evicting queued files. A local handoff releases its reservation if it fails before delivery. The hourly sweep protects prompts in the local queue and in every profile owner’s durable restart and project-hold queues. It refreshes referenced directories, removes empty directories after an hour and expires unclaimed directories after seven days. This file lifetime does not extend the wire receipt.

**Failure mapping.** Local preflight fails before upload on an unsupported first hop. A router refusal uses the existing inner `capability_denied` error. A rejected Lane 5 stage signals `0x05 BLOB_ABORT` without a typed payload. Neither is a new §7.1 wire code. Native profile and scope errors remain `0x0303 ERR_PROFILE_UNSUPPORTED` and `0x0202 ERR_SCOPE_DENIED`. Never acknowledge successful publication on an integrity or storage failure.

**Encoding vector.** For the single byte `61` (hex), use the following exact 325-byte header without a newline.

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
- **Static Per-RPC Scope Table (`t3code` `RpcAuthorization.ts` Pattern):** Every `PWF3` RPC method MUST statically declare its required `grant_scopes` bit(s) and `domain_profile` minimum version in a single compile-time exhaustive map. The router checks `(session.effective_scopes & method.required_scopes) === method.required_scopes` on **every** incoming `RPC_REQ`—a connected session NEVER grants implicit authority.
- **In-Place Scope Narrowing / Renewal (`0x0A GRANT_RENEW`):** Policy updates or narrower scope refreshes apply in-place on the live session without tearing down healthy streams (`t3code` `09_connection-runtime.md` pattern); revoking a scope cancels only streams requiring that scope. After client authentication the responder intersects selected scopes with the current pin. If that narrows the selection it MUST send `GRANT_RENEW`. Each reconnect repeats negotiation under current policy, including after migration.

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
| **0x04xx Collection & Domain** | `0x0401` | `ERR_CURSOR_EXPIRED` | `true` | Opaque cursor expired or revision evicted — caller MUST re-query from page 1 |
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
   Contains ONLY index-list fields (`thread_id`, `parent_thread_id?`, `root_thread_id`, `title`, `status_flags: u32`, `provider_kind: u8`, `attention_rank: u64`, `updated_at_ms: u64`, `primary_repo_key?`, `linked_repo_count: u16`, `unread_count: u16`, `pending_request_count: u16`, `pr_badge?`, `queue_depth: u16`, `link_origin_id?`, `row_rev: bstr[16]`, `backend_id: tstr`). Desktop and Lite both send field 17 verbatim from the thread source (for example `acp:antigravity`). Field 6 groups providers as Codex (1), Claude (2) or ACP (3). Use field 17 with the thread ID for exact lookup. Desktop computes field 16 over the row including field 17 and excluding field 16.
   - **Prohibited in `ThreadIndexRow`:** Peer capability arrays, viewer-local UI state (collapse maps, local drafts), full `workspaceDirectories`, branch arrays, recent commits, audit logs, sub-agent transcripts, or full PR payloads.
   - **Result:** 100 sidebar rows occupy **~20–28 KiB** in CBOR (vs. 180–252+ KiB in legacy JSON), leaving > 8× headroom inside the 256 KiB frame cap!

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
   **Budget Math:** Even with **100 linked repositories**, 100 `WorkspaceGitSummary` records serialize to **~14–18 KiB** in CBOR (a **170× reduction** from ~3.0 MiB in v1!), permanently eliminating `[navigation_item_too_large]` on multi-repo threads!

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
    5?: anchor_id: tstr,             // Optional item ID to center/include
    6?: known_rev: bstr[32],         // Full-collection revision for instant Unchanged
    7?: known_baseline: {            // Optional single-mechanism delta baseline
          1: baseline_token: bstr[16],
          2: range_rev: bstr[32]
        },
    8?: resume_seq: u64              // Monotonic event sequence (t3code ShellStream pattern)
  }
  ```
- **Response (`CollectionResponse` — 4 Mutually Exclusive Variants, 1-indexed DetCBOR keys `1..9`):**
  1. **`1 = Unchanged`**: `{ 1: 1, 2: collection_rev (bstr[32]), 3: resume_seq (u64) }` (~46 B total!) — entire collection matches `known_rev`.
  2. **`2 = RangeUnchanged`**: `{ 1: 2, 2: collection_rev (bstr[32]), 3: resume_seq (u64), 4: range_rev (bstr[32]), 7?: next_cursor (bstr <= 64 B) }` (~90 B total!) — requested page window matches `known_baseline.range_rev`.
  3. **`3 = Page`**: `{ 1: 3, 2: collection_rev (bstr[32]), 3: resume_seq (u64), 4: range_rev (bstr[32]), 5: baseline_token (bstr[16]), 6: items (Item[]), 7?: next_cursor (bstr <= 64 B), 8?: total_hint (u32), 9?: string_table (tstr[]) }` — full page encoded in a single `O(k)` pass.
  4. **`4 = Delta`**: `{ 1: 4, 2: collection_rev (bstr[32]), 3: resume_seq (u64), 4: range_rev (bstr[32]), 5: baseline_token (bstr[16]), 6: ops (DeltaOp[]), 7?: next_cursor (bstr <= 64 B), 8?: total_hint (u32), 9?: string_table (tstr[]) }` — unified delta ops shared identically across Federation AND local Electron IPC:
     - `Keep(prior_idx: u16)` (supports duplicate rows via multi-index hash buckets `Map<Hash, number[]>`, fixing P1-8!)
     - `Insert(item: Item)`
     - Strict validator enforces `0 <= prior_idx < prior.length` and rejects invalid references fail-closed in one shared `applyCollectionDelta()` function in `packages/federation`.

### 8.3 Single-Boundary `O(k)` Byte Budget Invariant (Fixing P0-3 & P0-10 Bailouts)

1. **Reserved Header Headroom:** `Pwf3Codec.encodeCollectionPage()` reserves `4,096 B` (`4 KiB`) out of the `256 KiB` Lane 2 frame ceiling for outer frame header, `baseline_token`, `next_cursor`, `collection_rev`, and `string_table` metadata. Adding delta metadata can **NEVER** push a near-budget page over the ceiling or cause a baseline bailout!
2. **Single-Pass `O(k)` Admission:** Each item is encoded once to Deterministic CBOR (`item_bytes`). `Pwf3Codec` accumulates `running_bytes += item_bytes.length` until `running_bytes > available_budget` (always admitting ≥ 1 item unless a single indivisible item exceeds `252 KiB`, in which case it emits `0x0402 ERR_ITEM_TOO_LARGE`). Zero `JSON.stringify` loops, zero `O(k²)` rescanning, zero multi-RTT halving loops!
3. **Viewer Metadata Strictly Local:** Remote peer metadata (labels, connection health, collapse states, local drafts) lives in viewer-side stores indexed by `(peer_id, thread_id)` and is NEVER mutated onto received wire payloads.
4. **Clean Pool Separation (Fixing P0-11):** Replace `NavigationQueryPool`'s write-only 64 MiB `query.pages` map with:
   - A stateless **Single-Flight Coalescer & FIFO Concurrency Gate** (no dead retained pages, no thundering-herd `wake()`), PLUS
   - An explicit, bounded **LRU Baseline Cache** (byte-capped at `16 MiB` globally across ALL queries, evicting oldest entries even for mounted queries!) that actually serves cache hits and delta baselines, committing `(state, range_rev, resume_seq)` atomically only after apply completes (`t3code` `09_connection-runtime.md` invariant).

**1.6.x collection backing.** The owner query pool MUST share a 64 MiB projection budget across viewers and scopes. Reserve six active slots of at most 8 MiB each and a process-wide retained LRU of at most 16 MiB and 256 entries. Evict the least recently used projections to satisfy both bounds. Viewer keys MUST NOT retain evicted backing or expose another viewer’s snapshot. This accounting is separate from the 16 MiB baseline cache above.

`LiveCollections.forRead` projects the authorized inventory for the requested collection and scope. Unchanged revisions reuse their sequence. A stale continuation returns `ERR_CURSOR_EXPIRED`. Closing a session during a read completes pending requests with `ERR_PEER_DISCONNECTED`. Both are retryable. The federation window uses `pwf3:collection.read` and receives `Pwf3IpcResult<T>`. Remote reads require a direct navigation session. A connected target without one returns `ERR_UPGRADE_REQUIRED`, an offline target `ERR_PEER_OFFLINE`.

### 8.4 Incremental Peer Directory Sync (`PEER_DIR_DELTA`, Fixing P1-1)

Instead of `O(P²)`/`O(P³)` full peer-directory replacement broadcasts on every connect/disconnect:
- Gateways maintain a monotonic `(directory_epoch: u64, seq: u64)` log.
- Peer joins, leaves, or profile updates emit coalesced (100 ms debounce) `Control 0x08 PEER_DIR_DELTA { epoch, base_seq, new_seq, upserts: PeerSummary[], removes: PeerId[] }` (`O(P)` work per event!).
- `PeerSummary` carries compact `(peer_id, display_name, core_features: u64, domain_profiles, status_flags: u16)` (~90 B/peer vs. ~2.5 KiB/peer in v1!).
- Clients detecting a `base_seq` or `epoch` gap fall back cleanly to `CollectionRead(CollectionId.PEER_DIRECTORY)`.
- In 1.6.x the desktop compatibility projection publishes identity, display name and connection status. It supplies zero core features and an empty profile map for legacy directory summaries. Consumers MUST use the negotiated session for capability checks.

---

## 9. Security, Privacy & Operational Considerations

1. **Zero Plaintext Leakage to Cloudflared / Proxies / Relays:** Under Carrier A (SIGMA-I), Cloudflare Tunnel edge nodes and reverse proxies observe only TLS-terminated opaque binary WebSocket frames containing fixed-size AEAD records. Both `server_peer_id` and `client_peer_id` are encrypted in Flights 2 and 3, preventing peer-graph correlation by intermediaries.
2. **Downgrade, Narrowing & Reflection Resistance:** `CanonicalTranscript_1_2` (`th_12`) binds `ver=3`, both ephemeral keys, both nonces, `offered_features`, `CanonicalProfiles(offered_profiles)`, `requested_scopes`, `selected_features`, and optional PQ KEM artifacts into the HKDF key schedule and AEAD AAD. `ServerSigInput` (`sig_s`) additionally binds `server_peer_id`, `server_ed25519_pk`, `CanonicalProfiles(selected_profiles)`, and `granted_scopes` under the server's long-term `Ed25519` key (while keeping them encrypted inside `enc_server_auth`), and `ClientSigInput` (`sig_c`) binds `th_full = SHA-256(th_12 || enc_server_auth)`, `client_peer_id`, and `client_ed25519_pk` using role-separated domain strings (`"PWF3-handshake-server-v3\0"` vs `"PWF3-handshake-client-v3\0"`). Active version, PQ, profile, or scope narrowing/escalation breaks both AEAD authentication and Ed25519 verification.
3. **Constant-Time Peer Pin Verification:** Following Dormer `noise/ik.rs:148-158`, the server MUST verify `Ed25519` proof of possession BEFORE scanning `enrolled_peers` in constant time, closing any enrolled-peer membership timing oracle.
4. **Contributory DH, Constant-Time Elligator 2 & Key Zeroization:** Both ends MUST reject all-zero X25519 shared secrets (RFC 7748 §6.1), compute CPace255 Elligator 2 map-to-curve using constant-time fixed-limb `GF(2^255 - 19)` arithmetic (never variable-time `BigInt` modular exponentiation), and zeroize ephemeral secrets, scratch limbs, and retired epoch keys immediately.
5. **Decompression Bomb & Memory Exhaustion Defense:** Pre-auth frames are capped at `4 KiB`; post-auth payloads are capped at `64 KiB` (Control/Event/Realtime) or `256 KiB` (InteractiveRpc/BulkBlob) BOTH on wire and after Zstd decompression. `PayloadLen` and declared `uncompressed_len` are verified BEFORE buffer allocation.
6. **Route Independence & Loopback Isolation (`t3code` `05_remote.md`):** Saved routes are untrusted hints. Clients MUST verify the pinned `Ed25519` peer identity before transmitting any domain data, MUST NEVER fall back to `127.0.0.1` when a remote route fails, and MUST NEVER downgrade `wss://` to `ws://` for a peer paired over HTTPS.
7. **Fenced Delegated Work (`t3code` `linkOrigin`):** Threads spawned by a peer lacking `SCOPE_PEER_ADMIN` / full-access scope carry an immutable `link_origin` stamp restricting mutations to that origin's threads and preventing escalation to host settings or further pairing.
8. **Auditability Without Secrets:** Security audit logs record `(ts_ms, event_kind, peer_id, granted_scopes, close_code)` and MUST NEVER log CPace codes, ephemeral keys, session keys, or thread content.

---

## 10. Canonical Wire & Cross-Implementation Crypto Test Vectors

Vectors 1–6 are checked by the TypeScript frame codec and the independent Python 3 oracle `verify_pwf3_vectors.py` against `pwf3-vectors.hex`. Vectors 7–10 use the TypeScript crypto implementation and `verify_pwf3_crypto_vectors.py` against the 43 entries in `pwf3-crypto-vectors.hex`. Both fixtures and their standard-library oracles live in `packages/federation/test-vectors/`.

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

### Vector 6 — `CollectionResponse.Unchanged` Frame (58 bytes)
- Header: `magic="PWF3"`, `ver=3`, `lane=0x02`, `flags=0x01 (END_STREAM)`, `type=0x02 (RPC_OK)`, `stream=12 (0x0c)`, `len=42 (0x2a)`
- Payload: Deterministic CBOR `{ 1: { 1: 1 (Unchanged), 2: SHA-256("pwf3-page-0"), 3: 0 (resume_seq) } }`
- `rev0 = 6d21077a58052e29b9d114869fa35dfa477664b3dc62b4eca33d98ae7002f225`
```hex
50 57 46 33 03 02 01 02 00 00 00 0c 00 00 00 2a
a1 01 a3 01 01 02 58 20 6d 21 07 7a 58 05 2e 29 b9 d1
14 86 9f a3 5d fa 47 76 64 b3 dc 62 b4 ec a3 3d
98 ae 70 02 f2 25 03 00
```

### Vector 7 — Reconciled SIGMA-I Full Transcript, CBOR, HKDF, Mutual Ed25519 & AEAD
- Inputs: `ver=3`, `e_c_sk = 0x11^32` (`e_c = 7b4e909b...0f73f13`), `e_s_sk = 0x22^32` (`e_s = 0faa684e...78570f20`), `n_c = 0x33^32`, `n_s = 0x44^32`, `offered_features = 0x1f`, `offered_profiles = { 1: 1, 2: 3 }`, `requested_scopes = 0x0f`, `selected_features = 0x0f`, `selected_profiles = { 1: 1, 2: 2 }` (version narrowing `2 <= 3`), `granted_scopes = 0x07`, `server_peer_id = "peer-host-01"` (RFC 8032 vector 1), `client_peer_id = "peer-viewer-01"` (RFC 8032 vector 2)
- `th_12 = SHA-256(CanonicalTranscript_1_2)` (182 B transcript):
```hex
aceb824a34a3a26217d49f09a8ec04a2c747c89c6f54117f8c3b76bb3df4fa9b
```
- `dh = X25519(e_c_sk, e_s)`: `9e004098efc091d4ec2663b4e9f5cfd4d7064571690b4bea97ab146ab9f35056`
- `k_hs_s2c`: `2afbc4637ae75b0a92a6367e3ca3ef031ec273d1619ea6e6456e3ac6d66154b4`
- `k_hs_c2s`: `6a7415347f84ef1bd11cd0618f40d38a6ddbc98447f0b3b9ef017cc1b61cac5f`
- `k_app_c2s`: `b0a12da8079d70a1483352b89bdb5574ac0d13de63057e91eeb39cb42ee1eb2a`
- `k_app_s2c`: `5b3a0cebbaf27687f3cb11ef752306b1fb9946c3d73c332437c6f778249f680e`
- `session_id`: `06531d3eaf8de3a0c4ddb3f34aac66a39278a805119eb3891751d0afb22d3261`
- `sig_s = Ed25519_Sign(sk_s, ServerSigInput)` (64 B):
```hex
2113704fb0f1d219d7613edad6ba8d2431a5ff949453ac49d9ef5328ce975699
bb900eb0fbd9089f1a4e05c8afe01d88e74fcffdfda010e3d41cf67ebea57b02
```
- `th_full = SHA-256(th_12 || enc_server_auth)`:
```hex
1dd0e36d5b58a2d280640e38504c4006d66aa6755ed7f0976429f65651cd137f
```
- `sig_c = Ed25519_Sign(sk_c, ClientSigInput)` (64 B):
```hex
2c818b1dcf3479973a1e1b6eafa71418e391e8523685ffb915b9985bb37e693e
1de3eba1c0ba68f9f5bdf7a15f968278dce2e65f0414c9c454b63bd13412eb0b
```
*(Full 1-indexed DetCBOR bytes `client_init_cbor`, `server_auth_cbor`, `enc_server_auth`, `server_accept_cbor`, `client_auth_cbor`, `enc_client_auth`, `client_finish_cbor` are checked in `packages/federation/test-vectors/pwf3-crypto-vectors.hex`.)*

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
  `0000000000000000a307eac8bf6b7769e3779ef9327ea5171cc62408948979f700db7311c07b242ba5ff00`
- Key epoch 1 (`HKDF-Expand(k_app_c2s, "PWF3-rekey-v3\0" || 0x01, 32)`):
  `193e5ebe612fc38758f59787f4f6e7d37aa9bbc6943d65e73634143cdae98d5f`
- Record epoch 1, counter `0`, plaintext `"pwf3-record-epoch-1"`:
  `0000000000000000f06368883f762d3f9d2d20e156794c26aae5f3908f45398f42fcac1b64c4ee3dd3acb8`

---

## 11. 1.6.x → 1.7.0 Implementation Order of Operations & Legacy Removal

### 11.1 Protocol selection in 1.6.x

The following compatibility rules apply through 1.6.x. The stage table records the rollout plan. Its exit criteria do not imply that every route has migrated.

| `[federation] protocol_mode` | Experimental switch | Production behavior |
|---|---|---|
| `legacy` (default) | Off | Use legacy connections. |
| `auto` | On | Offer PWF3 and upgrade eligible paired links. |
| `experimental_v3` | On | Same migration and route rules as `auto`. |
| `force_legacy` | Off | Disable PWF3 even with an explicit carrier override. |

Changing the switch writes `auto` or `legacy`. An unchanged effective configuration MUST NOT restart Federation. A Settings write already handled by the config subscription MUST await the pending restart. `FederationRestartCoalescer` serializes passes and combines changes arriving during a pass into one pending pass.

### 11.2 Direct gateway migration

1. For an eligible paired route without saved state, start on authenticated legacy. Advertise `pwf3_ready_v1` only when ready. If either side lacks support, keep the legacy link. Only pending invitations stay on the enrollment path. Paired LAN, Tailscale, Cloudflare and SSH endpoints share the migration decision.
2. Only direct authenticated peers advertising readiness may use `federation.pwf3.prepareMigration`. Verify the signed proofs against the pinned identities, intended recipient and legacy session. Persist `gatewayPwf3Migration` with session ID, gateway proof, legacy capabilities and checkout-v2 support before closing the old client. The reconnect supervisor schedules one immediate replacement.
3. On restart verify the saved proof again. It selects the carrier. Authorization MUST come from the new handshake and current grants (§6.2). Invalid saved state fails the attempt. If an eligible migrated endpoint lacks PWF3, the client MUST NOT silently retry legacy on it. The endpoint walker may still try another configured route under the same pin.
4. Rollback to a legacy mode bypasses the saved migration. Re-enabling an upgrade mode reuses a valid record without repeating preparation.

**Desktop routes.** On the designated Cloudflare endpoint, the client presents the Access service token headers or a Sign-In OAuth bearer token and, when configured, the mTLS client certificate and key. Credentials MUST stay scoped to that endpoint and out of diagnostics. The SSH carrier opens `ws://` over the authenticated forward socket. A secure pairing MUST reject ordinary cleartext WebSockets. Every route still requires the pinned SIGMA-I handshake with hybrid X25519/ML-KEM-768 and end-to-end encryption.

For Cloudflare ingress, the gateway MUST require an enabled, loopback-delivered tunnel and a successful `verifyCloudflareAccessAssertion` before upgrading `/v3/fed/ws` or serving `/v3/fed/pair/*`. Missing or invalid assertions and unavailable verifiers fail closed. The upgrade returns 403 and pairing preserves the legacy concealed 404. The phone route verifies separately. `closeCloudflareConnections()` destroys pending and active Cloudflare carriers while preserving direct LAN and Tailscale sessions.

HTTP 401/403 invalidate a cached Sign-In access token so the next attempt can refresh it. Service-token and mTLS 403 responses surface a credential refusal. Authentication, certificate and pin failures MUST NOT select legacy. Only route absence (404/426 or a legacy upgrade without a subprotocol) can indicate compatibility, and never overrides a saved migration. While connected, the client refreshes OAuth access tokens in the background without interrupting PWF3 and warns before the grant expires. A grant requiring renewed sign-in closes the connection.

### 11.3 Relay compatibility and 1.7.0 removal (PWR-767)

Each adjacent pair negotiates an independent pinned SIGMA-I session. This is trusted gateway forwarding. A gateway terminates its two sessions and can see the forwarded content. No end-to-end cryptographic session between nonadjacent peers is implied. The native routes below use Lane 2 setup metadata and session-local IDs. They leave `HAS_ROUTE_HOP` clear.

**Route admission.** A path is an ordered array of one to eight distinct instance IDs, starting at the requester and ending at the authenticated sender. Neither the receiver nor destination may occur in it. The receiver MUST authenticate the origin against the live reverse route through the sender, check the local role and capabilities of the origin, and enforce the receiving session's grant. A gateway MUST select a live next hop outside the path, append itself and enforce the next session's grant. A ninth link is forbidden. A path is never proof of authority. Reject revoked identities with `ERR_PEER_REVOKED` and insufficient rights with `ERR_SCOPE_DENIED`. Failure of authentication, signatures or pin checks never selects a legacy route.

**Collections.** Direct reads retain `collection.read`. For a remote destination behind a gateway, use Lane 2 `relay.collection.read` with the same parameter map plus key 9 (destination text) and key 10 (path). The distinct method prevents an older gateway from answering with its own inventory. Apply the requested collection's scope and profile on every link. Each gateway allocates a fresh RPC ID, forwards the remaining budget and propagates cancellation via `RPC_CANCEL`. The owner projects for the original requester. Responses and errors have the ordinary collection encoding. The federation window selects the destination outside the caller's CBOR.

**Realtime streams.** Require `CORE_STREAM_RELAY` on each link for Lane 2 `relay.pty` (PTY scope) or `relay.tcp` (TCP scope). Both use profile 1 and the parameter map `{1: destination, 2: path, 3: link_stream_id}`. IDs in `0x40000000..0x7fffffff` are reserved for relays. The low bit is 1 for the connection initiator and 0 for the responder. Each gateway pairs the incoming ID with a fresh outgoing ID. The success map `{1: owner_link_stream_id}` returns the final ID through the chain. Limit each session to 64 relay bindings. The setup budget starts at 5000 ms.

The existing authenticated `pty.open` or `pty.snapshot` control request names the owner-link ID in `pwf3StreamId`. Match both the source and the last gateway to the binding. A running snapshot may rebind a shell after transport loss. Keep PTY control and exit notifications on the router. Lane 4 carries raw input, resize and output with its existing eight-byte output sequence prefix. `TCP_OPEN` still names an owner-issued lease and port. Forward Lane 4 payloads unchanged, replacing only the stream ID and awaiting downstream credit before releasing incoming credit. `PTY_RESET` (empty payload), `TCP_CLOSE`, scope loss or link loss retires the binding and propagates closure to the surviving leg. Drop late frames in the reserved range. Unsupported routes may use existing legacy PTY controls without a stream ID.

**Blobs and compatibility.** On a PWF3 link a serialized `blob_chunk` is a Lane 5 transfer. Stage at most eight incoming streams per session and 4 MiB per stream. Validate the digest, purpose and router authorization. The gateway waits for the next hop's barrier before acknowledging commit. Each hop has its own credit, ACKs and aborts. The existing router enforces the blob hop budget. Ordinary compatibility envelopes still use acknowledged Lane 2 `federation.envelope` fragments of at most 128 KiB with a 32 MiB reassembly limit. The final `backend.readThread` request fragment selects a streamed Lane 2 reply. Legacy links retain their previous transport and cancellation behavior.

For 1.7.0, replace the bridge with native routing before removing legacy codecs. Retire the mode switch, migration exchange and saved-state dependency together with the S6 surfaces. Preserve supported endpoint coverage and verify the dual-gateway topology with native relays before removal.

### 11.4 Rollout stages


| Step | Target Release | Scope & Deliverable | Gaps Closed | Gate / Verification |
|---|---|---|---|---|
| **S1 — Stopgap Hotfixes (Immediate 1.6.x)** | `1.6.x` | Fix P0-4 immediate crash (`workspaceDirectories` 5× branch deduplication/cap or summary split), P1-10 unguarded `while` pop loop, P0-6 broken English upgrade/budget matchers, and P0-11 dead 64 MiB `NavigationQueryPool` cache eviction. | Immediate relief for P0-4, P0-6, P0-11, P1-10 | Property/regression tests reproducing 17-repo `[navigation_item_too_large]` & pool eviction |
| **S2 — Pure `PWF3` Wire Codec, Error Registry & Test Vectors** | `1.6.x` | Build zero-I/O `packages/federation/src/pwf3/` codec (16 B BE header, Deterministic CBOR + `string_table`, 5-lane ceilings, closed `WireErrorCode: u16`, `Pwf3IpcResult<T>`, `O(k)` single-pass budget encoder, `applyCollectionDelta`) + `pwf3-vectors.hex` + Python oracle + compile-time exhaustive guards. | P0-3, P0-6, P0-9, P0-12, P1-6, P1-8, P1-9, P1-10 | 100% vector pass in TS + independent Python oracle; fuzz/property decode tests |
| **S3 — SIGMA-I Inner E2EE Carrier, 5-Lane Mux & Dormer Pairing** | `1.6.x` | Implement `/v3/fed/ws` (`Sec-WebSocket-Protocol: pwragent-fed.v3`) + 1-RTT SIGMA-I inner E2EE (64 KiB AES-256-GCM records, 128-counter window, `2^24` key update, optional `X25519MLKEM768`), 5-lane priority credit scheduler + socket read-pause + 20 s heartbeat + `RPC_CANCEL`, and `/v3/fed/pair/{info,cpace,sas}` (CPace `#code=` + Nearby Commit-Reveal SAS + OS Keychain + per-source rate limits + immediate teardown on revoke). | P0-1, P0-2, P0-7, P0-8, P0-9, P1-3, P1-4, P1-5, P1-7 | DST fault-injection tests, Cloudflared + Tailscale + LAN live soak, crypto transcript vectors |
| **S4 — Normalized Domain Schemas & Unified `CollectionRead` + `PEER_DIR_DELTA`** | `1.6.x` | Implement `ThreadIndexRow`, `ThreadDetailHeader`, `WorkspaceGitSummary`, deduplicated `BranchEntry`, unified `collection.read` (`Unchanged` / `RangeUnchanged` / `Page` / `Delta`), `PEER_DIR_DELTA`, static per-RPC scope table, and clean `NavigationQueryPool` split (single-flight gate + real 16 MiB LRU baseline cache). Wire Electron IPC to `Pwf3IpcResult<T>`. | P0-4, P0-5, P0-6, P0-10, P0-11, P1-1 | Differential local-vs-federated parity MBT, 100-repo multi-repo test, scaling audit (`O(k)` & `O(P)`) |
| **S5 — Lane 4 Realtime I/O (`PTY` & `TCP`) + Lane 5 `BulkBlob` Cutover** | `1.6.x` | Move `remote_pty` and `service_forward` to raw binary Lane 4 streams (eliminating base64 & `service_forward_v1` polling) and `file_push`/`file_pull`/`resumable_blobs` to Lane 5 chunked streams with native `STREAM_BARRIER` (removing router method hacks). Stream `backend.readThread` on Lane 2. Prefer `PWF3` on eligible migrated links in `1.6.x`. | P0-1, P1-2 | Throughput + latency benchmarks under PTY/blob load confirming zero Control/RPC starvation |
| **S6 — PwrAgent `1.7.0` Hard Removal of Legacy v1 & Navigation v2** | **`1.7.0`** | Delete legacy Federation v1 (`PWB1`, `PWRBLOB1`, `federation-noise.ts`, 77-string `FEDERATION_CAPABILITIES`, 3 legacy pairing URLs, plaintext tunnel mode, `service_forward_v1`, base64 PTY/file RPCs), legacy Navigation v2 delta/proof engines (`ownerPagePatch`, `windowPagePatch`, `windowProjectProof`, 7 legacy paging codecs), string-matched IPC error matchers, and `JSON.stringify` byte-budgeting lint-banned across repo. | Complete closure of all 12 P0 & 10 P1 gaps | Full CI + `pnpm lint:boundaries` + `pnpm lint:oxlint:typed` + `pnpm test:sqlite-writes` + Outpost Docker & Cloudflared E2E |
| **S7 — Native QUIC v1 Carrier (`pwragent-fed/3`) & Zero-Knowledge SNI Relay (Post-1.7.0)** | `1.7.x+` (`v3.1`) | Add Carrier B (native QUIC v1 + TLS 1.3 `X25519MLKEM768` + `EXPORTER-pwragent-fed-v3`, `1× E2EE`, direct LAN/Tailscale UDP + optional `dormer relay`-style SNI passthrough) beneath the identical `PWF3` framing layer, plus P2 extensions (STUN hole-punching, delegated Ed25519 grants, browser WebTransport). | P2-1..P2-6 | Native UDP zero-HoL latency & connection-migration benchmarks |
