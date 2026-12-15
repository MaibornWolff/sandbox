#!/bin/sh
set -eu
check_bridge() {
    test "$(sandbox escape -- printenv SANDBOX_SESSION_ID)" = "$SANDBOX_SESSION_ID"
    if sandbox escape -- printenv HOME; then exit 1; fi
}
check_bridge
printf '%s\n' "$SANDBOX_SESSION_ID" > "$1.ready"
timeout 120 sh -c 'until [ -e "$1.release" ]; do sleep 0.1; done' sh "$1"
check_bridge
if [ "$1" = first ]; then
    printf '%s\n' '{"type":"get_state","id":"pilot"}' | timeout 30 pi --mode rpc --no-session | jq -es 'any(.[]; .id == "pilot" and .type == "response" and .success == true)'
    exit 37
fi
