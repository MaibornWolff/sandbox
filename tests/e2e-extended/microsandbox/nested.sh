#!/bin/sh
set -eu
[ "$(id -un)" = sandbox ]
if ! [ -r /dev/kvm ] || ! [ -w /dev/kvm ]; then
    echo 'The sandbox user needs access to /dev/kvm. Check nested_virtualization and host support.' >&2
    exit 1
fi
help=$(msb run --help)
for flag in --local --no-net --no-stdin --no-tty --pull --nested-virt --cpus --memory --max-duration --timeout; do
    printf '%s\n' "$help" | grep -qw -- "$flag" || { echo "Missing msb run option: $flag" >&2; exit 1; }
done
work=$(mktemp -d /tmp/sb-nest.XXXXXX)
export MSB_HOME="$work/msb"
cleanup() {
    if remaining=$(timeout 10 msb list --local -q) && [ -z "$remaining" ]; then
        rm -rf "$work"
    else
        echo "Inspect nested VM state in $MSB_HOME before cleanup." >&2
        exit 1
    fi
}
trap cleanup EXIT
mkdir -p "$work/fs/bin" "$work/fs/dev" "$work/fs/proc" "$work/fs/sys" "$work/fs/tmp" "$work/fs/etc" "$work/msb"
# Use the guest's own Debian shell and loader. No registry or package download is necessary.
cp -L /bin/sh "$work/fs/bin/sh"
ldd /bin/sh > "$work/libs"
awk '{ for (i=1; i<=NF; i++) if ($i ~ /^\//) print $i }' "$work/libs" > "$work/paths"
while read -r lib; do
    cp --parents -L "$lib" "$work/fs"
done < "$work/paths"
cd "$work"
result=$(timeout 60 msb run --local --no-net --no-stdin --no-tty --pull never \
    --nested-virt=false --cpus 1 --memory 256M --max-duration 45s --timeout 20s \
    ./fs -- /bin/sh -c 'echo nested-ok')
test "$result" = nested-ok
printf '%s\n' "$result"
