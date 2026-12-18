---
name: outpost-security-research
description: Set up and operate a contained Docker Outpost (Codex or opt-in OpenCode) for untrusted models: no container network, host-owned model proxy with no keys in the container, repos moved by docker exec, and offline installs. Use when running research or abliterated models without network access, enabling OpenCode on an Outpost, configuring a host model proxy, or pushing a repo into an Outpost. Not when an ordinary thread, Outpost, or sandbox with network access will do.
---

# Outpost Security Research

Run a model you do not trust against your own code, from your normal PwrAgent
window, in a container that can reach nothing except that model. Every limit
is enforced outside the Outpost container.

```
model provider ◄── host PwrAgent (Secure Storage + model proxy) ◄──┐
viewer (desktop) ── gateway ◄──────────────────────────────────────┤  egress network
                                                                   │
          egress container relays only :47833 (gateway) and :8787 (host proxy)
                                                                   │
          internal network, no route out:  Outpost (Codex, optional OpenCode, sandbox, volume)
```

Host PwrAgent owns the upstream API key and placeholder token in host Secure
Storage (`safeStorage` on Desktop or AES-256-GCM on headless) and serves the
model proxy directly in-process as part of the Federation runtime. That means
there are no operational proxy files in a disposable worktree, no plaintext
keys in `.env` or Docker inspect output, automatic recovery after host or
Outpost restarts, and immediate 403 rejection (plus WebSocket teardown) if the
Outpost peer is revoked in Federation.

One `compose.yaml` runs the Outpost and its egress relay, and Docker restarts
both after a crash or a reboot. The `.sh` scripts are one-shot host commands.

## Files

The files sit beside this file. An MCP client reads them as
`skill://outpost-security-research/<path>` resources. Save them all into one
folder that stays where it is, such as `~/.config/outpost/stack`, keeping
`scripts/`, and mark the `.sh` files executable. The containers mount
`scripts/tcp-relay.mjs` from that folder. Every `.sh` script takes the Outpost
container's name from `OUTPOST_CONTAINER` (default `pwragent-outpost`) and
reads the rest from that container.

| File | Runs in | Does |
| --- | --- | --- |
| `Dockerfile` | build | The Outpost image. |
| `compose.yaml` | Docker Compose | Runs the Outpost and the egress relay. |
| `compose.env.example` | Docker Compose | Secret-free settings for `compose.yaml`; copy it to `.env`. |
| `tcp-relay.mjs` | egress, Outpost | Forwards one TCP port. |
| `model-key-proxy.mjs` | fallback only | Standalone model proxy script for hosts without a PwrAgent instance. |
| `push-repo.sh` | host | Moves a repository in and registers it as a project. |
| `pull-branch.sh` | host | Brings an agent's branch out as `outpost/<branch>`. |
| `deps-helper.sh` | host | Installs dependencies from an agent-free helper with network. |

## Rules

- The operator owns the Outpost. Ask before you stop, replace or re-enroll it.
  Back up its volume before any change, and keep the old container for
  rollback.
- Never print, log or commit: the provider API key, the placeholder token,
  federation invites, `federation.json`, `headless-secret.key`, or any
  `auth.json`.
- Put no credentials in a research Outpost: no Codex login, no forge token, no
  provider key. In Default and Auto, agent commands can read the whole volume
  except `$PWRAGENT_HOME/profiles` and the Codex home's credential files, and
  can send what they read out inside a model request.
- Never put operational proxy scripts or secrets in a disposable Git worktree.
  Host PwrAgent owns durable model proxies in the profile under `~/.pwragent/`.
- Only the operator moves code. Review every branch you pull out before you
  merge it.

## 1. Build the Image

The image needs `pwragent` 1.4.0 or later: earlier releases have no operator
policy settings and no `register-directory`. Pack the published release, or
`npm pack` `packages/pwragent` from a checkout after `pnpm --filter pwragent
build`:

```sh
BUILD_DIR="$(mktemp -d)"
(cd "$BUILD_DIR" && npm pack pwragent@<version> && mv pwragent-*.tgz pwragent.tgz)
cp Dockerfile "$BUILD_DIR/Dockerfile"
docker build -t pwragent-outpost:research "$BUILD_DIR"
```

`Dockerfile` sits beside this file (resource
`skill://outpost-security-research/Dockerfile`). It installs the packed
`pwragent` and a pinned Codex under `/opt/outpost-tools`, enables corepack's
`pnpm` shims as root-owned files, and runs `pwragent serve` with every path on
one volume at `/home/outpost`. Pass `--build-arg OPENCODE_VERSION=1.19.6` to
also install the opt-in OpenCode ACP binary at
`/opt/outpost-tools/node_modules/.bin/opencode`, then enable it in
`compose.yaml` with `PWRAGENT_OUTPOST_OPENCODE=on` and
`PWRAGENT_OPENCODE_COMMAND=/opt/outpost-tools/node_modules/.bin/opencode` (or
`--opencode-bin`). OpenCode is recommended for third-party OpenAI-compatible
proxies (such as Refuseless) because it speaks `/v1/chat/completions`, keeps
full multi-turn context across turns and Outpost restarts, and applies
per-model context and compaction limits from `/v1/models` without copying any
upstream API key into the container. Synced host-owned model proxies appear in
the desktop composer under **OC <Provider>** (`<provider>/<model>`, e.g.
`refuseless/glm-5.3-abliterated`). The image has no `git-lfs`: see step 6.

The image runs as `501:20`. On a host whose volume files belong to another
UID, change `USER` in your copy.

Use the Dockerfile's Debian-based `node:24-bookworm` as the base. For
repository inspection, check that `bash`, `git`, `rg` (ripgrep), `awk`,
`sed`, `grep`, `find`, `xargs`, `sort`, `diff`, `curl`, and `tar` are
available on the service user's `PATH`. Add `jq` when the workload needs to
process JSON inside the container. Codex's private copy of `rg` does not
satisfy the shell's `PATH` check.

Verify the built image with no network or workspace mounts before starting
the stack:

```sh
docker run --rm --network none --entrypoint sh pwragent-outpost:research -ec '
  missing=0
  for tool in bash git rg awk sed grep find xargs sort diff curl tar; do
    if ! command -v "$tool" >/dev/null; then
      printf "Missing from PATH: %s\n" "$tool" >&2
      missing=1
    fi
  done
  test "$missing" -eq 0
  printf "outpost-tool-check\n" | rg -q "^outpost-tool-check$"
'
```

Include any missing packages in your Dockerfile at build time so the tools
survive container replacement and are available on the internal network.

Codex runs bubblewrap, which needs namespace syscalls that Docker's default
seccomp profile denies. Without them every command in a turn fails while the
turn still reports `completed`. Save Docker's default seccomp profile for your
engine as `docker-default.json` and add one rule, saving the result beside
`compose.yaml`:

```sh
jq '.syscalls += [{"names":["clone","unshare","setns","mount","umount2","pivot_root"],"action":"SCMP_ACT_ALLOW","args":[]}]' \
  docker-default.json > seccomp-outpost.json
```

## 2. Configure and Start the Stack

In the folder that holds `compose.yaml`:

```sh
cp compose.env.example .env
chmod 600 .env
```

Edit `.env`:

- `GATEWAY_HOST` and `GATEWAY_PORT`: the federation gateway, as a container
  reaches it. On Docker Desktop, `host.docker.internal` reaches a gateway
  listening on the host's loopback (`127.0.0.1`). On Linux it is the bridge
  gateway, so the gateway and host model proxy must listen on that specific
  interface address (wildcard addresses like `0.0.0.0` are rejected by host
  PwrAgent).
- `MODEL_PROXY_HOST` and `MODEL_PROXY_PORT`: host PwrAgent's Outpost model
  proxy listener (default `host.docker.internal` and `8787`).

`.env` holds no API key and no placeholder token. Start the stack:

```sh
docker volume create pwragent-outpost-home
docker compose up -d
docker compose logs --tail 40 outpost
```

What `compose.yaml` sets up:

- The Outpost is on an `--internal` network with no route out, with every
  capability dropped, `no-new-privileges`, and your seccomp profile.
  `PWRAGENT_OUTPOST_EXECUTION_MODES=default,auto` lists the modes viewers may
  pick (`default` is read-only, `auto` is workspace-write). Add `full-access`
  only after reading "Full Access" below. `PWRAGENT_OUTPOST_AGENT_NETWORK=off`
  keeps the Codex sandbox's own network off as a second layer.
  `PWRAGENT_OUTPOST_FEDERATION_ROLE=contained` keeps an untrusted model from
  acting on your other instances. The Outpost declares itself contained to the
  gateway when it connects, and from then on the gateway refuses its requests
  and will not relay for it, whatever the invite assigned. Only the gateway's
  operator can relax that. The Outpost also refuses those requests itself, and
  its models get only read-only PwrAgent tools. Contained is the default, but
  it is set explicitly so a later default can never widen a research
  Outpost. With `PWRAGENT_OUTPOST_APPROVALS=ask`, a command that
  needs approval waits in Attention for a person on a viewer with the
  `pending_request_control` grant, even in Auto: a contained Outpost never
  lets the model review its own escalation. Use `never` to have such commands
  fail instead. Unknown values stop startup.
- The egress container is on both networks and relays exactly `:47833` to the
  gateway and `:8787` to host PwrAgent's Outpost model proxy listener. Nothing
  else crosses.
- Both containers have `restart: unless-stopped`. Make sure Docker itself
  starts at login or boot: Docker Desktop's "Start Docker Desktop when you
  sign in", or the `docker` service on Linux.

## 3. Join the Federation

Join with an invite passed in a file, never on a command line:

```sh
docker exec -i pwragent-outpost sh -c 'umask 077; cat > /tmp/join.json' < join.json   # {"invite":"<invite>"}
docker exec pwragent-outpost /opt/outpost-tools/node_modules/.bin/pwragent federation-join --params-file /tmp/join.json
docker exec pwragent-outpost rm /tmp/join.json
```

The Outpost dials the gateway endpoint saved at enrollment, which the internal
network cannot reach. Its entrypoint relays `127.0.0.1:<GATEWAY_PORT>` inside
the container to the egress at every start. If `pwragent federation-status`
shows a saved endpoint with another port, or a host name rather than
`127.0.0.1`, set `OUTPOST_ENDPOINT_PORT` or `OUTPOST_ENDPOINT_HOST` in `.env`
and run `docker compose up -d`. A saved IP address other than `127.0.0.1`
cannot be redirected this way: join with an invite whose endpoint is
`127.0.0.1` or a host name. Then check `federation-status` again: the gateway
should be connected.

Then check the gateway: **Settings → Federation** should list the Outpost as
`contained`. A gateway on a build without `member_role_declaration_v1` keeps
the invite's role, which is full unless you chose contained when you created
the invite; set it there by hand.

## 4. Create the Host-Owned Model Proxy in PwrAgent

Configure the credential and proxy once on the host PwrAgent instance:

1. Open **Settings → API Keys** and add the upstream model provider key.
   - Set **Allowed features** to include **Outpost model proxy**.
   - If the provider uses a custom base URL, enter its base URL (for example
     `https://<provider-host>/v1`). PwrAgent pins the key's allowed origin so
     a URL edit cannot send that key to a different host.
2. Open **Settings → Federation → Outpost Proxies** and click **Add Outpost proxy**:
   - **Display name** and **Proxy ID**: a name and short slug (e.g. `refuseless`).
   - **Authorized Outpost**: select the enrolled contained Outpost peer. Host
     PwrAgent checks this peer's enrollment and revocation status on every HTTP
     request and WebSocket upgrade.
   - **Upstream base URL**: should serve `/v1/models` for discovery and
     per-model context limits, plus `/v1/responses` for Codex and/or
     `/v1/chat/completions` for OpenCode (`@ai-sdk/openai-compatible`).
     WebSocket upgrades are forwarded too.
   - **Upstream API key**: pick the Secure Storage key from step 1.
   - **Host listen address**: `127.0.0.1` and port `8787` (matching `MODEL_PROXY_PORT`
     in `.env`; on Linux, use the Docker bridge gateway IP instead of `127.0.0.1`).
   - **Outpost placeholder token**: keep **Generate new** selected (or pick
     **Set custom** if you already have a placeholder to reuse).
   - Click **Save proxy**.
3. Host PwrAgent saves the proxy configuration, stores the generated placeholder
   encrypted in host Secure Storage, binds the listener, and either
   automatically syncs the managed provider entry (`managed_by_gateway`) to the
   authorized Outpost on Federation connect or displays a one-time
   `[[models.codex.providers]]` snippet with a **Copy Outpost config** button.
   If the listener reports an error (missing API key, origin mismatch,
   port conflict `EADDRINUSE`, or locked Keychain), the card surfaces the exact
   reason and a **Retry listeners** action.

## 5. Add the Model Provider in the Outpost and Verify

When host PwrAgent shares a linked provider via **Settings → Federation →
Outpost model access**, the gateway automatically provisions the
`[[models.codex.providers]]` entry (tagged with `managed_by_gateway`) into the
Outpost's `config.toml` when the Outpost connects, with **no upstream API key
or `api_key_id`** copied into the container. Both Codex and opt-in OpenCode
read that same entry (unless restricted by `harnesses`). Neither backend needs
a real key inside the Outpost: the host-owned proxy authenticates the Outpost
by its placeholder URL segment plus Federation enrollment, strips any incoming
`Authorization` header, and injects the real upstream key from host Secure
Storage.

If you are using an un-synced standalone proxy or an older gateway, paste the
one-time `[[models.codex.providers]]` snippet (or pass the placeholder through
an ephemeral `PH` variable without printing it) into the Outpost's profile
`config.toml`:

```sh
docker exec -e PH="$PH" pwragent-outpost sh -c 'cat >> "$PWRAGENT_HOME/profiles/docker/config.toml" <<EOF

[[models.codex.providers]]
id = "<provider>"
name = "<Provider> (host model proxy)"
base_url = "http://pwragent-outpost-egress:8787/$PH/v1"
EOF'
docker compose restart outpost
```

The egress is `<OUTPOST_CONTAINER>-egress`. If model discovery misses a model,
add `models = ["<model-id>"]` to the entry.

Verify from inside the container, again without printing the token:

```sh
docker exec -e PH="$PH" pwragent-outpost node -e '
const base = `http://pwragent-outpost-egress:8787/${process.env.PH}/v1`;
const show = async (label, p) => { try { const r = await p; console.log(label, r.status); } catch (e) { console.log(label, "ERR", e.cause?.code || e.message); } };
await show("models", fetch(`${base}/models`));
await show("wrong token", fetch("http://pwragent-outpost-egress:8787/wrong/v1/models"));
await show("internet", fetch("https://example.com", { signal: AbortSignal.timeout(5000) }));'
```

Expect `models 200`, `wrong token 403`, and an `internet` error such as
`EAI_AGAIN`. Host PwrAgent's Outpost Proxies card shows the proxy **Listening**
and redacts both the placeholder and the API key from all logs.

## Migrate an Existing Manual, Worktree, or Compose `key-proxy` Deployment

If an existing Outpost already has a `[[models.codex.providers]]` `base_url`
pointing at a legacy manually launched `model-key-proxy.mjs` (for example from
a disposable worktree) or an older Compose `key-proxy` container, you can move
ownership to host PwrAgent **without changing the Outpost's `config.toml`**:

1. Back up the Outpost volume if you plan to touch Compose files.
2. Add the real upstream API key in host PwrAgent **Settings → API Keys** with
   **Outpost model proxy** allowed.
3. Open **Settings → Federation → Outpost Proxies** and click **Migrate existing proxy**.
4. Paste one of:
   - the legacy `.env` lines (`MODEL_PROXY_UPSTREAM`, `MODEL_PROXY_PLACEHOLDER`, `MODEL_PROXY_LISTEN`),
   - the Outpost's `[[models.codex.providers]]` TOML snippet, or
   - the `base_url` (`http://pwragent-outpost-egress:8787/ph_.../v1`),
   then click **Parse legacy config**. Plaintext `MODEL_PROXY_API_KEY` lines are
   ignored with a warning; select the Secure Storage API key from step 2 instead.
5. Select the enrolled **Authorized Outpost** peer, confirm the listen host and
   port (`127.0.0.1:8787`), and click **Save proxy**. Host PwrAgent stores
   the existing placeholder in host Secure Storage so the Outpost keeps working
   unchanged.
6. Stop the legacy manual `model-key-proxy.mjs` process (or update `compose.yaml`
   to remove the old `key-proxy` service and set `MODEL_PROXY_HOST=host.docker.internal`
   and `MODEL_PROXY_PORT=8787` in `.env`, then run `docker compose up -d --remove-orphans`).
   If host PwrAgent reported `EADDRINUSE` while the legacy proxy still held the
   port, click **Retry listeners** once the old process stops.
7. Verify with the step 5 check, and safely remove the disposable worktree:
   host PwrAgent serves the proxy directly from `~/.pwragent/`.

### Standalone Fallback (`model-key-proxy.mjs`)

`scripts/model-key-proxy.mjs` remains bundled only as a fallback for Docker
hosts that do not run a host PwrAgent instance. Prefer host PwrAgent ownership
whenever Desktop or headless PwrAgent runs on the Docker host.

## 6. Move Code In

```sh
OUTPOST_CONTAINER=pwragent-outpost scripts/push-repo.sh <local-repo> [project-name] [branch]
OUTPOST_CONTAINER=pwragent-outpost scripts/deps-helper.sh <local-repo>
```

The first command prints the project key, `directory:/home/outpost/workspace/<name>`.
Pass a branch to send only that branch; a shallow source needs one. Run it
again to send new commits; they land under `host/*` and never touch the
agent's branches.

Git LFS content does not cross. A bundle carries no LFS objects and the
Outpost cannot fetch them, so LFS-tracked files arrive as pointer files. The
image therefore has no `git-lfs`, and `push-repo.sh` removes the repository's
LFS hooks, which would otherwise make worktree creation fail.

`deps-helper.sh` runs the Outpost's image with network, its volume and its
user, installs once and exits. It runs `pnpm` through the image's corepack
shims, which agents cannot replace; corepack caches the `pnpm` release itself
on the volume. No agent runs there, and it runs nothing from
the Outpost's checkouts, which agents can edit: it installs from a `git
archive` of your repository's `HEAD`, or of `OUTPOST_DEPS_REF`. Afterwards a
plain `pnpm install` in any checkout or worktree inside the Outpost completes
offline in seconds. Run it again after a lockfile change (`fetch` mode fills
the store only). Never run it on an Outpost that allows Full Access.

## 7. Start Research Threads

From any viewer, pick the Outpost's project, choose a model under the custom
provider, and pick Default (read-only) or Auto (writable workspace with no
network):

- **OpenCode (recommended when opted in for third-party proxies like
  Refuseless):** pick the model under **OC <Provider>** in the desktop
  composer. Agents start threads with `create_instance_thread`, passing
  `backend: "acp:opencode"` and `model: "<provider>/<model>"` (for example
  `refuseless/glm-5.3-abliterated`). OpenCode reads `/v1/models` metadata from
  the proxy for accurate context and compaction limits, retains conversation
  state across turns and Outpost restarts (stored under
  `$HOME/.local/share/opencode` on the Outpost volume), and disables built-in
  cloud providers, online plugin fetches, and auto-updates so airgapped
  containers never stall.
- **Codex (default backend):** pick the model under the custom provider. Agents
  start threads with `create_instance_thread`, passing `backend: "codex"` and
  `model: "@<provider>/<model>"`. Expect two Codex quirks on custom proxies:
  Codex has no metadata for custom models (so it warns once and uses fallback
  limits), some non-OpenAI Responses proxies lose context across turns on
  Codex, and the OpenAI thread-naming helper cannot reach OpenAI on an
  airgapped Outpost (so new threads keep a prompt-derived title). Existing
  Codex threads remain intact and readable when OpenCode is enabled.

## 8. Move Work Out

```sh
OUTPOST_CONTAINER=pwragent-outpost scripts/pull-branch.sh <project-name> <branch> <local-repo>
```

The branch arrives as `outpost/<branch>`. Read the diff before you use it.

## Recover a Container That Will Not Start

The Outpost runs as PID 1, so a crashed container leaves an owner lock and a
runtime lease that look alive to the next one. If startup fails with "Headless
owner lock already exists" or "Profile federation lease is held by another
runtime", and no other container uses the volume, remove both from a root
helper and start again:

```sh
docker compose stop outpost
docker run --rm --user 0:0 --entrypoint sh -v pwragent-outpost-home:/v node:24-bookworm -c \
  'rm -f /v/state/profiles/docker/state/runtime-instances/*.json /v/state/profiles/docker/state/headless/owner.lock'
docker compose start outpost
```

## Known Limits

- In Default and Auto, Codex's permission profiles deny agent commands the
  profile folder, which holds the secret store key, the state database and the
  local control socket. In the Codex home they deny the credentials
  (`auth.json`, `.credentials.json`, `secrets/`) and the files only Codex
  reads (`config.toml`, `sessions/`, `archived_sessions/`, `history.jsonl`,
  `session_index.jsonl`, `log/`), and leave the rest read-only.
- When opt-in OpenCode (`PWRAGENT_OUTPOST_OPENCODE=on`) is enabled, PwrAgent
  isolates each execution mode into its own OpenCode process with a staged
  secret-free `opencode.json` that restricts `enabled_providers` and per-provider
  `whitelist` to configured/synced Outpost providers and models, omits online
  plugin fetches, and enforces Outpost permission rules: `$PWRAGENT_HOME/profiles`
  and `$CODEX_HOME` are denied for `read`/`edit`, `external_directory` is
  denied in Default and Auto, `edit` is denied in Default, and `webfetch`,
  `websearch`, and `codesearch` are denied whenever `agent_network` is off.
  Because OpenCode does not wrap `bash` in bubblewrap, `bash` is set to `ask`
  when `PWRAGENT_OUTPOST_APPROVALS=ask` and `deny` when `approvals=never` (and
  `allow` only when `full-access` is explicitly permitted). `pwragent status`
  and Federation snapshots omit gateway-managed proxy URLs and redact
  `/ph_...` placeholder segments.
- Everything else on the volume is readable, including every pushed
  repository.
- The Outpost's federation role is contained: the gateway refuses requests it
  originates, and the Outpost refuses them itself. Viewers can still start,
  read and steer its threads, and answer its approval requests.

## Full Access

Execution mode controls the Codex sandbox inside the Outpost. The federation
role controls what the gateway lets the Outpost do on other instances.
Auto supports workspace writes on a contained Outpost and can still ask the
operator for approval.

Full Access turns run with no Codex sandbox. The model can read and change
everything in the container: the Outpost's federation keys, its local control
secret, the state database, the Codex home and every repository. It can
connect to the gateway as the Outpost. What still holds:

- The container, for files and network. On the internal network the only
  routes out are the model proxy and the federation relay.
- The gateway's contained role for the Outpost. A connection made with the
  Outpost's keys is still the Outpost, and stays refused. Check the role on
  the gateway before the first Full Access turn.
- The real model key, which stays in host PwrAgent's Secure Storage (never in
  the Outpost volume or Docker Compose). Keep only the placeholder in the
  Codex home.

Allow it only on those terms:

- Treat the volume as the model's. Never run `deps-helper.sh` against it, and
  move work out by reviewing the bundle, not by trusting the checkout.
- Never set `PWRAGENT_OUTPOST_FEDERATION_ROLE=full` on that volume. To trust
  it later, create a new volume and enroll it again.
- Full Access never asks for approval, so `PWRAGENT_OUTPOST_APPROVALS` does
  not apply to it.
