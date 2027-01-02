# Source this script from .codex/environments/environment.toml setup and actions.
# It unsets inherited PREFIX, activates the .nvmrc Node version using mise when
# available (falling back to nvm otherwise), and ensures pnpm is ready via
# Corepack without clobbering mise shims.
#
# To install the pinned Node version before activating (used by [setup]), set
# PWRAGENT_INSTALL_NODE=1 before sourcing this file (or pass --install-node in
# shells that forward arguments to `.`).

_pwragent_ensure_pnpm() {
  _pwragent_node_bin_dir="${1:-}"
  if [ -z "$_pwragent_node_bin_dir" ]; then
    if [ -n "${NVM_BIN:-}" ] && [ -d "$NVM_BIN" ]; then
      _pwragent_node_bin_dir="$NVM_BIN"
    else
      _pwragent_node_path="$(command -v node 2>/dev/null || true)"
      case "$_pwragent_node_path" in
        /*) _pwragent_node_bin_dir="${_pwragent_node_path%/*}" ;;
        *) return 0 ;;
      esac
      : "${_pwragent_node_bin_dir:=/}"
    fi
  fi

  case "$_pwragent_node_bin_dir" in
    /*) ;;
    *) return 0 ;;
  esac

  if [ -x "$_pwragent_node_bin_dir/pnpm" ]; then
    return 0
  fi

  if [ -x "$_pwragent_node_bin_dir/corepack" ] && [ -w "$_pwragent_node_bin_dir" ]; then
    _pwragent_corepack_rc=0
    "$_pwragent_node_bin_dir/corepack" enable --install-directory "$_pwragent_node_bin_dir" pnpm \
      || _pwragent_corepack_rc=$?
    if [ "$_pwragent_corepack_rc" -ne 0 ] && [ ! -x "$_pwragent_node_bin_dir/pnpm" ]; then
      return "$_pwragent_corepack_rc"
    fi
    hash -r 2>/dev/null || true
    return 0
  fi

  if ! command -v pnpm >/dev/null 2>&1 && command -v corepack >/dev/null 2>&1; then
    _pwragent_corepack_rc=0
    if [ -w "$_pwragent_node_bin_dir" ]; then
      corepack enable --install-directory "$_pwragent_node_bin_dir" pnpm \
        || _pwragent_corepack_rc=$?
      if [ "$_pwragent_corepack_rc" -ne 0 ] && [ ! -x "$_pwragent_node_bin_dir/pnpm" ]; then
        return "$_pwragent_corepack_rc"
      fi
    else
      corepack enable pnpm || _pwragent_corepack_rc=$?
      if [ "$_pwragent_corepack_rc" -ne 0 ] && ! command -v pnpm >/dev/null 2>&1; then
        return "$_pwragent_corepack_rc"
      fi
    fi
    hash -r 2>/dev/null || true
  fi
}

_pwragent_source_nvm() {
  # Pass --no-use via local positional parameters so POSIX sh/dash and
  # bash/zsh all skip `nvm use default` before our explicit nvm command.
  # Suspend errexit while sourcing: dash exits on `return <nonzero>` inside
  # a dot script under `set -e` even when guarded by `|| true`.
  case "$-" in
    *e*) _pwragent_had_errexit=1; set +e ;;
    *) _pwragent_had_errexit=0 ;;
  esac
  set -- --no-use
  . "$_pwragent_nvm_dir/nvm.sh"
  if [ "$_pwragent_had_errexit" = "1" ]; then
    set -e
  fi
  return 0
}

_pwragent_posix_env_main() {
  _pwragent_install_node="${PWRAGENT_INSTALL_NODE:-0}"
  if [ "${1:-}" = "--install-node" ]; then
    _pwragent_install_node=1
  fi
  unset PWRAGENT_INSTALL_NODE

  # Embedded Git shells can export PREFIX; unset it before Node version
  # manager and package manager commands.
  unset PREFIX

  _pwragent_mise_cmd="$(command -v mise 2>/dev/null || true)"
  if [ -z "$_pwragent_mise_cmd" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/mise" ]; then
    _pwragent_mise_cmd="$HOME/.local/bin/mise"
  fi

  if [ -n "$_pwragent_mise_cmd" ]; then
    case ",${MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS:-}," in
      *,node,*) _pwragent_mise_idiomatic="$MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS" ;;
      ,,) _pwragent_mise_idiomatic="node" ;;
      *) _pwragent_mise_idiomatic="$MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS,node" ;;
    esac

    if [ "$_pwragent_install_node" = "1" ]; then
      MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS="$_pwragent_mise_idiomatic" "$_pwragent_mise_cmd" install node || return $?
    fi

    _pwragent_mise_node="$(MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS="$_pwragent_mise_idiomatic" "$_pwragent_mise_cmd" which node)" || return $?
    case "$_pwragent_mise_node" in
      /*) ;;
      *)
        printf '%s\n' "mise did not resolve an absolute node path: $_pwragent_mise_node" >&2
        return 1
        ;;
    esac

    _pwragent_mise_env="$(MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS="$_pwragent_mise_idiomatic" "$_pwragent_mise_cmd" env -s bash)" || return $?
    eval "$_pwragent_mise_env" || return $?

    # Ensure the mise-selected Node bin directory precedes any system Node/pnpm
    # (for example Homebrew) even if another PATH entry sits before mise shims.
    _pwragent_mise_node_bin_dir="${_pwragent_mise_node%/*}"
    : "${_pwragent_mise_node_bin_dir:=/}"
    case "${PATH:-}" in
      "$_pwragent_mise_node_bin_dir"|"$_pwragent_mise_node_bin_dir:"*) ;;
      *) PATH="$_pwragent_mise_node_bin_dir${PATH:+:$PATH}"; export PATH ;;
    esac
    hash -r 2>/dev/null || true

    _pwragent_ensure_pnpm "$_pwragent_mise_node_bin_dir" || return $?
    return 0
  fi

  if ! command -v nvm >/dev/null 2>&1; then
    _pwragent_nvm_dir="${NVM_DIR:-${HOME:-}/.nvm}"
    if [ -s "$_pwragent_nvm_dir/nvm.sh" ]; then
      NVM_DIR="$_pwragent_nvm_dir"
      export NVM_DIR
      _pwragent_source_nvm
    fi
  fi

  if ! command -v nvm >/dev/null 2>&1; then
    printf '%s\n' "Neither mise nor nvm is available to select the Node version from .nvmrc" >&2
    return 1
  fi

  if [ "$_pwragent_install_node" = "1" ]; then
    nvm install || return $?
  else
    nvm use --silent || return $?
  fi
  hash -r 2>/dev/null || true
  _pwragent_ensure_pnpm || return $?
}

_pwragent_posix_env_status=0
_pwragent_posix_env_main "${1:-}" || _pwragent_posix_env_status=$?
unset -f _pwragent_posix_env_main _pwragent_ensure_pnpm _pwragent_source_nvm 2>/dev/null || true
unset _pwragent_install_node _pwragent_mise_cmd _pwragent_mise_idiomatic _pwragent_mise_node _pwragent_mise_env _pwragent_mise_node_bin_dir _pwragent_node_path _pwragent_node_bin_dir _pwragent_corepack_rc _pwragent_nvm_dir _pwragent_had_errexit
case "$_pwragent_posix_env_status" in
  0) unset _pwragent_posix_env_status ;;
  *) eval "unset _pwragent_posix_env_status; return $_pwragent_posix_env_status 2>/dev/null || exit $_pwragent_posix_env_status" ;;
esac
