# Clipboard access

Attached Sandbox sessions enable host clipboard access by default.
Container processes can read or replace the host clipboard without a visible paste action.
Disable it when the clipboard can contain secrets.

## Disable access

Add this to your user configuration:

```toml
clipboard = "disabled"
```

Start new attached sessions after changing it.
Project configuration can override the user value.
Check `sandbox config` for the effective mode.

Modes are `"enabled"` and `"disabled"`.
Replace old `"auto"` or `"x11"` values with `"enabled"`.
Remove obsolete `--clipboard` and `-c` flags.

Disabling the bridge does not disable normal terminal text paste or allowed host commands.

## Copy and paste

Inside an attached session:

```bash
printf '%s' 'Hello from Sandbox' | xclip -selection clipboard
xclip -selection clipboard -o
xclip -selection clipboard -t image/png -o > image.png
```

Supported content is Unicode text, rich text, or a PNG image.
File references, mixed content, and the X11 `PRIMARY` selection are not supported.

## Rich text

When the host clipboard contains HTML or RTF, container applications can paste it with its formatting:

```bash
xclip -selection clipboard -o -t text/html
xclip -selection clipboard -o -t text/rtf
```

The container clipboard offers these targets:

| Host format | Container targets |
| --- | --- |
| HTML | `text/html` |
| RTF | `text/rtf`, `application/rtf` |
| Plain text | `UTF8_STRING`, `text/plain;charset=utf-8`, `text/plain` |

The host application decides which formats it copies.
Plain text is available inside the container only when the host copy includes it.

To copy rich text from the container to the host, copy only HTML or only RTF:

```bash
xclip -selection clipboard -t text/html report.html
xclip -selection clipboard -t text/rtf report.rtf
```

The native host clipboard can hold only one format per write.
A container copy reaches the host in the first available format from this list:

1. PNG image.
2. Plain text.
3. HTML.
4. RTF.

A copy that includes plain text reaches the host as plain text, without its formatting.
A copy that has only HTML or RTF reaches the host without plain text.
Terminals and other plain-text applications then have nothing to paste.
After a container copy, other container applications paste the same single format.

Sandbox uses a private container X11 display.
You do not need [XQuartz](https://www.xquartz.org/) or a Windows X server.
Do not change host `xhost` rules or forward a host display.

## Host limits

The native clipboard dependency, [CrossCopy](https://www.npmjs.com/package/@crosscopy/clipboard), provides binaries for:

- macOS x64 and arm64.
- Windows x64 in an interactive user session.
- Linux x64 with glibc and a working X11 or XWayland clipboard.

It does not declare native binaries for Windows arm64, Linux arm64, or Linux musl.
Native Wayland-only clipboard access is not supported.
A Linux copy can need a live clipboard owner and may not survive Sandbox exit.
These dependency targets are not proof of testing on every host.

The host formats that Sandbox reads as rich text are:

- macOS: `public.html` and `public.rtf`.
- Windows: `HTML Format` and `Rich Text Format`.
- Linux: `text/html` and `text/rtf`.

Bare `sandbox container start` does not provide the clipboard bridge.
If clipboard setup fails, Sandbox warns and continues without it.
A failed write can leave the host clipboard changed.

Clipboard access and host-command permissions are independent.
Processes sharing the container user are within the same trust boundary.
