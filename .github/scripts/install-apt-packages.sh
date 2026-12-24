#!/usr/bin/env bash
# Install apt packages without letting a slow mirror use up the job's time.
# Usage: install-apt-packages.sh <package>...
#
# The runner image already fails over to the next mirror in apt-mirrors.txt
# when a mirror errors or sends nothing for 15 seconds. A mirror that keeps
# trickling data triggers neither: azure.archive.ubuntu.com once served 20 MB
# at 24 kB/s for 14 minutes. So each download attempt has a wall-clock limit,
# and the next attempt drops the mirror that ran out of time.
#
# Only downloads are time-limited. Finished packages stay in apt's cache for
# the next attempt, and dpkg then installs from that cache without a limit,
# because killing it could leave packages half configured.
set -euo pipefail

if [[ $# -eq 0 ]]; then
  echo "usage: install-apt-packages.sh <package>..." >&2
  exit 2
fi

apt_dir="${APT_CONFIG_DIR:-/etc/apt}"
mirrors_file="$apt_dir/apt-mirrors.txt"
# Seconds per attempt. A healthy download takes under 15 seconds.
read -r -a limits <<< "${APT_DOWNLOAD_LIMITS:-60 150}"

# Run a command as root until the deadline. `timeout` must start apt-get
# itself: with a shell in between, a stuck apt-get outlives the shell, never
# gets the SIGKILL, and can still hold apt's lock during the next attempt.
run_until() {
  local remaining=$(($1 - SECONDS))
  shift
  ((remaining > 0)) || return 124
  sudo timeout --kill-after="${APT_KILL_AFTER:-10}" "$remaining" "$@"
}

download() {
  local deadline=$((SECONDS + $1))
  shift
  local update=(apt-get update)
  # The image also lists third-party sources such as packages.microsoft.com.
  # Skip them, because a slow one would use up every attempt.
  if [[ -f "$apt_dir/sources.list.d/ubuntu.sources" ]]; then
    update+=(-o "Dir::Etc::sourcelist=$apt_dir/sources.list.d/ubuntu.sources" -o "Dir::Etc::sourceparts=-")
  fi
  run_until "$deadline" "${update[@]}" &&
    run_until "$deadline" apt-get install --no-install-recommends --download-only -y "$@"
}

# The image lists mirrors in priority order, so the first one is in use. The
# 24.04 arm64 image also has the file, but its sources name ports.ubuntu.com
# directly. The retry there can only open a new connection to the same host.
drop_first_mirror() {
  if ! grep -rqsF "mirror+file:$mirrors_file" "$apt_dir/sources.list" "$apt_dir/sources.list.d" ||
    (($(wc -l < "$mirrors_file") < 2)); then
    echo "::warning::No other apt mirror is configured; retrying the same source."
    return
  fi
  echo "Dropping apt mirror: $(head -n 1 "$mirrors_file")"
  sudo sed -i.bak 1d "$mirrors_file"
}

for ((attempt = 0; attempt < ${#limits[@]}; attempt++)); do
  if ((attempt > 0)); then
    drop_first_mirror
  fi
  status=0
  download "${limits[attempt]}" "$@" || status=$?
  if ((status == 0)); then
    sudo apt-get install --no-install-recommends --no-download -y "$@"
    exit 0
  fi
  echo "::warning::apt download attempt $((attempt + 1)) of ${#limits[@]} failed with status $status (124 or 137 means it passed ${limits[attempt]}s)."
done

echo "::error::Could not download $* with apt. See the attempt warnings above."
exit 1
