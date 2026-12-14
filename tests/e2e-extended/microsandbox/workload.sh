#!/bin/sh
set -eu
engine=$1
phase=$2
test "$(/busybox cat /engine)" = "$engine"
if [ "$phase" = seed ]; then
    test ! -e /data/value
    echo "$engine" > /data/value
fi
test "$(/busybox cat /data/value)" = "$engine"

# Neither workload can complete before the other container has started.
/busybox touch "/barrier/$engine"
for i in $(/busybox seq 1 60); do
    if [ -e /barrier/docker ] && [ -e /barrier/podman ]; then break; fi
    /busybox sleep 1
done
test -e /barrier/docker && test -e /barrier/podman || exit 1
/busybox wget -q -T 15 -O - http://example.org/ | /busybox grep -qi 'Example Domain'
if denied=$(/busybox nslookup example.net 2>&1); then exit 1; fi
printf '%s\n' "$denied" | /busybox grep -q NXDOMAIN
# BusyBox nc closes the socket on stdin EOF. Keep the writer open for the denial response.
/busybox mkfifo /data/request
exec 3<>/data/request
/busybox rm /data/request
printf 'GET / HTTP/1.1\r\nHost: 1.1.1.1\r\nConnection: close\r\n\r\n' >&3
/busybox timeout 10 /busybox nc 1.1.1.1 80 <&3 | /busybox grep -q network_policy_denied
