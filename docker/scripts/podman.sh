#!/bin/sh
set -eu
state=/run/sandbox-engine
case "$(/usr/bin/cat "$state/variant")" in
    *podman-rootful) runtime=$state/root-podman ;;
    *podman) runtime=$state/user/podman ;;
    *) exit 1 ;;
esac
set -- /usr/bin/env XDG_RUNTIME_DIR="$runtime" \
    TMPDIR=/var/lib/sandbox-engine/podman/tmp \
    CONTAINERS_STORAGE_CONF="$state/storage.conf" \
    CONTAINERS_CONF_OVERRIDE="$state/containers.conf" /usr/bin/podman "$@"
if [ "$runtime" = "$state/root-podman" ]; then
    exec /usr/bin/sudo -n -H "$@"
fi
exec "$@"
