#!/bin/sh
set -eu
variant=$1
operation=$2
data=/var/lib/sandbox-engine
state=/run/sandbox-engine
export XDG_RUNTIME_DIR=$state/user
case "$variant" in
    docker-rootful*) docker_owner=root; runtime=$state ;;
    docker*) docker_owner=sandbox; runtime=$XDG_RUNTIME_DIR ;;
    *) docker_owner= ;;
esac
case "$variant" in
    *podman-rootful) podman_owner=root; podman_runtime=$state/root-podman ;;
    *podman) podman_owner=sandbox; podman_runtime=$XDG_RUNTIME_DIR/podman ;;
    *) podman_owner= ;;
esac

require_tools() {
    engine=$1
    shift
    for tool in "$@"; do
        if ! command -v "$tool" >/dev/null; then
            echo "Missing $tool for $engine. Check RUN sandbox-install-engines $engine in your user Dockerfile and run sandbox build." >&2
            exit 1
        fi
    done
}

prepare_rootless() {
    require_tools "$1" newuidmap newgidmap slirp4netns
    for id in "$(id -u sandbox)" "$(id -g sandbox)"; do
        if [ "$id" -ge 100000 ] && [ "$id" -lt 165536 ]; then
            echo "Sandbox ID $id overlaps the subordinate ID range." >&2
            exit 1
        fi
    done
    for file in /etc/subuid /etc/subgid; do
        touch "$file"
        sed -i '/^sandbox:/d' "$file"
        echo sandbox:100000:65536 >> "$file"
    done
}

prepare_podman() {
    install -d -m 0700 -o "$podman_owner" -g "$podman_owner" "$data/podman" "$podman_runtime"
    gosu "$podman_owner" install -d -m 0700 "$data/podman/tmp"
    cat > "$state/storage.conf" <<EOF
[storage]
driver = "overlay"
runroot = "$podman_runtime/storage"
graphroot = "$data/podman/storage"
rootless_storage_path = "$data/podman/storage"
EOF
    cat > "$state/containers.conf" <<'EOF'
[engine]
cgroup_manager = "cgroupfs"
events_logger = "file"
[network]
default_rootless_network_cmd = "slirp4netns"
EOF
    install -m 0755 /usr/local/lib/sandbox/podman.sh /usr/local/bin/podman
}

prepare() {
    if { [ "$docker_owner" = root ] || [ "$podman_owner" = root ]; } && [ "$1" != sudo ]; then
        echo 'Rootful engines require guest_root = true.' >&2
        exit 1
    fi
    if [ -n "$docker_owner" ]; then
        require_tools docker docker dockerd
        if [ "$docker_owner" = sandbox ]; then
            require_tools docker dockerd-rootless.sh rootlesskit
        fi
    fi
    if [ -n "$podman_owner" ]; then
        require_tools podman /usr/bin/podman
    fi
    if [ "$docker_owner" = sandbox ]; then
        prepare_rootless docker
    elif [ "$podman_owner" = sandbox ]; then
        prepare_rootless podman
    fi
    install -d -m 0750 -o root -g sandbox "$state"
    install -d -m 0700 -o sandbox -g sandbox "$XDG_RUNTIME_DIR"
    if [ "$variant" != none ]; then
        if ! findmnt -rn -M "$data" -t ext4 -O rw >/dev/null; then
            echo "Expected a writable ext4 engine disk at $data." >&2
            exit 1
        fi
        chown root:root "$data"
        chmod 0711 "$data"
        if [ -n "$docker_owner" ]; then
            install -d -m 0700 -o "$docker_owner" -g "$docker_owner" "$data/docker"
            echo '{"features":{"containerd-snapshotter":false}}' > "$state/daemon.json"
        fi
        if [ -n "$podman_owner" ]; then prepare_podman; fi
    fi
    policy=/etc/sudoers.d/sandbox-guest
    rm -f "$policy"
    if [ "$1" = sudo ]; then
        (umask 0227; echo 'sandbox ALL=(ALL:ALL) NOPASSWD: ALL' > "$policy")
        visudo -cf "$policy"
    fi
    echo "$variant" > "$state/variant"
}

if [ "$operation" = prepare ]; then
    prepare "$3"
    exit 0
fi
if [ "$(cat "$state/variant")" != "$variant" ]; then
    echo "Guest engines were not prepared for $variant." >&2
    exit 1
fi
case "$operation" in
    probe-podman) exec /usr/local/bin/podman info ;;
    stop-podman) exec /usr/local/bin/podman stop --all --time 5 ;;
    probe-docker) exec docker --host "unix://$runtime/docker.sock" info ;;
    cleanup-docker) rm -f "$runtime/docker.sock" "$runtime/docker.pid" ;;
    start-docker)
        set -- --config-file="$state/daemon.json" \
            --host="unix://$runtime/docker.sock" --data-root="$data/docker" --exec-root="$runtime/exec" \
            --pidfile="$runtime/docker.pid" --storage-driver=overlay2
        case "$docker_owner" in
            sandbox)
                export DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns
                exec dockerd-rootless.sh "$@"
                ;;
            root) exec dockerd --group=sandbox "$@" ;;
            *) exit 1 ;;
        esac
        ;;
    *) exit 1 ;;
esac
