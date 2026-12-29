import { z } from "zod/v4";
import { runtimeCapabilities } from "#platform/container-runtime/index.js";
import { splitColonString, windowsPathToDocker } from "#shared/text/index.js";
import type { AllowedNetwork, Config } from "./config.js";
import {
  ALL_NETWORK_PORTS,
  isNetworkPort,
  type NetworkPortSelection,
} from "./network-port-selection.js";

const DEFAULT_PORTS = [80, 443];

const ipv6 = z.ipv6();

function parseNetworkPort(value: string, input: string): number {
  const port = Number(input);
  if (!/^\d+$/u.test(input) || !isNetworkPort(port)) {
    throw new Error(
      `Invalid port number in allow_network '${value}': ${input}`,
    );
  }
  return port;
}

function parsePortSet(value: string, input: string): NetworkPortSelection {
  if (input === "") throw new Error(`Empty port list in '${value}'`);
  const members = input.split(",").map((member) => member.trim());
  if (!members.includes(ALL_NETWORK_PORTS)) {
    return members.map((member) => parseNetworkPort(value, member));
  }
  if (members.length === 1) return ALL_NETWORK_PORTS;
  throw new Error(
    `Invalid wildcard port set in '${value}': '*' must be the only port`,
  );
}

function parseNetworkPorts(value: string, input: string): NetworkPortSelection {
  if (input === ALL_NETWORK_PORTS) return ALL_NETWORK_PORTS;
  const isPortSet = input.startsWith("{") && input.endsWith("}");
  if (!isPortSet) return [parseNetworkPort(value, input)];
  return parsePortSet(value, input.slice(1, -1).trim());
}

export function parseAllowedNetworks(
  values: readonly string[],
  runtime: Config["runtime"],
): AllowedNetwork[] {
  return values.map((value) => {
    const rule = parseAllowedNetwork(value);
    if (
      rule.host.includes(":") &&
      runtimeCapabilities(runtime).networkEnforcement !== "host"
    ) {
      throw new Error(
        "IPv6 in allow_network requires host network enforcement.",
      );
    }
    return rule;
  });
}

export function parseAllowedNetwork(value: string): AllowedNetwork {
  const match = /^(?:\[([a-fA-F0-9:.]+)\]|([^:[\]]+))(?::(.*))?$/u.exec(value);
  if (!match || (match[1] && !ipv6.safeParse(match[1]).success)) {
    throw new Error(
      `Invalid allow_network entry: ${value}. Put IPv6 addresses in brackets.`,
    );
  }
  const [, address, name, ports] = match;
  const wildcard = name?.startsWith("*.") ?? false;
  const host = address ?? (name ?? "").replace(/^\*\./u, "");
  if (host.includes("*")) {
    throw new Error(
      `Invalid wildcard in '${value}': wildcards are only supported as a '*.domain.com' prefix`,
    );
  }
  return {
    host,
    wildcard,
    ports:
      ports === undefined ? DEFAULT_PORTS : parseNetworkPorts(value, ports),
  };
}

export function parseMount(value: string): string {
  const parts = splitColonString(value);
  const source = parts[0] ?? "";
  if (parts.length === 1) {
    return `${source}:${windowsPathToDocker(source)}:ro`;
  }
  if (parts.length === 2) {
    const secondPart = parts[1];
    if (secondPart === "rw" || secondPart === "ro") {
      return `${source}:${windowsPathToDocker(source)}:${secondPart}`;
    }
    return `${source}:${parts[1]}:ro`;
  }
  return value;
}

export function parsePort(value: string): string {
  const parts = value.split(":");
  return parts.length === 1 ? `${parts[0]}:${parts[0]}` : value;
}
