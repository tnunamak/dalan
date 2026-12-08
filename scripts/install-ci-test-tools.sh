#!/usr/bin/env bash
set -euo pipefail

cache="$HOME/apt-archives"
work="$(mktemp -d)"
trap 'sudo rm -rf -- "$work"' EXIT
chmod 0755 "$work"
if [[ -L "$cache" ]]; then
  echo "Test-tool cache must be a regular directory." >&2
  exit 1
fi
mkdir -p "$cache" "$work/plan"

network=(-o Acquire::Retries=5 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15)

# APT can reuse an already-downloaded archive without hashing it again.
# Stage only bytes matching the SHA-256 for this exact package in the
# runner's authenticated APT index. Do not restore indexes or sources.
stage_cached_packages() {
  local destination="$1" plan uri filename size hash rest
  shift
  if ! plan="$(apt-get -o "Dir::Cache::archives=$work/plan" -o Acquire::ForceHash=SHA256 --print-uris install -y "$@")"; then
    return 0
  fi
  while read -r uri filename size hash rest; do
    [[ "$uri" == \'* && "$filename" =~ ^[a-zA-Z0-9.+%_~:-]+\.deb$ && "$hash" =~ ^SHA256:[0-9a-f]{64}$ && -z "$rest" ]] || continue
    [[ -f "$cache/$filename" && ! -L "$cache/$filename" ]] || continue
    install -m 0644 -- "$cache/$filename" "$destination/$filename"
    if ! printf '%s  %s\n' "${hash#SHA256:}" "$destination/$filename" | sha256sum --check --status; then
      rm -- "$destination/$filename"
    fi
  done <<< "$plan"
}

apt_install() {
  local archives file
  local -a options
  archives="$(mktemp -d "$work/archives.XXXXXX")"
  chmod 0755 "$archives"
  options=(-o "Dir::Cache::archives=$archives" -o APT::Keep-Downloaded-Packages=true)
  stage_cached_packages "$archives" "$@"
  if ! sudo apt-get "${options[@]}" --download-only --no-download install -y "$@" >/dev/null 2>&1; then
    # Try to fill the cache using the image's index first; use one attempt so
    # a missing version or slow mirror does not postpone the signed refresh.
    if ! sudo apt-get "${options[@]}" "${network[@]}" -o Acquire::Retries=0 --download-only install -y "$@"; then
      sudo apt-get "${network[@]}" update
      # The refreshed plan can select different versions, so start clean
      # and verify any restored bytes again against the updated index.
      archives="$(mktemp -d "$work/archives.XXXXXX")"
      chmod 0755 "$archives"
      options=(-o "Dir::Cache::archives=$archives" -o APT::Keep-Downloaded-Packages=true)
      stage_cached_packages "$archives" "$@"
      sudo apt-get "${options[@]}" "${network[@]}" --download-only install -y "$@"
    fi
  fi
  sudo apt-get "${options[@]}" --no-download install -y "$@"
  for file in "$archives"/*.deb; do
    [[ -f "$file" ]] || continue
    cp --remove-destination -- "$file" "$cache/"
  done
}

case "${1-}" in
  policy) apt_install strace ;;
  shard)
    apt_install zsh bubblewrap lsof strace
    # Restore the distro package's entrypoint for the offline sandbox.
    apt_install --reinstall golang-go
    ;;
  *) echo "Usage: $0 {policy|shard}" >&2; exit 2 ;;
esac
