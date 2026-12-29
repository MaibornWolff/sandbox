# Network access

Sandbox restricts outbound traffic to allowed domains.

## Network presets

Choose a network preset during `sandbox init` to generate the user `allow_network` list:

- **Restricted** allows hosts for your selected tools and their dependencies.
- **Balanced** also allows common development services such as GitHub, GitLab and Docker registries.

Sandbox defaults to your saved preset or Balanced if none is saved.
To choose explicitly, run `sandbox init --network-preset restricted` or `sandbox init --network-preset balanced`.
Project setup has no preset and adds only hosts for project tools and their dependencies.

Review `allow_network` in each [configuration file](CONFIGURATION.md#paths).
Selecting Pi adds `pi.dev`, not your model provider's hosts.
For Pi or a custom OpenCode provider, add any missing API and sign-in hosts to your user configuration.

## Allow a service

Add an entry to the configuration:

```toml
allow_network = [
  "api.example.com",
  "*.example.net",
  "git.example.com:{22,443}",
  "db.example.com:5432",
  "service.example.org:*",
]
```

Or allow one for a single run:

```bash
sandbox --allow-network api.example.com run claude
```

Without a port, entries allow ports 80 and 443.
`*.example.net` includes the base domain and all subdomains.
`host:*` and `host:{*}` allow all TCP ports for that host.

Entries accumulate across configuration layers.
Remove an unwanted entry from the file that defines it.

## Microsandbox network access

The host applies one policy to the VM, including root and nested containers.
Use `allow_network` for TCP destinations.
Put IPv6 addresses in brackets, for example `[2001:db8::1]:443`.

- **Default:** Sandbox checks DNS and visible server names without decrypting HTTPS.
  An IP rule allows the address regardless of hostname.
- **Strict:** Set `net_strict = true` under `[runtimes.microsandbox]` to inspect HTTPS.
  Keep only HTTP on port 80 and HTTPS on port 443.
  Remove wildcard ports and SSH grants from both configuration files.
- **Unrestricted:** `--full-network` bypasses filtering and inspection, including for private and host destinations.
- **DNS protection:** `dns_rebind_protection = true` blocks private and reserved DNS answers, even with `--full-network`.
  This can block VPN services but not direct IP connections.

To publish a service, use fixed ports such as `ports = ["127.0.0.1:8080:80"]`.
For a nested container, publish its service to the VM port too.

Microsandbox has no managed proxy logs for `sandbox network logs` or `sandbox network allow`.
Check destinations and redirects against `sandbox config`, edit `allow_network` and restart the VM.
[Image builds](MICROSANDBOX.md#choose-an-image-builder) use separate rules.

## Find a blocked request

For Microsandbox, use the [VM network checks](#microsandbox-network-access) instead.
The rest of this guide applies to Docker, Podman and Apple `container` workspaces.

While the affected container is running:

```bash
sandbox network logs
sandbox network logs --status=all
sandbox network allow
```

Like `sandbox status`, `sandbox network logs` uses your user-level runtime settings or automatic detection.
It ignores project settings and never asks for project trust.

The first command shows blocked requests.
The second includes allowed requests.
The third lets you select logged destinations and add them to configuration.

Check for redirect and download hosts as well as the original service.
For a detailed diagnostic bundle:

```bash
sandbox network logs --raw > sandbox-network-debug.log
```

Use `--no-resolve` to skip reverse DNS lookups.
Logs can omit repeated blocked traffic and IPv6 connections.
Reported names can differ from requested names when services share an IP address.
Review logs for sensitive data before sharing them.

## Protocol limits

HTTP, HTTPS, SSH, and Git over SSH use the managed proxy.
Other protocols must support proxy tunneling.
Allowing `db.example.com:5432` does not make a direct database connection work automatically.

IPv4 and IPv6 firewall rules block direct external connections in restricted mode.
Private addresses are not a general bypass.
Exact runtime host aliases resolve to a host gateway, but do not grant access to its ports.
Literal IPv4 proxy destinations require an explicit allowlist entry for that address.

## Unrestricted access

```bash
sandbox --full-network run claude
```

This disables domain filtering.
On Docker, Podman and Apple `container`, the proxy remains active unless you also use `--no-proxy`.
Use unrestricted access only when you accept the wider network access.
Prefer logs over disabling restrictions to diagnose a missing domain.

Container root can change the guest firewall, but not the Microsandbox host policy.
Allowed domains can still receive project data.
See [security limits](SECURITY.md).
