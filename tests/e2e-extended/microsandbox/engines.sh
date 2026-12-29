#!/bin/bash
set -euo pipefail
phase=$1
test "$(id -un)" = sandbox
test "$HOME" = /home/sandbox
test -z "${HTTPS_PROXY:-}${HTTP_PROXY:-}${SANDBOX_FIREWALL:-}"
if [[ $2 == docker && $3 == podman ]]; then
    if sudo -n true; then exit 1; fi
else
    test "$(sudo -n id -u)" = 0
fi
findmnt -rn -M /var/lib/sandbox-engine -t ext4 -O rw
docker info --format '{{json .}}' | jq -e --arg mode "$2" '
    .DockerRootDir == "/var/lib/sandbox-engine/docker" and
    (any(.SecurityOptions[]; contains("rootless")) == ($mode == "docker"))'
podman info --format json | jq -e --arg mode "$3" '
    .store.graphRoot == "/var/lib/sandbox-engine/podman/storage" and
    (.host.security.rootless == ($mode == "podman"))'
if getent hosts registry-1.docker.io; then exit 1; fi
curl -fsS --max-time 20 https://example.org/ | grep -qi 'Example Domain'
if getent hosts example.net; then exit 1; fi

if [[ $phase == seed ]]; then
    context=$(mktemp -d)
    cp /bin/busybox workload.sh "$context/"
    printf 'FROM scratch\nCOPY busybox /busybox\nCOPY workload.sh /check\nCOPY engine /engine\n' > "$context/Dockerfile"
    for engine in docker podman; do
        echo "$engine" > "$context/engine"
        "$engine" build -t localhost/pilot:local "$context"
        "$engine" volume create pilot-data
    done
fi
mkdir -m 777 barrier
trap 'rmdir barrier' EXIT
docker compose -p pilot run --rm --pull never verify /busybox sh /check docker "$phase" &
docker_pid=$!
result=0
podman run --pull=never --rm -v pilot-data:/data -v "$PWD/barrier:/barrier" localhost/pilot:local /busybox sh /check podman "$phase" || result=$?
wait "$docker_pid" || result=$?
rm -f barrier/docker barrier/podman
exit "$result"
