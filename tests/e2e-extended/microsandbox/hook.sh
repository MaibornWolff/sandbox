#!/bin/sh
set -eu
test "$(id -un)" = sandbox
docker info >/dev/null
podman info >/dev/null
printf '%s:%s\n' "$SANDBOX_EVENT" "${SANDBOX_SESSION_ID:-}" >> events
