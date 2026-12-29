import {
  type AllowedNetwork,
  type Config,
  isNetworkPortSelection,
} from "#modules/configuration/index.js";
import type { SandboxNetworkPolicy } from "#platform/container-runtime/index.js";
import { isIpAddress } from "#platform/container-system/index.js";
import { deduplicateAllowedNetworks } from "./allowed-network-formatting.js";

const label = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/u;

function hostKind(host: string, wildcard: boolean): "suffix" | "ip" | "domain" {
  if (wildcard) return "suffix";
  return isIpAddress(host) ? "ip" : "domain";
}

function validateRule(rule: AllowedNetwork, strict: boolean): void {
  const { ports, wildcard } = rule;
  const host = rule.host.replace(/\.$/u, "");
  const valid = isIpAddress(host)
    ? !wildcard && !host.includes("%") && !rule.host.endsWith(".")
    : host.length <= 253 &&
      host.split(".").every((part) => label.test(part)) &&
      !/(?:^|\.)(?:\d+|0x[0-9a-f]+)$/iu.test(host);
  if (!valid) {
    throw new Error(
      `Invalid allow_network host ${JSON.stringify(rule.host)}. Use a DNS name, a *.domain suffix or an exact IP address.`,
    );
  }
  if (!isNetworkPortSelection(ports) || ports.length === 0) {
    throw new Error(
      `Invalid allow_network ports for ${host}. Use 1 to 65535 or *.`,
    );
  }
  if (
    strict &&
    (ports === "*" || ports.some((port) => port !== 80 && port !== 443))
  ) {
    throw new Error(
      `net_strict supports only HTTP on port 80 and HTTPS on port 443. Remove incompatible ports from allow_network for ${host} (${ports}), including SSH and wildcard ports.`,
    );
  }
}

export function compileHostNetworkPolicy(config: Config): SandboxNetworkPolicy {
  const { netStrict: strict, dnsRebindProtection } =
    config.runtimes.microsandbox;
  if (config.fullNetwork) return { mode: "full", dnsRebindProtection };
  for (const rule of config.allowNetwork) {
    validateRule(rule, strict);
  }
  const allow = deduplicateAllowedNetworks(config.allowNetwork).map(
    ({ host, wildcard, ports }) => ({
      kind: hostKind(host, wildcard),
      host,
      ports,
    }),
  );
  return strict
    ? { mode: "strict", interceptedPorts: [443], allow, dnsRebindProtection }
    : { mode: "dns-sni", allow, dnsRebindProtection };
}
