#!/usr/bin/env bash
# Remove superseded release images after a successful deployment. The sandbox
# image is consumed dynamically and may not have a container referencing it yet,
# so pin it with a stopped container while Docker prunes all other unused images.

set -euo pipefail

if [ "$#" -ne 1 ]; then
    echo "Usage: $0 <current-sandbox-image>" >&2
    exit 1
fi

sandbox_image="$1"
pin_name="monorepo-sandbox-image-pin-$$"
pin_created=false

cleanup() {
    if [ "${pin_created}" = "true" ]; then
        docker rm --force "${pin_name}" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Fail closed instead of pruning if the on-demand sandbox image was not pulled.
docker image inspect "${sandbox_image}" >/dev/null

# Any image referenced by a running or stopped container is excluded from
# `image prune --all`. This temporary container protects the otherwise-unreferenced
# current sandbox image without retaining superseded sandbox releases.
pin_created=true
docker create --name "${pin_name}" "${sandbox_image}" >/dev/null
docker image prune --all --force
