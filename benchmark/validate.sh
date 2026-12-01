#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
suite_file="$root_dir/suite.json"
repo_dir="$root_dir/upstream/terminal-bench"

jq empty "$suite_file"
bash -n "$root_dir/bootstrap.sh" "$root_dir/run.sh" "$root_dir/validate.sh"
"$root_dir/bootstrap.sh" >/dev/null

expected_commit="$(jq -r '.upstream.commit' "$suite_file")"
actual_commit="$(git -C "$repo_dir" rev-parse HEAD)"
[[ "$actual_commit" == "$expected_commit" ]]

weight_total="$(jq '[.tasks[].weight] | add' "$suite_file")"
[[ "$weight_total" == "100" ]]

while IFS=$'\t' read -r task_id expected_version; do
  task_dir="$repo_dir/tasks/$task_id"
  [[ -d "$task_dir" ]]
  actual_version="$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$task_dir/task.toml" | head -1)"
  if [[ "$actual_version" != "$expected_version" ]]; then
    echo "$task_id version mismatch: expected $expected_version, got $actual_version" >&2
    exit 1
  fi
done < <(jq -r '.tasks[] | [.id, .version] | @tsv' "$suite_file")

echo "Validated 11 tasks, pinned upstream commit, and 100-point scoring."

