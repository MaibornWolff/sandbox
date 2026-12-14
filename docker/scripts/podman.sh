#!/bin/sh
set -eu
case "$(/usr/bin/cat /run/sandbox-engine/variant)" in
    *podman-rootful)
        exec /usr/bin/sudo -n -H /usr/bin/env XDG_RUNTIME_DIR=/run/sandbox-engine/root-podman \
            TMPDIR=/var/lib/sandbox-engine/podman/tmp \
            CONTAINERS_STORAGE_CONF=/run/sandbox-engine/storage.conf \
            CONTAINERS_CONF_OVERRIDE=/run/sandbox-engine/containers.conf /usr/bin/podman "$@"
        ;;
    *podman)
        export XDG_RUNTIME_DIR=/run/sandbox-engine/user/podman
        export TMPDIR=/var/lib/sandbox-engine/podman/tmp
        export CONTAINERS_STORAGE_CONF=/run/sandbox-engine/storage.conf
        export CONTAINERS_CONF_OVERRIDE=/run/sandbox-engine/containers.conf
        exec /usr/bin/podman "$@"
        ;;
    *) exit 1 ;;
esac
