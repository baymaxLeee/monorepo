#!/usr/bin/env bash
# Run a pinned Go CLI without querying the module proxy when its source module
# is already extracted in GOMODCACHE. The generated tool always runs from the
# caller's directory so relative config and output paths keep their CLI contract.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "usage: run-cached-go-tool.sh <module> <package> <version> [args...]" >&2
  exit 2
fi

module="$1"
package="$2"
version="$3"
shift 3

case "${package}" in
  "${module}" | "${module}"/*) ;;
  *)
    echo "tool package ${package} is not inside module ${module}" >&2
    exit 2
    ;;
esac

go_root="$(go env GOROOT)"
go_bin="${go_root}/bin/go"
module_cache="$(go env GOMODCACHE)"
cached_module="${module_cache}/${module}@${version}"

if [ -d "${cached_module}" ]; then
  tool_dir="$(mktemp -d)"
  trap 'rm -rf "${tool_dir}"' EXIT
  (
    cd "${tool_dir}"
    GOWORK=off GOTOOLCHAIN=local "${go_bin}" mod init example.com/monorepo/cached-tool-runner >/dev/null
    GOWORK=off GOTOOLCHAIN=local "${go_bin}" mod edit \
      "-require=${module}@${version}" \
      "-replace=${module}=${cached_module}"
    GOWORK=off GOTOOLCHAIN=local "${go_bin}" build -mod=mod -o "${tool_dir}/tool" "${package}"
  )
  # Keep the shell alive to run the EXIT trap after the tool finishes.
  "${tool_dir}/tool" "$@"
else
  go_proxy="${GOPROXY:-https://goproxy.cn,https://proxy.golang.org,direct}"
  go_sumdb="${GOSUMDB:-sum.golang.org https://sum.golang.google.cn}"
  exec env GOWORK=off GOPROXY="${go_proxy}" GOSUMDB="${go_sumdb}" "${go_bin}" run "${package}@${version}" "$@"
fi
