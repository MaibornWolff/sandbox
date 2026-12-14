# Network access

Sandbox restricts outbound traffic to allowed domains.
The generated user configuration allows many AI services, code hosts, and package registries.
Review that list and remove services you do not need.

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

With [Microsandbox](MICROSANDBOX.md), the host applies one outbound policy to the whole workspace, including guest root and nested containers.
Restricted mode denies outbound traffic by default and allows direct TCP connections under the merged rules.
Use exact names, suffixes or individual IP addresses.
Enclose IPv6 addresses in brackets, for example `[2001:db8::1]:443`.
An IP rule grants address access without checking the hostname.
There is no general UDP permission, managed proxy, SSH proxy configuration or per-user firewall.

- **Default (`net_strict = false`):** The host checks DNS bindings, visible TLS server names (SNI) and recognized plain HTTP host names.
  HTTPS stays encrypted end to end.
  For opaque TCP such as SSH, an allowed IP address can serve more than one name.
  Allow the required TCP port explicitly.
- **Strict (`net_strict = true` under `[runtimes.microsandbox]`):** The host intercepts HTTPS on port 443, verifies the upstream certificate and can read decrypted requests to check their destination.
  Only HTTP on 80 and HTTPS on 443 are eligible.
  Remove wildcard ports and other ports, including port 22 in the user template, from all configuration layers before building or starting.
  Use HTTPS instead of SSH.
  Nested clients may not trust the VM certificate authority.
  Keep certificate verification enabled.
- **`--full-network`:** This bypasses the allowlist and TLS inspection, including for host and private destinations.

By default, allowed domains can resolve to private IP addresses, so you can access services on a VPN.
An allowed domain can also redirect traffic to an internal service on an allowed port by changing its DNS records.
To block private and reserved DNS answers, set `dns_rebind_protection = true` under `[runtimes.microsandbox]` in your user configuration and start a new VM.
This protection also applies with `--full-network` and can prevent access to VPN services.
It does not block direct connections to IP addresses that the network policy permits.

Published ports are independent of outbound rules.
Set fixed, nonzero ports before startup, for example `ports = ["127.0.0.1:8080:80"]` at the top level of `config.toml`.
The default host bind address is `127.0.0.1`.
For a nested service, also publish its port to the corresponding guest port.
Start a new VM to change ports or network policy.

`sandbox network logs` and `sandbox network allow` cannot use request logs in this mode.
Check the failing client's destination, ports and redirects against `sandbox config`.
Edit `allow_network` for the next VM.
[Image builds](MICROSANDBOX.md#choose-an-image-builder) use a separate network policy.

## Find a blocked request

For Microsandbox, use the [VM network checks](#microsandbox-network-access) instead.
The rest of this guide applies to Docker, Podman and Apple `container` workspaces.

While the affected container is running:

```bash
sandbox network logs
sandbox network logs --status=all
sandbox network allow
```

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
