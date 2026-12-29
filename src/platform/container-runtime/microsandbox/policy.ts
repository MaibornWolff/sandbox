import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { NetworkPolicy, SandboxBuilder } from "microsandbox";
import type {
  PublishedPort,
  SandboxNetworkPolicy,
} from "../sandbox-contract.js";

function validPorts(ports: readonly number[] | "*") {
  return (
    ports === "*" ||
    (ports.length > 0 &&
      ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535))
  );
}

export function networkPolicy(
  policy: SandboxNetworkPolicy,
  ports: readonly PublishedPort[] = [],
): NetworkPolicy {
  const outbound = egress(policy);
  return {
    ...outbound,
    rules: [
      ...outbound.rules,
      ...ports.map(
        ({
          instancePort,
          protocol,
          hostPort,
        }): NetworkPolicy["rules"][number] => {
          if (!validPorts([hostPort, instancePort])) {
            throw new Error(
              "Microsandbox requires fixed, nonzero published ports.",
            );
          }
          return {
            action: "allow",
            direction: "ingress",
            protocols: [protocol],
            destination: { kind: "any" },
            ports: [{ start: instancePort, end: instancePort }],
          };
        },
      ),
    ],
  };
}

type Destination = NetworkPolicy["rules"][number]["destination"];

function egressDestination(
  kind: "domain" | "suffix" | "ip",
  host: string,
): Destination {
  if (kind === "domain") return { kind, domain: host };
  if (kind === "suffix") return { kind: "domainSuffix", suffix: host };
  return { kind: "cidr", cidr: `${host}/${host.includes(":") ? 128 : 32}` };
}

function egress(policy: SandboxNetworkPolicy): NetworkPolicy {
  if (policy.mode === "full") {
    return { defaultEgress: "allow", defaultIngress: "deny", rules: [] };
  }
  if (policy.mode !== "strict" && policy.mode !== "dns-sni") {
    throw new Error("Unsupported Microsandbox network policy.");
  }
  if (
    policy.mode === "strict" &&
    (!isDeepStrictEqual(policy.interceptedPorts, [443]) ||
      policy.allow.some(
        ({ ports }) =>
          ports === "*" || ports.some((p) => p !== 443 && p !== 80),
      ))
  ) {
    throw new Error(
      "Strict Microsandbox networking requires HTTP on 80 and intercepted HTTPS on 443.",
    );
  }
  return {
    defaultEgress: "deny",
    defaultIngress: "deny",
    rules: policy.allow.map(({ kind, host, ports }) => {
      if (!host || !validPorts(ports)) {
        throw new Error("Invalid Microsandbox TCP permission.");
      }
      return {
        action: "allow",
        direction: "egress",
        protocols: ["tcp"],
        destination: egressDestination(kind, host),
        ports:
          ports === "*"
            ? []
            : ports.map((port) => ({ start: port, end: port })),
      };
    }),
  };
}

export function configureNetwork(
  builder: SandboxBuilder,
  policy: SandboxNetworkPolicy,
  ports: readonly PublishedPort[],
) {
  const rules = networkPolicy(policy, ports);
  builder.network((n) => {
    n = n
      .enabled(true)
      .strict(policy.mode === "strict")
      .dns((d) => d.rebindProtection(policy.dnsRebindProtection))
      .policy(rules);
    if (policy.mode === "strict") {
      n = n.tls((t) =>
        t
          .interceptedPorts([...policy.interceptedPorts])
          .verifyUpstream(true)
          .blockQuic(true),
      );
    }
    for (const p of ports) {
      const address = p.hostAddress ?? "127.0.0.1";
      n =
        p.protocol === "tcp"
          ? n.portBind(address, p.hostPort, p.instancePort)
          : n.portUdpBind(address, p.hostPort, p.instancePort);
    }
    return n;
  });
}

function serializedDestination(destination: Destination) {
  switch (destination.kind) {
    case "domain":
      return { domain: destination.domain };
    case "domainSuffix":
      return { domain_suffix: destination.suffix };
    case "cidr":
      return { cidr: destination.cidr };
    default:
      return "any";
  }
}

export function verifyNetwork(
  actual: unknown,
  policy: SandboxNetworkPolicy,
  ports: readonly PublishedPort[],
  identity: { home: string; id: string },
) {
  const rules = networkPolicy(policy, ports);
  const expected = {
    default_egress: rules.defaultEgress,
    default_ingress: rules.defaultIngress,
    rules: rules.rules.map(({ destination, ...rule }) => {
      const target = serializedDestination(destination);
      return { ...rule, destination: target };
    }),
  };
  const strict = policy.mode === "strict";
  const localId = /^local:(\d+)$/u.exec(identity.id)?.[1];
  if (!localId) {
    throw new Error(
      "Cannot verify Microsandbox network policy without a local VM ID.",
    );
  }
  const ca = path.join(identity.home, "sandbox-tls", localId);
  // Compare the complete 0.8.5 active policy. An unknown override must not pass reuse checks.
  if (
    !isDeepStrictEqual(actual, {
      enabled: true,
      strict,
      trust_host_cas: false,
      policy: expected,
      interface: {},
      max_connections: null,
      nat64_prefixes: ["64:ff9b::/96"],
      secrets: { secrets: [], violation_action: "block-and-log" },
      http: { deny_response: true, deny_response_format: "json" },
      dns: {
        nameservers: [],
        query_timeout_ms: 5000,
        rebind_protection: policy.dnsRebindProtection,
      },
      tls: {
        enabled: strict,
        verify_upstream: true,
        block_quic_on_intercept: true,
        intercepted_ports: [443],
        bypass: [],
        scoped_verify_upstream: [],
        upstream_ca_cert: [],
        scoped_upstream_ca_cert: [],
        cache: { capacity: 1000, validity_hours: 24 },
        intercept_ca: {
          cert_path: strict ? path.join(ca, "ca.crt") : null,
          key_path: strict ? path.join(ca, "ca.key") : null,
        },
      },
      ports: ports.map((p) => ({
        host_bind: p.hostAddress ?? "127.0.0.1",
        host_port: p.hostPort,
        guest_port: p.instancePort,
        protocol: p.protocol,
      })),
    })
  ) {
    throw new Error(
      "Microsandbox active network policy or published ports do not match.",
    );
  }
}
