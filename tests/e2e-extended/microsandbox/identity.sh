#!/bin/sh
set -eu
test "$(id -un)" = sandbox
test "$SANDBOX_RUNTIME" = "$1"
command -v docker >/dev/null
command -v podman >/dev/null
msb --version >/dev/null
if [ "$2" = sudo ]; then
    test "$(sudo -n id -u)" = 0
elif sudo -n true; then
    exit 1
fi
if [ "$1" = microsandbox ]; then
    test -x /usr/local/bin/podman
    test -S "${DOCKER_HOST#unix://}"
    findmnt -rn -M /var/lib/sandbox-engine -t ext4 -O rw >/dev/null
    if [ "$3" = nested ]; then
        sh nested.sh
    else
        test ! -c /dev/kvm
    fi
fi
cat /etc/pilot-image-id
