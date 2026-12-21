#!/usr/bin/env bash
# Run the repository's pinned protoc release from a checksum-verified local
# cache. Buf supplies descriptor input, so only the compiler binary is needed.
set -euo pipefail

version="36.2"
os="$(uname -s)"
arch="$(uname -m)"

case "${os}/${arch}" in
  Darwin/arm64)
    archive="protoc-${version}-osx-aarch_64.zip"
    checksum="9cd98a532c5c5e0c4161314de0225de27e4c8a323917b6ea7b1b714d3ae23466"
    ;;
  Darwin/x86_64)
    archive="protoc-${version}-osx-x86_64.zip"
    checksum="228cc7add4616cc14ca5e80dee83209d44449a7aee95a914ae748fa374efb078"
    ;;
  Linux/aarch64 | Linux/arm64)
    archive="protoc-${version}-linux-aarch_64.zip"
    checksum="8b8f18bd2b30346efbc698dd5a73dd7c805f3ef8380f6dfc95c768f3f1852f6a"
    ;;
  Linux/x86_64 | Linux/amd64)
    archive="protoc-${version}-linux-x86_64.zip"
    checksum="121f6c7afe1d4d0e3ea6aab9432038599250134cbf4474cb1167d2c7decd4278"
    ;;
  *)
    echo "unsupported protoc platform: ${os}/${arch}" >&2
    exit 2
    ;;
esac

cache_root="${PROTOC_CACHE_DIR:-${XDG_CACHE_HOME:-${HOME}/.cache}/monorepo-tools/protoc}"
cache_dir="${cache_root}/${version}/${os}-${arch}"
cached_protoc="${cache_dir}/protoc"

# Install on the cache filesystem and clean up before exec replaces the parent shell.
install_protoc() (
  mkdir -p "${cache_dir}"
  staging_dir="$(mktemp -d "${cache_dir}/.install.XXXXXXXX")"
  trap 'rm -rf "${staging_dir}"' EXIT
  downloaded_archive="${staging_dir}/${archive}"
  download_base="${PROTOC_DOWNLOAD_BASE_URL:-https://github.com/protocolbuffers/protobuf/releases/download/v${version}}"
  curl -fsSL --connect-timeout 10 --max-time 120 -o "${downloaded_archive}" "${download_base}/${archive}"

  if command -v shasum >/dev/null 2>&1; then
    printf '%s  %s\n' "${checksum}" "${downloaded_archive}" | shasum -a 256 -c - >/dev/null
  elif command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "${checksum}" "${downloaded_archive}" | sha256sum -c - >/dev/null
  else
    echo "shasum or sha256sum is required to verify protoc" >&2
    exit 1
  fi

  unzip -q "${downloaded_archive}" bin/protoc -d "${staging_dir}/unpacked"
  chmod +x "${staging_dir}/unpacked/bin/protoc"
  mv -f "${staging_dir}/unpacked/bin/protoc" "${cached_protoc}"
)

if [ ! -x "${cached_protoc}" ]; then
  install_protoc
fi

exec "${cached_protoc}" "$@"
