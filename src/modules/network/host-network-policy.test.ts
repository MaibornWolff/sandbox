import { describe, expect, test } from "bun:test";
import {
  type AllowedNetwork,
  createConfigFromDefaults,
} from "#modules/configuration/index.js";
import { compileHostNetworkPolicy } from "./host-network-policy.js";

function compile(allowNetwork: AllowedNetwork[], strict = false) {
  const config = createConfigFromDefaults("microsandbox", { allowNetwork });
  config.runtimes.microsandbox = {
    ...config.runtimes.microsandbox,
    netStrict: strict,
  };
  return compileHostNetworkPolicy(config);
}

describe("host network policy", () => {
  test("keeps exact ports separate from suffix and literal address grants", () => {
    expect(
      compile([
        { host: "Example.com.", wildcard: true, ports: [443] },
        { host: "example.com", wildcard: false, ports: [22] },
        { host: "example.COM", wildcard: true, ports: [80, 443] },
        { host: "203.0.113.7", wildcard: false, ports: [8443] },
        { host: "2001:db8::1", wildcard: false, ports: [22] },
        { host: "db.example.org", wildcard: false, ports: "*" },
      ]),
    ).toEqual({
      mode: "dns-sni",
      dnsRebindProtection: false,
      allow: [
        { kind: "suffix", host: "example.com", ports: [80, 443] },
        { kind: "domain", host: "example.com", ports: [22] },
        { kind: "ip", host: "203.0.113.7", ports: [8443] },
        { kind: "ip", host: "2001:db8::1", ports: [22] },
        { kind: "domain", host: "db.example.org", ports: "*" },
      ],
    });
  });

  test("publishing ingress grants no outbound access, even for an empty list", () => {
    const config = createConfigFromDefaults("microsandbox", {
      allowNetwork: [],
      ports: ["53:53/udp", "443:443"],
    });
    expect(compileHostNetworkPolicy(config)).toEqual({
      mode: "dns-sni",
      dnsRebindProtection: false,
      allow: [],
    });
    config.fullNetwork = true;
    expect(compileHostNetworkPolicy(config)).toEqual({
      mode: "full",
      dnsRebindProtection: false,
    });
  });

  test("keeps opt-in DNS protection with or without the allowlist", () => {
    const config = createConfigFromDefaults("microsandbox", {
      allowNetwork: [],
    });
    config.runtimes.microsandbox = {
      ...config.runtimes.microsandbox,
      dnsRebindProtection: true,
    };
    for (const fullNetwork of [false, true]) {
      config.fullNetwork = fullNetwork;
      expect(compileHostNetworkPolicy(config).dnsRebindProtection).toBe(true);
    }
  });

  test("strict intercepts only HTTPS and keeps explicit grants", () => {
    expect(
      compile(
        [{ host: "example.org", wildcard: true, ports: [80, 443] }],
        true,
      ),
    ).toEqual({
      mode: "strict",
      dnsRebindProtection: false,
      interceptedPorts: [443],
      allow: [{ kind: "suffix", host: "example.org", ports: [80, 443] }],
    });
  });

  test.each([
    "*",
    "*.invalid",
    "",
    "bad..name",
    "test.org..",
    "[example.org]",
    "host:443",
    "allow@dns",
    "a/b",
    "1.2.3",
    "999.1.1.1",
    "127.01.0.1",
    "192.0.2.1.",
    "fe80::1%eth0",
    "K.example",
    "0x7f000001",
    "name\n",
    "-name",
    "foo_bar",
    "a".repeat(64),
  ])("rejects ambiguous host %s", (host) => {
    expect(() => compile([{ host, wildcard: false, ports: [80] }])).toThrow(
      "Invalid allow_network host",
    );
  });

  test("rejects IP suffixes and invalid ports before normalization", () => {
    expect(() =>
      compile([{ host: "192.0.2.1", wildcard: true, ports: [80] }]),
    ).toThrow("Invalid allow_network host");
    for (const ports of [[], [443, 0], [65536], [1.1]]) {
      expect(() =>
        compile([{ host: "example.org", wildcard: false, ports }]),
      ).toThrow("Invalid allow_network ports");
    }
  });

  test("strict never downgrades unsupported grants", () => {
    for (const ports of [[22, 80, 443], [8443], "*" as const]) {
      expect(() =>
        compile([{ host: "git.example.org", wildcard: false, ports }], true),
      ).toThrow(/net_strict.*80.*443.*git.example.org/u);
    }
  });
});
