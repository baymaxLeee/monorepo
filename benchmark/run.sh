#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
suite_file="$root_dir/suite.json"

usage() {
  cat <<'EOF'
Usage:
  ./run.sh list
  ./run.sh <task-id> --agent <harbor-agent> --model <provider/model> [Harbor options]

Examples:
  ./run.sh cumulative-layout-shift --agent claude-code --model anthropic/claude-opus-4-8
  ./run.sh wal-recovery-ordering --agent oracle

The oracle command is only for validating the benchmark environment. Never show
its solution or trajectory to the agent being evaluated.
EOF
}

if [[ "${1:-}" == "list" ]]; then
  jq -r '.tasks[] | [.id, .track, (.weight | tostring), (.expertHours | tostring)] | @tsv' "$suite_file" \
    | awk 'BEGIN { printf "%-30s %-26s %6s %8s\n", "TASK", "TRACK", "POINTS", "EXPERT_H" }
           { printf "%-30s %-26s %6s %8s\n", $1, $2, $3, $4 }'
  exit 0
fi

task_id="${1:-}"
if [[ -z "$task_id" ]]; then
  usage >&2
  exit 2
fi
shift

if ! jq -e --arg id "$task_id" '.tasks[] | select(.id == $id)' "$suite_file" >/dev/null; then
  echo "Task is not in the curated suite: $task_id" >&2
  "$root_dir/run.sh" list >&2
  exit 2
fi

"$root_dir/bootstrap.sh" >/dev/null

if ! command -v harbor >/dev/null 2>&1; then
  echo 'Harbor is not installed. Run: uv tool install harbor' >&2
  exit 127
fi

mkdir -p "$root_dir/results"
cd "$root_dir/upstream/terminal-bench"
exec harbor run --path "tasks/$task_id" --jobs-dir "$root_dir/results" "$@"

