#!/usr/bin/env bash
# Multiple releases can share one image ID. Protect the exact release names:
# Docker's global prune can discard the new tag even for an in-use image.
set -euo pipefail

if [[ $# != 1 || "$1" != */sandbox-runtime:* ]]; then
    echo "Usage: $0 <current-sandbox-image>" >&2
    exit 1
fi

registry="${1%/sandbox-runtime:*}"
compose_images=$(docker compose -f docker-compose.prod.yml --env-file .env config --images | sort -u)
release=("$1")
while IFS= read -r image; do
    if [[ "$image" == "$registry/"* ]]; then
        release+=("$image")
    fi
done <<< "$compose_images"
if (( ${#release[@]} == 1 )); then
    echo "No deployment images found for $registry" >&2
    exit 1
fi

# Check every required tag before removing anything, including a separately
# pinned migration image and the on-demand sandbox with no running container.
before=$(docker image inspect --format '{{.Id}}' "${release[@]}")
in_use=$(docker ps --all --no-trunc --format '{{.Image}}')
installed=$(docker image ls --format '{{.Repository}}:{{.Tag}}')
repositories=$(printf '%s\n' "${release[@]%:*}")
protected=$(printf '%s\n' "${release[@]}" "$in_use")

while IFS= read -r image; do
    [[ "${image##*:}" =~ ^sha-[0-9a-f]{8}$ ]] || continue
    grep -Fxq -- "${image%:*}" <<< "$repositories" || continue
    if ! grep -Fxq -- "$image" <<< "$protected"; then
        docker image rm "$image"
    fi
done <<< "$installed"

after=$(docker image inspect --format '{{.Id}}' "${release[@]}")
if [[ "$before" != "$after" ]]; then
    echo "Deployment image IDs changed during cleanup" >&2
    exit 1
fi
docker exec monorepo-runtime-sandbox node -e '
    fetch("http://127.0.0.1:" + process.env.PORT + "/readyz", {signal: AbortSignal.timeout(10000)})
        .then(response => process.exit(response.ok ? 0 : 1))'
