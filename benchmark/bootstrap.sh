#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_dir="$root_dir/upstream/terminal-bench"
repo_url="https://github.com/harbor-framework/terminal-bench.git"
tag="v4.1.0"
expected_commit="4070d6cef56a7d20cb5dc98d5e10ada88a6b9440"

if [[ ! -d "$repo_dir/.git" ]]; then
  mkdir -p "$(dirname "$repo_dir")"
  git clone --depth 1 --branch "$tag" "$repo_url" "$repo_dir"
fi

actual_commit="$(git -C "$repo_dir" rev-parse HEAD)"
if [[ "$actual_commit" != "$expected_commit" ]]; then
  echo "Unexpected Terminal-Bench revision: $actual_commit" >&2
  echo "Expected $expected_commit ($tag). Move the directory aside and rerun bootstrap." >&2
  exit 1
fi

echo "Terminal-Bench $tag is ready at $repo_dir"

