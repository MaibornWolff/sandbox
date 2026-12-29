# Connect a host application to a running sandbox

A host application can start a guest tool that reads and writes standard streams or connect to a service that is already running in the guest.
In both cases, start `sandbox exec` as a subprocess and use its stdin and stdout for the application protocol.

Before starting a new session, [review project trust without a terminal](../JSON.md#review-a-project-before-starting-a-guest).

## Select a session

Keep a Sandbox session open.
In another host terminal, list the sessions and copy the full `sessions[].id` for your project:

```bash
sandbox status --all --json
```

Replace the example ID below.
Check `project.dir`, `ready` and the session ID before you connect:

```bash
ID=6f1c0d3e-9a4b-4c2d-8e7f-1a2b3c4d5e6f
sandbox status --session "$ID" --json
sandbox exec --session "$ID" -- whoami
```

The last command prints `sandbox`.
Use the full ID in your application because a prefix can become ambiguous when another session starts.

## Start a tool that uses standard streams

For example, if the guest has `typescript-language-server` installed, configure your editor to launch this command on the host:

```bash
sandbox exec --session "$ID" -- typescript-language-server --stdio
```

Pass the ID as an argument if the editor does not expand shell variables.
Keep stderr separate from the protocol stream.

To test the connection without an editor, run this example on a host with Python 3.
It sends two binary messages to the same guest process and reads each reply before closing stdin:

```bash
python3 - "$ID" <<'PY'
import subprocess, sys

command = ["sandbox", "exec", "--session", sys.argv[1], "--", "cat"]
with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as guest:
    for message in (b"\x00\xff", b"\x80\r\n"):
        guest.stdin.write(message)
        guest.stdin.flush()
        print(guest.stdout.read(len(message)).hex())
    guest.stdin.close()
    sys.exit(guest.wait())
PY
```

Expect `00ff` and `800d0a` on separate lines.

## Connect to an existing Unix socket

If a service already listens on `/tmp/example.sock` in the guest, use `socat` in the guest to forward bytes between the socket and the standard streams:

```bash
sandbox exec --session "$ID" -- socat STDIO UNIX-CONNECT:/tmp/example.sock
```

If each session needs its own service, start it with a [session command wrapper](../CONFIGURATION.md#session-command-wrapper).
Include `SANDBOX_SESSION_ID` in the socket path because several sessions can share a container or VM.
Pass the full path to `socat` because `exec` does not inherit the selected shell's environment.

The [Herdr App integration](herdr-app-integration.md#how-the-integration-works) uses this pattern to monitor subagents.
Its wrapper starts a guest core, and a `session.end` hook cleans it up.

## Reconnect after a failure

A broken connection does not tell you whether the session ended.
Check the same ID again before reconnecting.
If the session is still ready and belongs to the expected project, retry the connection.

Before removing a saved connection, check the [session inventory](../SESSIONS.md#machine-readable-status) for the same runtime.
If the runtime changed, the lookup failed or a `sessions` field is `null`, treat the session state as unknown.
